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
const Bug = require("../bugs/model");
const User = require("../../users/model");
const { Graph, Attachment } = require("./model");
const { parents, validateGraph, projectWork } = require("./graph");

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
  if (!item) throw new NotFoundError("Work item not found");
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

function retainRevalidation(items, previous, req) {
  const waitingBefore = new Map(previous.filter(item => item.status === "done")
    .map(item => [item.id, item.waitingOn]));
  for (;;) {
    let changed = false;
    for (const projected of projectWork(items).items) {
      if (projected.status !== "done" || !waitingBefore.has(projected.id)) continue;
      const item = findItem(items, projected.id);
      const ids = [...new Set([...(item.revalidationIds || []),
        ...waitingBefore.get(item.id), ...projected.waitingOn])];
      if (ids.length === (item.revalidationIds?.length || 0)) continue;
      const entry = event(req, "revalidation_required", { prerequisiteIds: ids });
      Object.assign(item, { revalidationIds: ids, version: item.version + 1, updatedAt: entry.at });
      item.activity.push(entry);
      changed = true;
    }
    if (!changed) return;
  }
}

async function mutate(req, apply, validate) {
  const project = req.project;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const previous = await Graph.findById(project._id).lean();
    const items = previous?.items || [];
    const previousProjection = projectWork(items).items;
    const now = Date.now();
    const createOperations = (previous?.createOperations || []).filter(operation => operation.expiresAt > now);
    const result = await apply(items, { createOperations, now });
    if (result?.replayedTicket) return result.replayedTicket;
    validateGraph(items);
    retainRevalidation(items, previousProjection, req);
    validate?.(items, result);
    // Leave room below MongoDB's BSON ceiling for storage overhead.
    if (Buffer.byteLength(JSON.stringify({ items, createOperations })) > 10 * 1024 * 1024) {
      throw new ConflictError("This project has reached its work storage limit");
    }
    if (previous) {
      const written = await Graph.updateOne(
        { _id: project._id, revision: previous.revision },
        { $set: { items, createOperations }, $inc: { revision: 1 } },
      );
      if (written.modifiedCount) return result;
    } else {
      try {
        await Graph.create({ _id: project._id, revision: 1, items, createOperations });
        return result;
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
  }
  throw new ConflictError("Another edit is in progress. Try again.");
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

router.get("/", async (req, res) => {
  const graph = await Graph.findById(req.project._id).lean();
  const actorId = String(req.user._id);
  const etag = `"squash-work-v2-${actorId}-${req.project._id}-${graph?.revision || 0}-${req.project.updatedAt.getTime()}"`;
  res.vary("Authorization");
  res.set("ETag", etag);
  if (req.fresh) return res.sendStatus(304);
  const people = await User.find({ _id: { $in: [...memberIds(req.project)] } }, "name").lean();
  res.send({
    ...projectWork(graph?.items || []),
    actorId,
    canAddMembers: req.projectRole === "owner",
    role: req.projectRole,
    people: people.map(person => ({ id: String(person._id), name: person.name })),
  });
});

router.post("/", async (req, res) => {
  permit(req.projectRole, "createWork");
  const input = parse(create, req.body);
  if (req.projectRole === "worker" &&
      (["sprint", "epic", "release", "milestone"].includes(input.type) ||
       (input.assigneeId && input.assigneeId !== String(req.user._id)))) {
    throw new ForbiddenError("Workers can create actionable work assigned to themselves or left unassigned.");
  }
  const header = req.get("Idempotency-Key");
  const key = header === undefined ? null : parse(itemId.lowercase(), header);
  const actorId = String(req.user._id);
  // Joi normalizes fields and defaults before hashing. Sort object keys at
  // each level so semantically identical JSON object order replays safely.
  const hash = key && createHash("sha256").update(JSON.stringify(input, (_field, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]))
      : value)).digest("hex");
  const result = await mutate(req, async (items, { createOperations, now }) => {
    const prior = key && createOperations.find(operation => operation.key === key && operation.actorId === actorId);
    if (prior) {
      if (prior.hash !== hash) throw new ConflictError("This creation operation was already used with different ticket data.");
      return { replayedTicket: findItem(items, prior.itemId) };
    }
    validateAssignment(req.project, input.assigneeId);
    await validateQa(req.project, input);
    const id = randomUUID();
    const created = { ...event(req, "created"), at: new Date(now).toISOString() };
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
  res.send({ ...item, ...findItem(projectWork(items).items, req.params.id) });
});

router.patch("/:id", async (req, res) => {
  permit(req.projectRole, "editWork");
  const { version, revalidate, ...input } = parse(Joi.object({
    ...fields,
    revalidate: Joi.boolean().valid(true),
    version: Joi.number().integer().positive().required(),
  }).min(2), req.body);
  let completing;
  const result = await mutate(req, async items => {
    const item = findItem(items, req.params.id);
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
    if (Object.keys(changes).length) {
      const entry = event(req, "updated", { changes });
      Object.assign(item, input, { version: item.version + 1, updatedAt: entry.at });
      if (input.status && input.status !== "done") delete item.revalidationIds;
      item.activity.push(entry);
    }
    return item;
  }, (items, item) => { if (completing || revalidate) requireCompletion(items, item, revalidate); });
  res.send(result);
});

router.post("/:id/comments", async (req, res) => {
  permit(req.projectRole, "comment");
  const { text } = parse(comment, req.body);
  const id = randomUUID();
  const entry = event(req, "commented");
  const result = await mutate(req, items => {
    const item = findItem(items, req.params.id);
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
  findItem(graph?.items || [], req.params.id);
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
      const item = findItem(items, req.params.id);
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

module.exports = router;
