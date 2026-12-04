const Bug = require("./model");
const { validateDefectAssignee } = require("./controller");
const { legacy } = require("../projects/verification");
const acceptanceTransaction = require("../work/transaction");
const { access, permit } = require("../access");
const { Graph } = require("../work/model");
const NotFoundError = require("../../../core/errors/not-found-error");
const BadRequestError = require("../../../core/errors/bad-request-error");
const ConflictError = require("../../../core/errors/conflict-error");
const ForbiddenError = require("../../../core/errors/forbidden-error");

const statusByState = {
  triage: "open", accepted: "open", assigned: "open", correction: "in_progress", retest: "in_progress",
  verified: "resolved", closed: "closed", reopened: "open", deferred: "open", rejected: "closed",
};
const stateByStatus = { open: "triage", in_progress: "correction", resolved: "verified", closed: "closed" };
const transitions = {
  triage: ["accepted", "deferred", "rejected"], accepted: ["assigned", "deferred"],
  assigned: ["correction", "deferred"], correction: ["retest", "deferred"],
  retest: ["verified", "reopened"], verified: ["closed", "reopened"], closed: ["reopened"],
  reopened: ["triage", "assigned", "correction"], deferred: ["triage"], rejected: ["triage"],
};
const needsReason = new Set(["verified", "reopened", "deferred", "rejected"]);

function qualityProblem(previous, next, reason) {
  if (previous !== next && !transitions[previous]?.includes(next)) return "That quality transition is unavailable.";
  if (previous !== next && needsReason.has(next) && !reason) return "Record the evidence or reason for this decision.";
  return null;
}

async function authorizedBug(bugId, account, action) {
  const bug = await Bug.findById(bugId).lean();
  if (!bug) throw new NotFoundError("Defect not found");
  const { project } = await access(bug.projectId, account, action, "Defect not found");
  return { bug, project };
}

function implementedCorrection(bug, account, graph) {
  const actor = String(account);
  const id = String(bug._id);
  return String(bug.assignee) === actor ||
    bug.quality?.history.some(entry => String(entry.previousAssignee) === actor ||
      (String(entry.actor) === actor &&
      (entry.to === "correction" || (entry.from === "correction" && entry.to === "retest")))) ||
    graph?.items.some(item => {
      const linked = item.qaBugId === id || item.activity.some(event =>
        [event.changes?.qaBugId?.from, event.changes?.qaBugId?.to].includes(id));
      return linked && (item.assigneeId === actor || item.activity.some(event =>
        (event.actorId === actor && (event.changes?.description || event.changes?.criteria ||
          ["in_progress", "done"].includes(event.changes?.status?.to))) ||
        event.changes?.assigneeId?.from === actor));
    });
}

function qualityView(bug) {
  const state = bug.quality?.state || stateByStatus[bug.status];
  return { state, status: bug.status, priority: bug.priority, severity: bug.quality?.severity || null,
    revision: bug.quality?.revision || 0, history: bug.quality?.history || [], allowed: transitions[state] || [] };
}

async function getQuality(req, res, next) {
  try {
    const { bug, project } = await authorizedBug(req.params.bugId, req.user._id, "read");
    const { role } = await access(project._id, req.user._id, "read", "Defect not found");
    const policy = await Graph.findById(project._id, "policy").lean();
    if (!(role === "worker" && String(bug.assignee) === String(req.user._id) &&
      policy?.policy?.verification === "self_permitted")) permit(role, "readQuality");
    return res.json(qualityView(bug));
  } catch (error) {
    return next(error);
  }
}

async function updateQuality(req, res) {
  const account = req.user._id;
  const authorized = await authorizedBug(req.params.bugId, account, "read");
  const result = await acceptanceTransaction({ user: req.user, project: authorized.project }, async (session, project, role) => {
    const bug = await Bug.findOne({ _id: authorized.bug._id, projectId: project._id }).session(session).lean();
    if (!bug) throw new NotFoundError("Defect not found");
    if (bug.workflowQaId) throw new ConflictError("Use the linked Engineering correction and QA assignment to update this defect.");
    const graph = await Graph.findById(project._id, "items policy").session(session).lean();
    const policy = graph?.policy || legacy;
    const { state, severity, priority, revision, reason = "", assignee, testedRevision } = req.body;
    const assignedWorker = role === "worker" && String(bug.assignee) === String(account) &&
      policy.verification === "self_permitted" && assignee === undefined &&
      ["correction", "retest", "verified", "reopened", "closed"].includes(state);
    if (!assignedWorker) permit(role, "reviewDefect");
    const previous = bug.quality?.state || stateByStatus[bug.status];
    const isRetest = state === "verified";
    const isReview = isRetest || state === "closed";
    const self = isReview && (assignedWorker || implementedCorrection(bug, account, graph) || String(assignee) === String(account));
    if (self && policy.verification === "independent") {
      throw new ForbiddenError("Independent QA requires a reviewer who did not implement this correction.");
    }
    if (policy.revision && isRetest && (!testedRevision || !reason)) {
      throw new BadRequestError("Record the tested revision and functional retest evidence.");
    }
    const verification = isRetest && policy.revision ? {
      policy, method: self ? "self_verification" : "independent_qa", testedRevision,
    } : {};
    const problem = qualityProblem(previous, state, reason);
    if (problem) throw new BadRequestError(problem);
    if ((bug.quality?.revision || 0) !== revision) throw new ConflictError("Defect changed. Refresh and retry.");
    if (revision >= 200) throw new ConflictError("The defect has reached its quality history limit.");
    const assignment = assignee === undefined ? {} : { assignee };
    if (assignee !== undefined) await validateDefectAssignee(project, assignee);
    const previousAssignment = assignee === undefined ? {} : { previousAssignee: bug.assignee };
    const updated = await Bug.findOneAndUpdate({
      _id: bug._id, projectId: bug.projectId, "quality.revision": revision || { $exists: false },
    }, {
      $set: { ...assignment, status: statusByState[state], priority, "quality.state": state, "quality.severity": severity },
      $inc: { "quality.revision": 1 },
      $push: { "quality.history": { actor: account, from: previous, to: state, severity, priority, reason,
        ...previousAssignment, ...verification, at: new Date() } },
    }, { new: true, runValidators: true, session }).lean();
    if (!updated) throw new ConflictError("Defect changed. Refresh and retry.");
    if (graph && state !== previous) await require("../work/routes").defectChanged({ user: req.user, project },
      String(bug._id), session, ["verified", "closed", "rejected"].includes(state));
    if (graph) await Graph.updateOne({ _id: project._id }, { $inc: { revision: 1 } }, { session });
    return qualityView(updated);
  });
  return res.json(result);
}

module.exports = { getQuality, updateQuality, qualityProblem, statusByState };
