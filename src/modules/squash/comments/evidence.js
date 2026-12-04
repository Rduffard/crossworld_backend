const { createHash, randomUUID } = require("node:crypto");
const Comment = require("./model");
const Bug = require("../bugs/model");
const { Attachment } = require("../work/model");
const transaction = require("../work/transaction");
const { access, permit } = require("../access");
const BadRequestError = require("../../../core/errors/bad-request-error");
const ConflictError = require("../../../core/errors/conflict-error");
const NotFoundError = require("../../../core/errors/not-found-error");

function externalLink(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

const downloadPath = (commentId, attachmentId) => "/squash/comments/" + commentId + "/evidence/" + attachmentId;
const itemKey = commentId => "defect-comment:" + commentId;

function exposeEvidence(comment) {
  const migrated = new Map((comment.protectedEvidence || []).map(entry => [entry.index, entry]));
  const attachments = comment.attachments || [];
  return {
    ...comment, protectedEvidence: undefined,
    attachments: attachments.map((address, index) => migrated.has(index)
      ? downloadPath(comment._id, migrated.get(index).id) : address),
    evidence: attachments.map((address, index) => {
      const entry = migrated.get(index);
      if (entry) return { index, kind: "protected", name: entry.name, size: entry.size,
        path: downloadPath(comment._id, entry.id), migratedBy: entry.actor, migratedAt: entry.at };
      return { index, kind: "legacy", url: externalLink(address) ? address : null };
    }),
  };
}

async function evidenceAccess(req, action) {
  if (!/^[0-9a-f]{24}$/i.test(req.params.commentId)) throw new NotFoundError("Evidence unavailable");
  const comment = await Comment.findById(req.params.commentId).lean();
  const bug = comment && await Bug.findById(comment.bugId, "projectId").lean();
  if (!bug) throw new NotFoundError("Evidence unavailable");
  const { project } = await access(bug.projectId, req.user._id, action, "Evidence unavailable");
  return { project, comment };
}

async function migrate(req, res) {
  const { project, comment } = await evidenceAccess(req, "editProject");
  const index = Number(req.params.index);
  if (!Number.isSafeInteger(index) || String(index) !== req.params.index || index < 0 || index >= (comment.attachments?.length || 0)) {
    throw new NotFoundError("Legacy evidence unavailable");
  }
  if (!req.file?.size) throw new BadRequestError("Choose a local evidence file up to 5 MiB.");
  const digest = createHash("sha256").update(req.file.buffer).digest("hex");
  const record = await transaction({ project, user: req.user }, async (session, currentProject, role) => {
    permit(role, "editProject");
    const current = await Comment.findById(comment._id).session(session);
    if (!current || current.attachments[index] !== comment.attachments[index]) throw new ConflictError("The evidence link changed.");
    const previous = current.protectedEvidence.find(entry => entry.index === index);
    if (previous) {
      if (previous.digest !== digest) throw new ConflictError("This evidence already has a protected copy.");
      return previous;
    }
    const entry = { id: randomUUID(), index, digest, name: req.file.originalname.slice(0, 200), size: req.file.size,
      actor: req.user._id, at: new Date() };
    await Attachment.create([{ _id: entry.id, projectId: currentProject._id, itemId: itemKey(current._id),
      content: req.file.buffer }], { session });
    current.protectedEvidence.push(entry);
    await current.save({ session });
    return entry;
  });
  res.status(201).send({ path: downloadPath(comment._id, record.id), name: record.name, size: record.size });
}

async function download(req, res) {
  const { project, comment } = await evidenceAccess(req, "read");
  const record = comment.protectedEvidence?.find(entry => entry.id === req.params.attachmentId);
  const part = record && await Attachment.findOne({ _id: record.id, projectId: project._id, itemId: itemKey(comment._id) });
  if (!part) throw new NotFoundError("Evidence unavailable");
  res.set("X-Content-Type-Options", "nosniff");
  res.attachment(record.name).type("application/octet-stream").send(part.content);
}

module.exports = { externalLink, exposeEvidence, evidenceAccess, itemKey, migrate, download };
