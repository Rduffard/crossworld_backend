const { createHash, randomUUID } = require("node:crypto");
const router = require("express").Router({ mergeParams: true });
const { Joi } = require("celebrate");
const multer = require("multer");
const auth = require("../../../core/middleware/auth");
const BadRequestError = require("../../../core/errors/bad-request-error");
const ForbiddenError = require("../../../core/errors/forbidden-error");
const ConflictError = require("../../../core/errors/conflict-error");
const NotFoundError = require("../../../core/errors/not-found-error");
const { access, permit, roleFor } = require("../access");
const { addMember } = require("../projects/membership");
const acceptanceTransaction = require("./transaction");
const { legacy } = require("../projects/verification");
const {
  materialFields, defectImplementers, reviewers, currentVerification, defectBlocker, acceptanceProblem, requireVersion,
} = require("./verification");
const Bug = require("../bugs/model");
const User = require("../../users/model");
const { Graph, Attachment } = require("./model");
const { parents, validateGraph, projectWork } = require("./graph");
const { ensureActive, registerLifecycle } = require("./lifecycle");
const { registerWorkflow, engineeringActors, requireClaim, reportFailure, setDefectState, featuresDefect,
  allowedAssignment, eligibility } = require("./workflow");

const objectId = Joi.string().hex().length(24).lowercase();
const itemId = Joi.string().guid({ version: "uuidv4" });
const date = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value
    ? value : helpers.error("string.isoDate");
}).allow(null);
const fields = {
  title: Joi.string().trim().min(2).max(140),
  description: Joi.string().trim().allow("").max(6000),
  type: Joi.string().valid(...Object.keys(parents)),
  status: Joi.string().valid("backlog", "ready", "in_progress", "review", "blocked", "done"),
  priority: Joi.string().valid("low", "medium", "high", "critical"),
  assigneeId: objectId.allow(null),
  parentId: itemId.allow(null),
  sprintId: itemId.allow(null),
  qaBugId: objectId.allow(null),
  prerequisiteIds: Joi.array().items(itemId).unique().max(50),
  labels: Joi.array().items(Joi.string().trim().min(1).max(40)).unique().max(20),
  criteria: Joi.array().items(Joi.object({
    text: Joi.string().trim().min(1).max(500).required(),
    done: Joi.boolean().required(),
  })).max(40),
  estimate: Joi.number().min(0).max(10000).allow(null),
  startDate: date,
  dueDate: date,
};
const create = Joi.object({
  ...fields,
  title: fields.title.required(),
  type: fields.type.default("task"),
  status: fields.status.default("backlog"),
  priority: fields.priority.default("medium"),
  description: fields.description.default(""),
  assigneeId: fields.assigneeId.default(null),
  parentId: fields.parentId.default(null),
  sprintId: fields.sprintId.default(null),
  qaBugId: fields.qaBugId.default(null),
  prerequisiteIds: fields.prerequisiteIds.default([]),
  labels: fields.labels.default([]),
  criteria: fields.criteria.default([]),
  estimate: fields.estimate.default(null),
  startDate: fields.startDate.default(null),
  dueDate: fields.dueDate.default(null),
});

const retentionMs = 168 * 60 * 60 * 1000;

const comment = Joi.object({ text: Joi.string().trim().min(1).max(4000).required() });
const upload = multer({ limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 } }).single("file");

function parse(schema, input) {
  const { error, value } = schema.required().validate(input);
  if (error) throw new BadRequestError(error.message);
  return value;
}

router.use(auth, async (req, res, next) => {
  const id = parse(objectId, req.params.projectId);
  const { project, role } = await access(id, req.user._id);
  if (project.archivedAt && !["GET", "HEAD"].includes(req.method)) throw new ConflictError("Restore this project before making changes.");
  req.project = project;
  req.projectRole = role;
  res.set("Cache-Control", "no-store");
  next();
});

function memberIds(project) {
  return new Set([project.owner, ...project.members].map(String).filter(id => roleFor(project, id)));
}

function validateAssignment(project, id) {
  if (id && !memberIds(project).has(id)) throw new BadRequestError("Assignee must be a project member");
}

