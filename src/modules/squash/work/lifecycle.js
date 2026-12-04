const { randomUUID } = require("node:crypto");
const { Joi } = require("celebrate");
const ConflictError = require("../../../core/errors/conflict-error");
const NotFoundError = require("../../../core/errors/not-found-error");

function ensureActive(item) {
  if (item.archivedAt) throw new ConflictError("Restore this work item before changing it.");
  return item;
}

function isolatedLeaf(items, item) {
  return !item.testingTaskId && !items.some(other =>
    other.testingTaskId === item.id || other.parentId === item.id || other.sprintId === item.id || other.prerequisiteIds.includes(item.id));
}

function registerLifecycle(router, { parse, mutate, projectTransaction, event, itemId, findItem, permit }) {
  function ownerChange(req, operation) {
    permit(req.projectRole, "administer");
    return projectTransaction(req, (session, _project, role) => {
      permit(role, "administer");
      return mutate(req, operation, null, session);
    });
  }

  router.post("/:id/clone", async (req, res) => {
    const { operationId } = parse(Joi.object({ operationId: itemId.required() }), req.body);
    const result = await ownerChange(req, items => {
      const source = findItem(items, req.params.id);
      const entry = event(req, "cloned", { operationId, sourceId: source.id });
      const previous = items.find(item => item.activity.some(activity => activity.type === "cloned" &&
        activity.operationId === operationId && activity.actorId === entry.actorId));
      if (previous) {
        if (!previous.activity.some(activity => activity.operationId === operationId && activity.sourceId === source.id)) {
          throw new ConflictError("This clone operation belongs to a different work item.");
        }
        return { unchangedTicket: previous };
      }
      if (items.length >= 1000) throw new ConflictError("This project has reached 1,000 work items.");
      const item = {
        id: randomUUID(), number: items.length + 1, version: 1, type: source.type,
        title: ("Copy of " + source.title).slice(0, 140), description: source.description,
        priority: source.priority, status: "backlog", assigneeId: null,
        parentId: source.type === "subtask" ? source.parentId : null,
        sprintId: null, discipline: source.discipline, prerequisiteIds: [], labels: source.labels,
        criteria: source.criteria.map(({text}) => ({text, done:false})), estimate: source.estimate,
        startDate: null, dueDate: null, updatedAt: entry.at, createdAt: entry.at,
        comments: [], attachments: [], activity: [entry],
      };
      items.push(item);
      return item;
    });
    res.status(201).send(result);
  });

  router.patch("/:id/archive", async (req, res) => {
    const { version, archived } = parse(Joi.object({
      version: Joi.number().integer().positive().required(), archived: Joi.boolean().required(),
    }), req.body);
    const result = await ownerChange(req, items => {
      const item = findItem(items, req.params.id);
      if (Boolean(item.archivedAt) === archived) return { unchangedTicket: item };
      if (item.version !== version) throw new ConflictError("This work item changed. Refresh it before continuing.");
      if (archived && !isolatedLeaf(items, item)) {
        throw new ConflictError("Remove dependent, child, sprint, or QA relationships before archiving this item.");
      }
      const entry = event(req, archived ? "archived" : "restored");
      Object.assign(item, { archivedAt: archived ? entry.at : null,
        updatedAt: entry.at, version: item.version + 1 });
      item.activity.push(entry);
      return item;
    });
    res.send(result);
  });

  router.delete("/:id", async (req, res) => {
    const { version, confirmNumber } = parse(Joi.object({
      version: Joi.number().integer().positive().required(), confirmNumber: Joi.number().integer().positive().required(),
    }), req.body);
    await ownerChange(req, items => {
      const index = items.findIndex(entry => entry.id === req.params.id);
      if (index === -1) throw new NotFoundError("Work item not found");
      const item = items[index];
      if (item.removedAt && item.number === confirmNumber) return { unchangedTicket: {} };
      if (item.version !== version || item.number !== confirmNumber) throw new ConflictError("The ticket changed. Confirm the current ticket before deleting.");
      if (!item.archivedAt || item.status !== "backlog" || !isolatedLeaf(items, item) ||
          item.comments.length || item.attachments.length ||
          item.prerequisiteIds.length || item.activity.some(entry => !["created", "cloned", "archived", "restored"].includes(entry.type))) {
        throw new ConflictError("Permanent deletion is available for archived draft tickets without history, evidence or relationships.");
      }
      items[index] = { id: item.id, number: item.number, removedAt: new Date().toISOString(),
        prerequisiteIds: [], activity: [], attachments: [], comments: [] };
      return {};
    });
    res.sendStatus(204);
  });
}

module.exports = { ensureActive, registerLifecycle };
