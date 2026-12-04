const Bug = require("./model");
const { validateDefectAssignee } = require("./controller");
const { access } = require("../access");
const { Graph } = require("../work/model");
const NotFoundError = require("../../../core/errors/not-found-error");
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

async function requireIndependentReview(bug, account) {
  const graph = await Graph.findById(bug.projectId, "items").lean();
  const actor = String(account);
  const id = String(bug._id);
  const implemented = String(bug.assignee) === actor ||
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
  if (implemented) throw new ForbiddenError("Independent QA requires a reviewer who did not implement this correction.");
}

function qualityView(bug) {
  const state = bug.quality?.state || stateByStatus[bug.status];
  return { state, status: bug.status, priority: bug.priority, severity: bug.quality?.severity || null,
    revision: bug.quality?.revision || 0, history: bug.quality?.history || [], allowed: transitions[state] || [] };
}

async function getQuality(req, res, next) {
  try {
    const { bug } = await authorizedBug(req.params.bugId, req.user._id, "readQuality");
    return res.json(qualityView(bug));
  } catch (error) {
    return next(error);
  }
}

async function updateQuality(req, res, next) {
  try {
    const account = req.user._id;
    const { bug, project } = await authorizedBug(req.params.bugId, account, "reviewDefect");
    const { state, severity, priority, revision, reason = "", assignee } = req.body;
    const previous = bug.quality?.state || stateByStatus[bug.status];
    if (["verified", "closed"].includes(state)) await requireIndependentReview(bug, account);
    const problem = qualityProblem(previous, state, reason);
    if (problem) return res.status(400).json({ message: problem });
    if ((bug.quality?.revision || 0) !== revision) return res.status(409).json({ message: "Defect changed. Refresh and retry." });
    if (revision >= 200) return res.status(409).json({ message: "The defect has reached its quality history limit." });
    const assignment = assignee === undefined ? {} : { assignee };
    if (assignee !== undefined) await validateDefectAssignee(project, assignee);
    if (["verified", "closed"].includes(state) && String(assignee) === String(account)) {
      throw new ForbiddenError("Independent QA requires a reviewer who did not implement this correction.");
    }
    const previousAssignment = assignee === undefined ? {} : { previousAssignee: bug.assignee };
    const updated = await Bug.findOneAndUpdate({
      _id: bug._id, projectId: bug.projectId, "quality.revision": revision || { $exists: false },
    }, {
      $set: { ...assignment, status: statusByState[state], priority, "quality.state": state, "quality.severity": severity },
      $inc: { "quality.revision": 1 },
      $push: { "quality.history": { actor: account, from: previous, to: state, severity, priority, reason, ...previousAssignment, at: new Date() } },
    }, { new: true, runValidators: true }).lean();
    return updated ? res.json(qualityView(updated)) : res.status(409).json({ message: "Defect changed. Refresh and retry." });
  } catch (error) {
    return next(error);
  }
}

module.exports = { getQuality, updateQuality, qualityProblem, statusByState };
