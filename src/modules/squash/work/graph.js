const BadRequestError = require("../../../core/errors/bad-request-error");

const parents = {
  milestone: [],
  release: ["milestone"],
  epic: ["milestone", "release"],
  story: ["milestone", "release", "epic"],
  task: ["milestone", "release", "epic", "story"],
  bug: ["milestone", "release", "epic", "story"],
  subtask: ["story", "task", "bug"],
  sprint: [],
};

function validateGraph(items) {
  const byId = new Map(items.map(item => [item.id, item]));
  for (const item of items) {
    const seen = new Set([item.id]);
    for (let id = item.parentId; id; id = byId.get(id)?.parentId) {
      if (seen.has(id)) throw new BadRequestError("Circular hierarchy is not allowed");
      seen.add(id);
    }
    const testingTask = byId.get(item.testingTaskId);
    if (item.testingTaskId && (item.type !== "bug" || testingTask?.discipline !== "qa" ||
      (testingTask.type === "bug" || planning.has(testingTask.type)) || testingTask.archivedAt)) {
      throw new BadRequestError("Choose an active QA testing task in this project");
    }
    const parent = byId.get(item.parentId);
    if ((item.parentId && (parent?.archivedAt || !parents[item.type]?.includes(parent?.type))) ||
        (item.type === "subtask" && !parent)) {
      throw new BadRequestError("Choose a valid parent for this work type");
    }
    if (item.sprintId && (item.type === "sprint" || (byId.get(item.sprintId)?.type !== "sprint" || byId.get(item.sprintId)?.archivedAt))) {
      throw new BadRequestError("Sprint must belong to this project");
    }
    if (item.startDate && item.dueDate && item.startDate > item.dueDate) {
      throw new BadRequestError("Due date must be on or after the start date");
    }
    if (item.prerequisiteIds.some(id => !byId.has(id) || byId.get(id).archivedAt || byId.get(id).removedAt)) {
      throw new BadRequestError("Prerequisites must belong to this project");
    }
  }

  const { dependencies } = completionGraph(items, byId);
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new BadRequestError("Circular prerequisites are not allowed");
    visiting.add(id);
    for (const dependency of dependencies.get(id)) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  }
  for (const item of items) visit(item.id);
}
function groupChildren(items) {
  const children = new Map();
  for (const item of items) {
    if (item.archivedAt || item.removedAt) continue;
    if (!children.has(item.parentId)) children.set(item.parentId, []);
    children.get(item.parentId).push(item);
  }
  return children;
}

const planning = new Set(["milestone", "release", "epic", "sprint"]);

function completionGraph(items, byId) {
  const children = groupChildren(items);
  const members = new Map();
  const defects = new Map();
  for (const item of items) {
    if (!item.testingTaskId || item.archivedAt || item.removedAt || item.status === "rejected") continue;
    if (!defects.has(item.testingTaskId)) defects.set(item.testingTaskId, []);
    defects.get(item.testingTaskId).push(item.id);
  }
  for (const item of items) {
    if (item.archivedAt || item.removedAt || item.type === "sprint" || !item.sprintId) continue;
    if (!members.has(item.sprintId)) members.set(item.sprintId, []);
    members.get(item.sprintId).push(item);
  }
  const scope = new Map();
  const applicable = new Map();
  const dependencies = new Map();
  const sprintIds = new Map();
  for (const item of items) {
    const entries = item.type === "sprint" ? members.get(item.id) : children.get(item.id);
    scope.set(item.id, entries || []);
    const prerequisites = new Set(defects.get(item.id));
    const sprints = new Set();
    for (let ancestor = item; ancestor; ancestor = byId.get(ancestor.parentId)) {
      for (const id of ancestor.prerequisiteIds) prerequisites.add(id);
      if (ancestor.sprintId) sprints.add(ancestor.sprintId);
      for (const id of byId.get(ancestor.sprintId)?.prerequisiteIds || []) prerequisites.add(id);
    }
    sprintIds.set(item.id, [...sprints]);
    applicable.set(item.id, [...prerequisites]);
    dependencies.set(item.id, [...prerequisites, ...(entries || []).map(entry => entry.id)]);
  }
  return { scope, applicable, dependencies, sprintIds };
}

function projectWork(items) {
  const byId = new Map(items.map(item => [item.id, item]));
  const { scope, applicable, sprintIds } = completionGraph(items, byId);
  const completion = new Map();
  const leaves = new Map();
  const visiting = new Set();
  const ownUnit = item => !item.archivedAt && !item.removedAt &&
    (item.type === "bug" || (!scope.get(item.id).length && !planning.has(item.type)));

  function complete(item) {
    if (!item || item.archivedAt || item.removedAt || visiting.has(item.id)) return false;
    if (completion.has(item.id)) return completion.get(item.id);
    visiting.add(item.id);
    const descendants = scope.get(item.id);
    const applicableWork = descendants.filter(entry => units(entry).size);
    const done = !item.revalidationIds?.length &&
      applicable.get(item.id).every(id => complete(byId.get(id))) &&
      (applicableWork.length > 0 || ownUnit(item)) && applicableWork.every(complete) &&
      (!ownUnit(item) || (item.status === "done" || item.status === "rejected"));
    visiting.delete(item.id);
    completion.set(item.id, done);
    return done;
  }

  function units(item) {
    if (leaves.has(item.id)) return leaves.get(item.id);
    const descendants = scope.get(item.id);
    const result = new Set(descendants.flatMap(entry => [...units(entry)]));
    if (ownUnit(item) && !result.size) result.add(item);
    leaves.set(item.id, result);
    return result;
  }

  // Planning scope counts each top-level actionable ticket once. Its children count in its own progress.
  function grouped(entries) {
    return new Set([...entries].flatMap(item =>
      planning.has(item.type) ? [...grouped(scope.get(item.id))] :
        units(item).size ? [item] : []));
  }

  function totals(entries) {
    const verified = [...entries].filter(item => {
      if (!complete(item)) return false;
      for (let ancestor = item; ancestor; ancestor = byId.get(ancestor.parentId)) {
        if (ancestor.revalidationIds?.length || byId.get(ancestor.sprintId)?.revalidationIds?.length) return false;
      }
      return true;
    });
    return { done: verified.length, total: entries.size };
  }

  const projected = items.map(({ activity, comments, ...item }) => {
    const dependencies = item.type === "bug" ? [...new Set([...applicable.get(item.id), ...scope.get(item.id).map(child => child.id)])] : applicable.get(item.id);
    const waitingOn = dependencies.filter(id => !complete(byId.get(id)));
    const revalidationIds = [...new Set([...(item.revalidationIds || []),
      ...(item.status === "done" ? waitingOn : [])])];
    return {
      ...item,
      progress: totals(item.type === "sprint" ? units(item) :
        scope.get(item.id).length ? grouped(scope.get(item.id)) : units(item)),
      complete: complete(item),
      waitingOn,
      revalidationIds,
      sprintIds: sprintIds.get(item.id),
      automaticCompletion: !ownUnit(byId.get(item.id)),
      readyToStart: !item.archivedAt && !item.removedAt && item.status === "ready" && !waitingOn.length && !complete(item),
      commentCount: comments.length,
      activityCount: activity.length,
    };
  });
  const roots = items.filter(item => !item.parentId && item.type !== "sprint");
  return { items: projected, progress: totals(grouped(roots)) };
}

module.exports = { parents, validateGraph, projectWork };