function findItem(items, id) {
  const item = items.find(entry => entry.id === id);
  if (!item || item.removedAt) throw new NotFoundError("Work item not found");
  return item;
}

function requireCompletion(items, item, revalidate = false) {
  const { items: projected } = projectWork(items);
  const target = findItem(projected, item.id);
  if (target.complete && (revalidate || !target.automaticCompletion)) return;
  const blockers = target.waitingOn.map(id => {
    const prerequisite = findItem(items, id);
    return "#" + prerequisite.number + " " + prerequisite.title;
  });
  if (blockers.length) throw new ConflictError("Outstanding prerequisites: " + blockers.join(", "));
  if (target.automaticCompletion && !revalidate) throw new ConflictError("Completion is calculated from verified child work.");
  throw new ConflictError("Completion requires verified actionable work. Use Revalidate for historical Done work.");
}

function retainRevalidation(items, previous, req, policy) {
  const readyReviews = new Set(previous.filter(item => item.status === "review" && !item.waitingOn.length).map(item => item.id));
  const waitingBefore = new Map(previous.filter(item => item.status === "done")
    .map(item => [item.id, item.waitingOn]));
  for (;;) {
    let changed = false;
    for (const projected of projectWork(items, policy).items) {
      if (projected.status === "review" && readyReviews.has(projected.id) && projected.waitingOn.length && policy.revision) {
        const review = findItem(items, projected.id);
        const previousResult = review.activity.findLast(entry => ["verification_recorded", "verification_invalidated"].includes(entry.type));
        if (previousResult?.type === "verification_recorded" && previousResult.outcome === "pass") {
          const entry = event(req, "verification_invalidated", { prerequisiteIds: projected.waitingOn });
          review.activity.push(entry);
          Object.assign(review, { version: review.version + 1, updatedAt: entry.at });
          if (review.workflow?.kind === "qa") {
            Object.assign(review, { status: "ready", claim: null });
            review.workflow.awaitingAcceptance = false;
          }
          changed = true;
        }
      }
      if (projected.status !== "done" || !waitingBefore.has(projected.id)) continue;
      const item = findItem(items, projected.id);
      const ids = [...new Set([...(item.revalidationIds || []),
        ...waitingBefore.get(item.id), ...projected.waitingOn])];
      if (ids.length === (item.revalidationIds?.length || 0)) continue;
      const entry = event(req, "revalidation_required", { prerequisiteIds: ids });
      Object.assign(item, { revalidationIds: ids, version: item.version + 1, updatedAt: entry.at });
      item.activity.push(entry);
      if (item.workflow?.kind && item.workflow.kind !== "feature") {
        // Reopened prerequisites requeue managed assignments through the same eligibility gate.
        Object.assign(item, { status: "ready", claim: null });
        if (item.workflow.kind === "qa") {
          item.workflow.awaitingAcceptance = false;
          item.activity.push(event(req, "verification_invalidated", { prerequisiteIds: ids }));
        }
      }
      changed = true;
    }
    if (!changed) return;
  }
}

const needsPolicyTransaction = Symbol("needs policy transaction");

