const { roleFor } = require("../access");
const Bug = require("../bugs/model");
const ConflictError = require("../../../core/errors/conflict-error");

const materialFields = ["title", "description", "type", "criteria", "qaBugId", "assigneeId",
  "parentId", "sprintId", "prerequisiteIds"];

function defectImplementers(defect) {
  return new Set([
    defect?.assignee && String(defect.assignee),
    ...(defect?.quality?.history || []).flatMap(entry => [
      entry.previousAssignee && String(entry.previousAssignee),
      (entry.to === "correction" || (entry.from === "correction" && entry.to === "retest")) && String(entry.actor),
    ]),
  ].filter(Boolean));
}

function implementers(item) {
  const recordedStatus = item.activity.some(entry => entry.changes?.status);
  return new Set([
    item.assigneeId,
    ...item.activity.flatMap(entry => {
      const changes = entry.changes || {};
      return [changes.assigneeId?.from, changes.assigneeId?.to,
        (["in_progress", "review"].includes(changes.status?.to) ||
          changes.description || changes.criteria || (entry.type === "created" && (entry.implementationStarted ??
            (!recordedStatus && ["in_progress", "review"].includes(item.status))))) && entry.actorId];
    }),
  ].filter(Boolean));
}

function reviewers(project, item) {
  const actors = implementers(item);
  return [...new Set([project.owner, ...project.members].map(String))]
    .filter(id => !actors.has(id) && ["owner", "qa"].includes(roleFor(project, id)));
}

function currentVerification(item, policy, project) {
  const record = item.activity.findLast(entry => ["verification_recorded", "verification_invalidated"].includes(entry.type));
  if (record?.type !== "verification_recorded" || record.policy.revision !== policy.revision) return null;
  const role = roleFor(project, record.actorId);
  if (record.method === "independent_qa" && (item.workflow?.kind === "qa"
    ? !["owner", "qa", ...(policy.verification === "self_permitted" ? ["worker"] : [])].includes(role) || item.assigneeId !== record.actorId
    : !reviewers(project, item).includes(record.actorId))) return null;
  if (record.method === "self_verification" && !["owner", "worker", ...(item.workflow?.kind === "qa" ? ["qa"] : [])].includes(role)) return null;
  return record;
}

async function defectBlocker(project, item, session) {
  if (!item.qaBugId) return null;
  const filter = { _id: item.qaBugId, projectId: project._id };
  // Writing the linked record makes a concurrent reopen conflict with acceptance.
  const defect = session
    ? await Bug.findOneAndUpdate(filter, { $inc: { acceptanceFence: 1 } }, { session, timestamps: false }).lean()
    : await Bug.findOne(filter).lean();
  if (!defect || (defect.quality?.state
    ? !["verified", "closed", "rejected"].includes(defect.quality.state)
    : !["resolved", "closed"].includes(defect.status))) {
    return "Resolve and verify the linked defect before accepting this work.";
  }
  return null;
}

function acceptanceProblem(item, projected, policy, project) {
  if (projected.automaticCompletion) return "Completion is calculated from verified child work.";
  if (item.status !== "review") return "Move the implemented work to Review before verifying it.";
  if (policy.verification === "independent" && item.workflow?.kind !== "qa" && !reviewers(project, item).length) {
    return "Independent QA has no eligible reviewer. The owner can grant QA access to a distinct reviewer or change project policy.";
  }
  const record = currentVerification(item, policy, project);
  if (!record) return "Record functional verification for the current policy and work.";
  if (record.outcome !== "pass") return "Correct failed verification checks and record a new result.";
  if (projected.waitingOn.length) return "Complete the outstanding prerequisites before acceptance.";
  return null;
}

function requireVersion(item, version) {
  if (item.version !== version) throw new ConflictError("This item changed. Refresh before submitting verification or acceptance.");
}

module.exports = { defectImplementers, materialFields, reviewers, currentVerification, defectBlocker, acceptanceProblem, requireVersion };
