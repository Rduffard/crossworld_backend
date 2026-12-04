const { randomUUID } = require("node:crypto");
const { Joi } = require("celebrate");
const Bug = require("../bugs/model");
const { roleFor } = require("../access");
const { projectWork } = require("./graph");
const { currentVerification } = require("./verification");
const ForbiddenError = require("../../../core/errors/forbidden-error");
const ConflictError = require("../../../core/errors/conflict-error");

const objectId = Joi.string().hex().length(24).lowercase();
const priorities = ["critical", "high", "medium", "low"];
const assignment = Joi.object({
  title: Joi.string().trim().min(2).max(120).required(),
  description: Joi.string().trim().max(6000).allow("").default(""),
  assigneeId: objectId.required(),
  priority: Joi.string().valid(...priorities).required(),
}).required();

const templateInput = Joi.object({ engineering: assignment, qa: assignment }).required();
const leaseMs = 15 * 60 * 1000;

function allowedAssignment(project, actorId, kind, policy) {
  const role = roleFor(project, actorId);
  return kind === "qa"
    ? ["owner", "qa"].includes(role) || (role === "worker" && policy.verification === "self_permitted")
    : ["owner", "worker"].includes(role);
}

function engineeringActors(items, qa) {
  return new Set(items.filter(item => item.workflow?.featureId === qa.workflow.featureId &&
    ["engineering", "correction"].includes(item.workflow?.kind)).flatMap(item => [
    item.assigneeId, ...item.activity.flatMap(entry => [
      entry.changes?.assigneeId?.from,
      ["delivered", "claimed"].includes(entry.type) && entry.actorId,
    ]),
  ]).filter(Boolean));
}

function eligibility(item, projected, items, project, policy, actorId, now) {
  const kind = item.workflow?.kind || "standalone";
  if (project.archivedAt || item.archivedAt || item.removedAt) return "Restore the project or work item before claiming it.";
  if (kind === "feature" || projected.automaticCompletion) return "This item does not have an executable assignment.";
  if (item.assigneeId !== actorId || !allowedAssignment(project, actorId, kind, policy)) {
    return "This assignment requires an eligible assignee with current project access.";
  }
  if (kind === "qa" && policy.verification === "independent" && engineeringActors(items, item).has(actorId)) {
    return "Independent QA requires an assigned reviewer who did not perform Engineering work on the feature.";
  }
  if (projected.waitingOn.length) return "Complete the outstanding prerequisites.";
  if (item.claim && item.claim.expiresAt > now) return "This assignment already has an active claim.";
  if (!(kind === "qa" ? ["ready", "review"] : ["ready", "in_progress"]).includes(item.status) ||
      (policy.acceptance === "owner" && item.workflow?.awaitingAcceptance && currentVerification(item, policy, project))) {
    return "This assignment is not ready to claim.";
  }
  return null;
}

function requireClaim(item, id, actorId, now) {
  if (!id || item.claim?.id !== id || item.claim.actorId !== actorId || item.claim.expiresAt <= now) {
    throw new ConflictError("Claim this assignment before submitting results. Expired claims can be renewed.");
  }
  if (item.assigneeId !== actorId) throw new ForbiddenError("The assignment has changed.");
}

function makeTask(items, feature, kind, config, requirements, details, at) {
  if (items.length >= 1000) throw new ConflictError("This project has reached 1,000 work items.");
  const type = feature.type === "story" ? "task" : "subtask";
  const item = {
    ...config, id: randomUUID(), number: items.length + 1, version: 1,
    type, parentId: feature.id, status: "ready", sprintId: null, qaBugId: null, prerequisiteIds: requirements,
    labels: [], criteria: [], estimate: null, startDate: null, dueDate: null,
    workflow: { kind, featureId: feature.id, ...details },
    createdAt: at.at, updatedAt: at.at, activity: [at], comments: [], attachments: [],
  };
  items.push(item);
  return item;
}

function featuresDefect(items, qa) {
  const records = items.filter(item => item.workflow?.qaId === qa.id && item.workflow.kind === "correction");
  return records.at(-1);
}

async function setDefectState(project, id, state, actor, evidence, session) {
  if (!id) return;
  const bug = await Bug.findOne({ _id: id, projectId: project._id }).session(session);
  if (!bug) throw new ConflictError("The workflow defect is unavailable.");
  const from = bug.quality.state;
  bug.status = state === "verified" ? "resolved" : "in_progress";
  bug.quality.state = state;
  bug.quality.revision += 1;
  bug.quality.history.push({
    actor, from, to: state, at: new Date(), severity: bug.quality.severity, priority: bug.priority,
    ...evidence,
  });
  await bug.save({ session });
}