async function mutate(req, apply, validate, session, reconcile = false) {
  const project = req.project;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const previous = await Graph.findById(project._id).session(session || null).lean();
    if (!session) {
      const fresh = await access(req.project._id, req.user._id);
      if (fresh.project.archivedAt) throw new ConflictError("Restore this project before making changes.");
    }
    const policy = previous?.policy || legacy;
    if (reconcile && (policy.revision || !previous) && !session) throw needsPolicyTransaction;
    const items = previous?.items || [];
    const previousProjection = projectWork(items, policy).items;
    const now = Date.now();
    const createOperations = (previous?.createOperations || []).filter(operation => operation.expiresAt > now);
    const workflowTemplates = previous?.workflowTemplates || {};
    const result = await apply(items, { createOperations, now, policy, workflowTemplates });
    if (result?.replayedTicket) return result.replayedTicket;
    if (result?.unchangedTicket) return result.unchangedTicket;
    validateGraph(items);
    retainRevalidation(items, previousProjection, req, policy);
    validate?.(items, result);
    if (reconcile && policy.acceptance === "automatic") {
      await acceptEligible(req, items, policy, project, session);
    }
    // Leave room below MongoDB's BSON ceiling for storage overhead.
    if (Buffer.byteLength(JSON.stringify({ items, createOperations, workflowTemplates })) > 10 * 1024 * 1024) {
      throw new ConflictError("This project has reached its work storage limit");
    }
    if (previous) {
      const written = await Graph.updateOne(
        { _id: project._id, revision: previous.revision },
        { $set: { items, createOperations, workflowTemplates }, $inc: { revision: 1 } }, { session },
      );
      if (written.modifiedCount) return result;
    } else {
      try {
        await Graph.create([{ _id: project._id, revision: 1, items, createOperations, workflowTemplates }], { session });
        return result;
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
  }
  throw new ConflictError("Another edit is in progress. Try again.");
}

async function editGraph(req, action, apply, validate) {
  try {
    return await mutate(req, apply, validate, undefined, true);
  } catch (error) {
    if (error !== needsPolicyTransaction) throw error;
  }
  return acceptanceTransaction(req, (session, project, role) => {
    permit(role, action);
    req.project = project;
    req.projectRole = role;
    return mutate(req, apply, validate, session, true);
  });
}

async function validateQa(project, item) {
  if (item.qaBugId && (item.type !== "bug" ||
      !await Bug.exists({ _id: item.qaBugId, projectId: project._id }))) {
    throw new BadRequestError("Choose a QA defect in this project for a bug");
  }
}

function event(req, type, details = {}) {
  return { type, actorId: String(req.user._id), at: new Date().toISOString(), ...details };
}

registerWorkflow(router, { parse, mutate, acceptanceTransaction, event, itemId, findItem, permit });
registerLifecycle(router, { parse, mutate, acceptanceTransaction, event, itemId, findItem, permit });

router.get("/", async (req, res) => {
  const graph = await Graph.findById(req.project._id).lean();
  const actorId = String(req.user._id);
  const etag = `"squash-work-v2-${actorId}-${req.project._id}-${graph?.revision || 0}-${req.project.updatedAt.getTime()}"`;
  res.vary("Authorization");
  res.set("ETag", etag);
  if (req.fresh) return res.sendStatus(304);
  const people = await User.find({ _id: { $in: [...memberIds(req.project)] } }, "name").lean();
  const projected = projectWork(graph?.items || [], graph?.policy);
  res.send({
    ...projected, items: projected.items.filter(item => !item.removedAt),
    actorId,
    policy: graph?.policy || legacy,
    revision: graph?.revision || 0,
    accessRevision: req.project.accessRevision || 0,
    canAddMembers: req.projectRole === "owner",
    role: req.projectRole,
    people: people.map(person => ({ id: String(person._id), name: person.name })),
  });
});

router.post("/", async (req, res) => {
  permit(req.projectRole, "createWork");
  const input = parse(create, req.body);
  const header = req.get("Idempotency-Key");
  const key = header === undefined ? null : parse(itemId.lowercase(), header);
  const actorId = String(req.user._id);
  // Joi normalizes fields and defaults before hashing. Sort object keys at
  // each level so semantically identical JSON object order replays safely.
  const hash = key && createHash("sha256").update(JSON.stringify(input, (_field, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]))
      : value)).digest("hex");
  const result = await editGraph(req, "createWork", async (items, { createOperations, now, policy }) => {
    if (req.projectRole === "worker" &&
        (["sprint", "epic", "release", "milestone"].includes(input.type) ||
         (input.assigneeId && input.assigneeId !== actorId))) {
      throw new ForbiddenError("Workers can create actionable work assigned to themselves or left unassigned.");
    }
    const prior = key && createOperations.find(operation => operation.key === key && operation.actorId === actorId);
    if (prior) {
      if (prior.hash !== hash) throw new ConflictError("This creation operation was already used with different ticket data.");
      return { replayedTicket: findItem(items, prior.itemId) };
    }
    if (policy.revision && input.status === "done") throw new ConflictError("Record verification before acceptance.");
    validateAssignment(req.project, input.assigneeId);
    await validateQa(req.project, input);
    const id = randomUUID();
    const created = {
      ...event(req, "created", { implementationStarted: ["in_progress", "review"].includes(input.status) }),
      at: new Date(now).toISOString(),
    };
    if (items.length >= 1000) throw new ConflictError("This project has reached 1,000 work items");
    const item = {
      ...input, id, version: 1, number: items.length + 1, createdAt: created.at,
      updatedAt: created.at, activity: [created], comments: [], attachments: [],
    };
    items.push(item);
    if (key) createOperations.push({ key, actorId, hash, itemId: id, expiresAt: now + retentionMs });
    return item;
  }, (items, item) => { if (item.status === "done") requireCompletion(items, item); });
  res.status(201).send(result);
});

