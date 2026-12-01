const { randomUUID } = require("node:crypto");
const router = require("express").Router({ mergeParams: true });
const { Joi } = require("celebrate");
const multer = require("multer");
const auth = require("../../../core/middleware/auth");
const BadRequestError = require("../../../core/errors/bad-request-error");
const ConflictError = require("../../../core/errors/conflict-error");
const NotFoundError = require("../../../core/errors/not-found-error");
const Project = require("../projects/model");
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

const comment = Joi.object({ text: Joi.string().trim().min(1).max(4000).required() });
const upload = multer({ limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 } }).single("file");

function parse(schema, input) {
  const { error, value } = schema.required().validate(input);
  if (error) throw new BadRequestError(error.message);
  return value;
}

router.use(auth, async (req, res, next) => {
  const id = parse(objectId, req.params.projectId);
  const user = req.user._id;
  req.project = await Project.findOne({
    _id: id,
    $or: [{ owner: user }, { members: user }],
  }).lean();
  if (!req.project) throw new NotFoundError("Project not found");
  res.set("Cache-Control", "private, no-cache");
  next();
});

function memberIds(project) {
  return new Set([project.owner, ...project.members].map(String));
}

function findItem(items, id) {
  const item = items.find(entry => entry.id === id);
  if (!item) throw new NotFoundError("Work item not found");
  return item;
}

async function mutate(project, apply) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const previous = await Graph.findById(project._id).lean();
    const items = previous?.items || [];
    const result = await apply(items);
    validateGraph(items, memberIds(project));
    // Leave room below MongoDB's BSON ceiling for storage overhead.
    if (Buffer.byteLength(JSON.stringify(items)) > 10 * 1024 * 1024) {
      throw new ConflictError("This project has reached its work storage limit");
    }
    if (previous) {
      const written = await Graph.updateOne(
        { _id: project._id, revision: previous.revision },
        { $set: { items }, $inc: { revision: 1 } },
      );
      if (written.modifiedCount) return result;
    } else {
      try {
        await Graph.create({ _id: project._id, revision: 1, items });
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
  const etag = `"squash-work-${req.project._id}-${graph?.revision || 0}-${req.project.updatedAt.getTime()}"`;
  res.set("ETag", etag);
  if (req.fresh) return res.sendStatus(304);
  const people = await User.find({ _id: { $in: [...memberIds(req.project)] } }, "name").lean();
  res.send({
    ...projectWork(graph?.items || []),
    canAddMembers: String(req.project.owner) === String(req.user._id),
    people: people.map(person => ({ id: String(person._id), name: person.name })),
  });
});

router.post("/", async (req, res) => {
  const input = parse(create, req.body);
  await validateQa(req.project, input);
  const id = randomUUID();
  const created = event(req, "created");
  const result = await mutate(req.project, items => {
    if (items.length >= 1000) throw new ConflictError("This project has reached 1,000 work items");
    const item = {
      ...input, id, version: 1, number: items.length + 1, createdAt: created.at,
      updatedAt: created.at, activity: [created], comments: [], attachments: [],
    };
    items.push(item);
    return item;
  });
  res.status(201).send(result);
});

router.post("/members", async (req, res) => {
  if (String(req.project.owner) !== String(req.user._id)) {
    throw new NotFoundError("Project not found");
  }
  const { email } = parse(Joi.object({
    email: Joi.string().trim().lowercase().email({ tlds: false }).required(),
  }), req.body);
  const person = await User.findOne({ email }, "name").lean();
  if (!person) throw new NotFoundError("No Crossworld account was found for this email");
  await Project.updateOne({ _id: req.project._id, owner: req.user._id }, {
    $addToSet: { members: person._id },
  });
  res.send({ id: String(person._id), name: person.name });
});
router.get("/:id", async (req, res) => {
  const graph = await Graph.findById(req.project._id).lean();
  res.send(findItem(graph?.items || [], req.params.id));
});

router.patch("/:id", async (req, res) => {
  const { version, ...input } = parse(Joi.object({
    ...fields,
    version: Joi.number().integer().positive().required(),
  }).min(2), req.body);
  const result = await mutate(req.project, async items => {
    const item = findItem(items, req.params.id);
    if (version !== item.version) throw new ConflictError("This item changed. Refresh before editing it again.");
    const updated = { ...item, ...input };
    if ("qaBugId" in input || "type" in input) await validateQa(req.project, updated);
    const changes = Object.fromEntries(Object.keys(input)
      .filter(key => JSON.stringify(item[key]) !== JSON.stringify(input[key]))
      .map(key => [key, { from: item[key], to: input[key] }]));
    if (Object.keys(changes).length) {
      const entry = event(req, "updated", { changes });
      Object.assign(item, input, { version: item.version + 1, updatedAt: entry.at });
      item.activity.push(entry);
    }
    return item;
  });
  res.send(result);
});

router.post("/:id/comments", async (req, res) => {
  const { text } = parse(comment, req.body);
  const id = randomUUID();
  const entry = event(req, "commented");
  const result = await mutate(req.project, items => {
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
    await mutate(req.project, items => {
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