async function reportFailure(items, item, input, req, project, session, makeEvent) {
  const lastCorrection = featuresDefect(items, item);
  const feature = items.find(entry => entry.id === item.workflow.featureId);
  const engineering = items.find(entry => entry.id === feature.workflow.engineeringId);
  const assigneeId = allowedAssignment(project, engineering.assigneeId, "engineering") ? engineering.assigneeId : null;
  let id = lastCorrection?.workflow.defectId;
  if (!id) {
    const [bug] = await Bug.create([{
      title: input.defect.title, description: input.defect.reproduction, status: "open",
      reporter: req.user._id, assignee: assigneeId, projectId: project._id,
      priority: item.priority, workflowQaId: item.id,
      quality: { state: "assigned", severity: "major", revision: 1, history: [{
        actor: req.user._id, to: "assigned", reason: input.evidence, severity: "major", priority: item.priority, at: new Date(),
      }] },
    }], { session });
    id = String(bug._id);
  } else {
    await setDefectState(project, id, "correction", req.user._id, { reason: input.defect.reproduction }, session);
  }
  const correction = makeTask(items, feature, "correction", {
    title: input.defect.title, description: input.defect.reproduction, assigneeId,
    priority: item.priority,
  }, [engineering.id], { qaId: item.id, defectId: id }, makeEvent(req, "correction_requested", { qaId: item.id, defectId: id }));
  item.prerequisiteIds.push(correction.id);
  item.status = "ready";
  item.workflow.defectId = id;
}