router.post("/members", (req, res) => addMember(req, res, req.project._id, true));

router.get("/:id", async (req, res) => {
  const graph = await Graph.findById(req.project._id).lean();
  const items = graph?.items || [];
  const item = findItem(items, req.params.id);
  const policy = graph?.policy || legacy;
  const projected = findItem(projectWork(items, policy).items, req.params.id);
  const verification = currentVerification(item, policy, req.project);
  const blocker = policy.revision && item.status === "review"
    ? acceptanceProblem(item, projected, policy, req.project) || await defectBlocker(req.project, item)
    : null;
  const actorId = String(req.user._id);
  const assignmentProblem = item.workflow && item.workflow.kind !== "feature" && item.status !== "done"
    ? eligibility(item, projected, items, req.project, policy, actorId, Date.now())
    : null;
  res.send({ ...item, ...projected, policy, verification, blocker, assignmentProblem });
});

router.patch("/:id", async (req, res) => {
  permit(req.projectRole, "editWork");
  const { version, revalidate, ...input } = parse(Joi.object({
    ...fields,
    revalidate: Joi.boolean().valid(true),
    version: Joi.number().integer().positive().required(),
  }).min(2), req.body);
  let completing;
  const result = await editGraph(req, "editWork", async (items, { policy }) => {
    const item = ensureActive(findItem(items, req.params.id));
    if (req.projectRole === "worker") {
      const planningFields = ["type", "assigneeId", "parentId", "sprintId", "qaBugId", "prerequisiteIds", "startDate", "dueDate"];
      if (item.assigneeId !== String(req.user._id) ||
        ["sprint", "epic", "release", "milestone"].includes(item.type) ||
        planningFields.some(key => key in input && JSON.stringify(input[key]) !== JSON.stringify(item[key]))) {
        throw new ForbiddenError("Workers can edit assigned actionable work. Project planning and assignment require an owner.");
      }
    }
    if (version !== item.version) throw new ConflictError("This item changed. Refresh before editing it again.");
    if ("assigneeId" in input && input.assigneeId !== item.assigneeId) validateAssignment(req.project, input.assigneeId);
    completing = item.status !== "done" && input.status === "done";
    if (policy.revision && (completing || revalidate)) {
      throw new ConflictError("Move work to Review and record current verification before acceptance.");
    }
    if (revalidate) {
      if (Object.keys(input).length || item.status !== "done" || !item.revalidationIds?.length) {
        throw new ConflictError("Only historical Done work requiring revalidation can be revalidated.");
      }
      const entry = event(req, "revalidated", { prerequisiteIds: item.revalidationIds });
      Object.assign(item, { revalidationIds: [], version: item.version + 1, updatedAt: entry.at });
      item.activity.push(entry);
      return item;
    }
    const updated = { ...item, ...input };
    if ("qaBugId" in input || "type" in input) await validateQa(req.project, updated);
    const changes = Object.fromEntries(Object.keys(input)
      .filter(key => JSON.stringify(item[key]) !== JSON.stringify(input[key]))
      .map(key => [key, { from: item[key], to: input[key] }]));
    if (item.workflow && ["criteria", "parentId", "prerequisiteIds", "status", "type", "qaBugId"]
      .some(field => field in changes)) {
      throw new ConflictError("Use the workflow assignment actions for requirements, relationships and transitions.");
    }
    if (item.workflow && "assigneeId" in changes) {
      const kind = item.workflow.kind;
      if (kind !== "feature" && !allowedAssignment(req.project, input.assigneeId, kind, policy)) {
        throw new ConflictError("Choose an assignee with a role eligible for this assignment.");
      }
      if (item.workflow.awaitingAcceptance || item.status === "done") {
        throw new ConflictError("An assignment with recorded completion cannot be reassigned.");
      }
      if (kind === "qa" && policy.verification === "independent" && engineeringActors(items, item).has(input.assigneeId)) {
        throw new ConflictError("Independent QA requires a reviewer distinct from Engineering.");
      }
      item.claim = null;
    }
    if (Object.keys(changes).length) {
      const entry = event(req, "updated", { changes });
      Object.assign(item, input, { version: item.version + 1, updatedAt: entry.at });
      if (input.status && input.status !== "done") delete item.revalidationIds;
      if (!item.workflow && (changes.assigneeId || changes.status?.to === "review")) item.claim = null;
      item.activity.push(entry);
      if (policy.revision && (materialFields.some(field => field in changes) || "status" in changes)) {
        if (item.status === "done") item.status = "review";
        item.activity.push(event(req, "verification_invalidated"));
      }
    }
    return item;
  }, (items, item) => { if (completing || revalidate) requireCompletion(items, item, revalidate); });
  res.send(result);
});

