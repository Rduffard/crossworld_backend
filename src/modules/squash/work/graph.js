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

function validateGraph(items, members) {
  const byId = new Map(items.map(item => [item.id, item]));
  for (const item of items) {
    const parent = byId.get(item.parentId);
    if ((item.parentId && !parents[item.type].includes(parent?.type)) ||
        (item.type === "subtask" && !parent)) {
      throw new BadRequestError("Choose a valid parent for this work type");
    }
    if (item.sprintId && byId.get(item.sprintId)?.type !== "sprint") {
      throw new BadRequestError("Sprint must belong to this project");
    }
    if (item.assigneeId && !members.has(item.assigneeId)) {
      throw new BadRequestError("Assignee must be a project member");
    }
    if (item.startDate && item.dueDate && item.startDate > item.dueDate) {
      throw new BadRequestError("Due date must be on or after the start date");
    }
    if (item.prerequisiteIds.some(id => !byId.has(id))) {
      throw new BadRequestError("Prerequisites must belong to this project");
    }
  }

  // Completion can depend on explicit prerequisites and aggregated child work.
  // Checking both together also catches a task waiting on its own parent.
  const children = groupChildren(items);
  const visiting = new Set();
  const visited = new Set();
  function visit(item) {
    if (visited.has(item.id)) return;
    if (visiting.has(item.id)) throw new BadRequestError("Circular prerequisites are not allowed");
    visiting.add(item.id);
    for (const id of item.prerequisiteIds) visit(byId.get(id));
    for (const child of children.get(item.id) || []) visit(child);
    visiting.delete(item.id);
    visited.add(item.id);
  }
  for (const item of items) visit(item);
}

function groupChildren(items) {
  const children = new Map();
  for (const item of items) {
    if (!children.has(item.parentId)) children.set(item.parentId, []);
    children.get(item.parentId).push(item);
  }
  return children;
}

function projectWork(items) {
  const children = groupChildren(items);
  const byId = new Map(items.map(item => [item.id, item]));
  const progressById = new Map();
  const completionById = new Map();

  function complete(item) {
    if (completionById.has(item.id)) return completionById.get(item.id);
    const descendants = children.get(item.id) || [];
    const done = (descendants.length ? descendants.every(complete) : item.status === "done") &&
      item.prerequisiteIds.every(id => complete(byId.get(id)));
    completionById.set(item.id, done);
    return done;
  }

  function progress(item) {
    if (progressById.has(item.id)) return progressById.get(item.id);
    const descendants = children.get(item.id) || [];
    const totals = descendants.length
      ? descendants.map(progress).reduce((sum, leaf) => ({
        done: sum.done + leaf.done,
        total: sum.total + leaf.total,
      }), { done: 0, total: 0 })
      : { done: Number(complete(item)), total: 1 };
    progressById.set(item.id, totals);
    return totals;
  }

  const projected = items.map(({ activity, comments, ...item }) => {
    const waitingOn = item.prerequisiteIds.filter(id => !complete(byId.get(id)));
    return {
      ...item,
      progress: progress(item),
      complete: complete(item),
      waitingOn,
      readyToStart: item.status === "ready" && waitingOn.length === 0,
      commentCount: comments.length,
      activityCount: activity.length,
    };
  });
  const totals = (children.get(null) || []).filter(item => item.type !== "sprint")
    .map(progress).reduce((sum, entry) => ({
      done: sum.done + entry.done,
      total: sum.total + entry.total,
    }), { done: 0, total: 0 });
  return { items: projected, progress: totals };
}

module.exports = { parents, validateGraph, projectWork };