function registerWorkflow(router, { parse, mutate, acceptanceTransaction, event, itemId, findItem, permit }) {
  async function transact(req, action, apply) {
    return acceptanceTransaction(req, (session, project, role) => {
      permit(role, action);
      return mutate(req, (items, context) => apply(items, context, project, session), null, session);
    });
  }

  router.get("/templates", async (req, res) => {
    const { Graph } = require("./model");
    const graph = await Graph.findById(req.project._id, "workflowTemplates").lean();
    res.send(graph?.workflowTemplates || {});
  });

  router.put("/templates/:key", async (req, res) => {
    permit(req.projectRole, "administer");
    const key = parse(Joi.string().pattern(/^[a-z][a-z0-9-]{0,39}$/).disallow("constructor", "prototype"), req.params.key);
    const input = parse(templateInput, req.body);
    const result = await transact(req, "administer", (_items, { policy, workflowTemplates }, project) => {
      if (!policy.revision) throw new ConflictError("Configure a verification policy first.");
      if (!allowedAssignment(project, input.engineering.assigneeId, "engineering", policy) ||
          !allowedAssignment(project, input.qa.assigneeId, "qa", policy)) {
        throw new ConflictError("Template assignees need current roles for their assignments.");
      }
      if (policy.verification === "independent" && input.engineering.assigneeId === input.qa.assigneeId) {
        throw new ConflictError("Independent QA requires separate Engineering and QA assignees.");
      }
      if (!Object.hasOwn(workflowTemplates, key) && Object.keys(workflowTemplates).length >= 50) {
        throw new ConflictError("This project has reached its workflow template limit.");
      }
      const existing = workflowTemplates[key];
      if (existing && JSON.stringify(existing.engineering) === JSON.stringify(input.engineering) &&
          JSON.stringify(existing.qa) === JSON.stringify(input.qa)) return { unchangedTicket: existing };
      const template = { ...input, key, version: (existing?.version || 0) + 1, updatedAt: new Date().toISOString() };
      workflowTemplates[key] = template;
      return template;
    });
    res.send(result);
  });

  router.get("/eligible", async (req, res) => {
    permit(req.projectRole, "evidence");
    const { Graph } = require("./model");
    const graph = await Graph.findById(req.project._id, "items policy").lean();
    const items = graph?.items || [];
    const policy = graph?.policy;
    if (!policy) return res.send([]);
    const actorId = String(req.user._id);
    const now = Date.now();
    const projected = projectWork(items, policy).items;
    res.send(projected.filter((projection, index) =>
      !eligibility(items[index], projection, items, req.project, policy, actorId, now))
      .sort((a, b) => priorities.indexOf(a.priority) - priorities.indexOf(b.priority) || a.number - b.number));
  });

  router.post("/:id/template", async (req, res) => {
    permit(req.projectRole, "administer");
    const input = parse(Joi.object({
      template: Joi.string().pattern(/^[a-z][a-z0-9-]{0,39}$/).required(),
      version: Joi.number().integer().positive().required(),
    }), req.body);
    const result = await transact(req, "administer", (items, { policy, workflowTemplates }, project) => {
      const feature = findItem(items, req.params.id);
      if (feature.workflow?.kind === "feature" && feature.workflow.template === input.template) {
        return { unchangedTicket: feature };
      }
      const template = Object.hasOwn(workflowTemplates, input.template) && workflowTemplates[input.template];
      if (!template || !policy.revision) throw new ConflictError("Choose a saved workflow template.");
      if (feature.archivedAt || feature.version !== input.version || feature.workflow || feature.status === "done" || feature.qaBugId ||
          !["story", "task", "bug"].includes(feature.type) || items.some(item => item.parentId === feature.id)) {
        throw new ConflictError("Apply a template to an unchanged open story, task or bug with no children or linked QA defect.");
      }
      if (!allowedAssignment(project, template.engineering.assigneeId, "engineering", policy) ||
          !allowedAssignment(project, template.qa.assigneeId, "qa", policy) ||
          (policy.verification === "independent" && template.engineering.assigneeId === template.qa.assigneeId)) {
        throw new ConflictError("Update the template with eligible Engineering and QA assignees.");
      }
      const entry = event(req, "workflow_applied", { template: template.key, templateVersion: template.version });
      const engineering = makeTask(items, feature, "engineering", template.engineering, [], {}, entry);
      const qa = makeTask(items, feature, "qa", template.qa, [engineering.id], {}, entry);
      qa.criteria = feature.criteria.map(({ text }) => ({ text, done: false }));
      Object.assign(feature, { updatedAt: entry.at, version: feature.version + 1, workflow: {
        kind: "feature", template: template.key, templateVersion: template.version, engineeringId: engineering.id, qaId: qa.id,
      } });
      feature.activity.push(entry);
      return feature;
    });
    res.send(result);
  });

  router.post("/:id/claim", async (req, res) => {
    permit(req.projectRole, "evidence");
    const { claimId } = parse(Joi.object({ claimId: itemId.required() }), req.body);
    const actorId = String(req.user._id);
    const result = await transact(req, "evidence", (items, { policy, now }, project) => {
      const item = findItem(items, req.params.id);
      if (item.claim?.id === claimId && item.claim.actorId === actorId && item.claim.expiresAt > now) {
        return { unchangedTicket: item };
      }
      const problem = eligibility(item, findItem(projectWork(items, policy).items, item.id), items, project, policy, actorId, now);
      if (problem) throw new ConflictError(problem);
      const entry = event(req, "claimed");
      Object.assign(item, { status: item.workflow?.kind === "qa" ? "review" : "in_progress",
        version: item.version + 1, updatedAt: entry.at, claim: { id: claimId, actorId, expiresAt: now + leaseMs } });
      item.activity.push(entry);
      return item;
    });
    res.send(result);
  });

  router.post("/:id/delivery", async (req, res) => {
    permit(req.projectRole, "editWork");
    const input = parse(Joi.object({
      claimId: itemId.required(), version: Joi.number().integer().positive().required(),
      testedRevision: Joi.string().trim().min(1).max(300).required(),
      evidence: Joi.string().trim().min(1).max(4000).required(),
    }), req.body);
    const actorId = String(req.user._id);
    const result = await transact(req, "editWork", async (items, { policy, now }, project, session) => {
      const item = findItem(items, req.params.id);
      const previous = item.activity.find(entry => entry.type === "delivered" && entry.actorId === actorId && entry.claimId === input.claimId);
      if (previous) {
        if (previous.testedRevision !== input.testedRevision || previous.evidence !== input.evidence) {
          throw new ConflictError("This claim already recorded a different delivery.");
        }
        return { unchangedTicket: item };
      }
      requireClaim(item, input.claimId, actorId, now);
      if (item.version !== input.version || !["engineering", "correction"].includes(item.workflow.kind) ||
          !allowedAssignment(project, actorId, item.workflow.kind, policy)) throw new ConflictError("Claim or assignment changed.");
      if (findItem(projectWork(items, policy).items, item.id).waitingOn.length) {
        throw new ConflictError("Complete the outstanding prerequisites before delivering.");
      }
      await setDefectState(project, item.workflow.defectId, "retest", req.user._id, { reason: input.evidence }, session);
      const entry = event(req, "delivered", { claimId: input.claimId, testedRevision: input.testedRevision, evidence: input.evidence });
      Object.assign(item, { status: "done", version: item.version + 1, updatedAt: entry.at, claim: null });
      delete item.revalidationIds;
      item.activity.push(entry);
      return item;
    });
    res.send(result);
  });
}

module.exports = { eligibility, allowedAssignment, registerWorkflow, engineeringActors, requireClaim, reportFailure, setDefectState, featuresDefect };