const verifyInput = Joi.object({
  version: Joi.number().integer().positive().required(),
  operationId: itemId.required(),
  claimId: itemId,
  defect: Joi.object({
    title: Joi.string().trim().min(2).max(120).required(),
    reproduction: Joi.string().trim().min(1).max(5000).required(),
  }),
  testedRevision: Joi.string().trim().min(1).max(300).required(),
  evidence: Joi.string().trim().min(1).max(4000).required(),
  automatedEvidence: Joi.string().trim().max(4000).allow("").default(""),
  functionalResult: Joi.string().valid("pass", "fail").required(),
  results: Joi.array().items(Joi.object({
    result: Joi.string().valid("pass", "fail").required(),
    evidence: Joi.string().trim().min(1).max(1000).required(),
  })).max(40).required(),
});

function acceptItem(req, item, policy, method, verification) {
  const entry = event(req, "accepted", { method, policy, verificationId: verification.operationId });
  Object.assign(item, { status: "done", version: item.version + 1, updatedAt: entry.at });
  delete item.revalidationIds;
  if (item.workflow?.kind === "qa") item.workflow.awaitingAcceptance = false;
  item.activity.push(entry);
}

async function acceptEligible(req, items, policy, project, session) {
  for (;;) {
    let changed = false;
    const projection = projectWork(items, policy).items;
    for (const [index, item] of items.entries()) {
      if (item.archivedAt || item.status !== "review" || acceptanceProblem(item, projection[index], policy, project)) continue;
      if (await defectBlocker(project, item, session)) continue;
      acceptItem(req, item, policy, "automatic", currentVerification(item, policy, project));
      changed = true;
    }
    if (!changed) return;
  }
}

router.post("/:id/verification", async (req, res) => {
  permit(req.projectRole, "evidence");
  const input = parse(verifyInput, req.body);
  const actorId = String(req.user._id);
  const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const result = await acceptanceTransaction(req, (session, project, role) => {
    permit(role, "evidence");
    return mutate(req, async (items, { policy, now }) => {
      const item = ensureActive(findItem(items, req.params.id));
      const existing = item.activity.find(entry => entry.type === "verification_recorded" &&
        entry.actorId === actorId && entry.operationId === input.operationId);
      if (existing) {
        if (existing.digest !== digest) throw new ConflictError("Verification operation already used with different evidence.");
        return { unchangedTicket: item };
      }
      requireVersion(item, input.version);
      if (!policy.revision) throw new ConflictError("Ask the project owner to configure verification policy.");
      if (item.status !== "review" || findItem(projectWork(items, policy).items, item.id).automaticCompletion) {
        throw new ConflictError("Submit verification on actionable work in Review.");
      }
      const qaAssignment = item.workflow?.kind === "qa";
      if (item.workflow && !qaAssignment) throw new ConflictError("Use Engineering delivery for this assignment.");
      let sameEngineeringActor = false;
      let correction;
      if (qaAssignment) {
        requireClaim(item, input.claimId, actorId, now);
        if (!allowedAssignment(project, actorId, "qa", policy)) throw new ForbiddenError("Your project role cannot perform this QA assignment.");
        const projected = findItem(projectWork(items, policy).items, item.id);
        if (projected.waitingOn.length) throw new ConflictError("Complete Engineering delivery before QA.");
        sameEngineeringActor = engineeringActors(items, item).has(actorId);
        correction = featuresDefect(items, item);
        const delivered = correction || findItem(items, item.prerequisiteIds[0]);
        const revision = delivered.activity.findLast(entry => entry.type === "delivered")?.testedRevision;
        if (!revision || revision !== input.testedRevision) {
          throw new ConflictError("Verify the revision recorded by the latest Engineering delivery.");
        }
      }
      const linked = item.qaBugId && await Bug.findOne({
        _id: item.qaBugId, projectId: project._id,
      }, "assignee quality.history").session(session).lean();
      const independent = (qaAssignment ? allowedAssignment(project, actorId, "qa", policy) && !sameEngineeringActor
        : reviewers(project, item).includes(actorId)) && !defectImplementers(linked).has(actorId);
      const self = policy.verification === "self_permitted" &&
        (qaAssignment || role === "owner" || (role === "worker" && item.assigneeId === actorId));
      if (!independent && !self) throw new ForbiddenError(
        policy.verification === "independent"
          ? "Independent QA requires a distinct owner or QA reviewer who did not implement this work."
          : "Only an assigned worker, project owner or distinct QA reviewer can verify this work.",
      );
      if (input.results.length !== item.criteria.length) {
        throw new BadRequestError("Supply a result and functional evidence for each acceptance criterion.");
      }
      const criteria = item.criteria.map(({ text }, index) => ({ text, ...input.results[index] }));
      const outcome = input.functionalResult === "pass" && criteria.every(check => check.result === "pass") ? "pass" : "fail";
      const { version, operationId, testedRevision, evidence, automatedEvidence, functionalResult } = input;
      const entry = event(req, "verification_recorded", {
        operationId, testedRevision, evidence, automatedEvidence, functionalResult,
        digest, policy, criteria, outcome, workVersion: version,
        method: independent ? "independent_qa" : "self_verification",
      });
      item.criteria = criteria.map(({ text, result }) => ({ text, done: result === "pass" }));
      item.activity.push(entry);
      Object.assign(item, { version: version + 1, updatedAt: entry.at });
      if (qaAssignment) {
        item.claim = null;
        if (outcome === "fail") {
          if (!input.defect) throw new BadRequestError("A failed QA assignment requires a defect title and reproduction.");
          await reportFailure(items, item, input, req, project, session, event);
        } else {
          if (input.defect) throw new BadRequestError("Report a defect with a failed QA result.");
          if (correction) await setDefectState(project, correction.workflow.defectId, "verified", req.user._id,
            { reason: evidence, testedRevision, method: entry.method, policy }, session);
          item.workflow.awaitingAcceptance = policy.acceptance === "owner";
          const feature = findItem(items, item.workflow.featureId);
          feature.criteria = item.criteria;
          Object.assign(feature, { version: feature.version + 1, updatedAt: entry.at });
          feature.activity.push(event(req, "workflow_qa_passed", { qaId: item.id, operationId }));

        }
      }
      if (policy.acceptance === "automatic") await acceptEligible(req, items, policy, project, session);
      return item;
    }, null, session);
  });
  res.send(result);
});

router.post("/:id/acceptance", async (req, res) => {
  permit(req.projectRole, "administer");
  const { version } = parse(Joi.object({ version: Joi.number().integer().positive().required() }), req.body);
  const result = await acceptanceTransaction(req, (session, project, role) => {
    permit(role, "administer");
    return mutate(req, async (items, { policy }) => {
      const item = ensureActive(findItem(items, req.params.id));
      const accepted = item.activity.at(-1);
      if (item.status === "done" && accepted?.type === "accepted" &&
          accepted.method === "owner" && item.version === version + 1) return { unchangedTicket: item };
      requireVersion(item, version);
      if (!policy.revision || policy.acceptance !== "owner") {
        throw new ConflictError("This project does not use explicit owner acceptance.");
      }
      const projected = findItem(projectWork(items, policy).items, item.id);
      const problem = acceptanceProblem(item, projected, policy, project) || await defectBlocker(project, item, session);
      if (problem) throw new ConflictError(problem);
      acceptItem(req, item, policy, "owner", currentVerification(item, policy, project));
      return item;
    }, null, session);
  });
  res.send(result);
});

router.post("/:id/comments", async (req, res) => {
  permit(req.projectRole, "comment");
  const { text } = parse(comment, req.body);
  const id = randomUUID();
  const entry = event(req, "commented");
  const result = await mutate(req, items => {
    const item = ensureActive(findItem(items, req.params.id));
    const record = { id, text, authorId: entry.actorId, createdAt: entry.at };
    item.comments.push(record);
    item.activity.push({ ...entry, commentId: id });
    item.updatedAt = entry.at;
    return record;
  });
  res.status(201).send(result);
});

router.post("/:id/attachments", (req, res, next) => {
  permit(req.projectRole, "evidence");
  upload(req, res, error => next(error ? new BadRequestError("Upload one file up to 5 MiB") : undefined));
}, async (req, res) => {
  if (!req.file) throw new BadRequestError("Choose a file");
  const id = randomUUID();
  const graph = await Graph.findById(req.project._id).lean();
  ensureActive(findItem(graph?.items || [], req.params.id));
  const entry = event(req, "attached");
  const record = {
    id, name: req.file.originalname.slice(0, 200), size: req.file.size,
    authorId: entry.actorId, createdAt: entry.at,
  };
  await Attachment.create({
    _id: id, projectId: req.project._id, itemId: req.params.id, content: req.file.buffer,
  });
  try {
    await mutate(req, items => {
      const item = ensureActive(findItem(items, req.params.id));
      item.attachments.push(record);
      item.activity.push({ ...entry, attachmentId: id });
      item.updatedAt = entry.at;
    });
  } catch (error) {
    await Attachment.deleteOne({ _id: id }).catch(() => {});
    throw error;
  }
  res.status(201).send(record);
});

router.get("/:id/attachments/:attachmentId", async (req, res) => {
  const graph = await Graph.findById(req.project._id).lean();
  const item = findItem(graph?.items || [], req.params.id);
  const record = item.attachments.find(entry => entry.id === req.params.attachmentId);
  if (!record) throw new NotFoundError("Attachment not found");
  const blob = await Attachment.findById(record.id);
  if (!blob) throw new NotFoundError("Attachment not found");
  res.set("X-Content-Type-Options", "nosniff");
  res.attachment(record.name).type("application/octet-stream").send(blob.content);
});

async function defectChanged(req, defectId, session, cleared) {
  return mutate(req, async (items, { policy }) => {
    if (!policy.revision) return { unchangedTicket: {} };
    const linked = items.filter(item => item.qaBugId === defectId);
    if (!linked.length) return { unchangedTicket: {} };
    if (!cleared) {
      for (const item of linked.filter(item => item.status === "done" || item.status === "review")) {
        const entry = event(req, "verification_invalidated", { defectId });
        Object.assign(item, { status: "review", version: item.version + 1, updatedAt: entry.at });
        item.activity.push(entry);
      }
    } else if (policy.acceptance === "automatic") {
      await acceptEligible(req, items, policy, req.project, session);
    }
    return {};
  }, null, session);
}

module.exports = router;
module.exports.defectChanged = defectChanged;
