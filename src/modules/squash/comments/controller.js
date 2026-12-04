const mongoose = require("mongoose");
const Comment = require("./model");
const Bug = require("../bugs/model");
const { externalLink, exposeEvidence, itemKey, evidenceAccess } = require("./evidence");
const { Attachment } = require("../work/model");
const transaction = require("../work/transaction");
const { access, permit } = require("../access");

const BadRequestError = require("../../../core/errors/bad-request-error");
const ForbiddenError = require("../../../core/errors/forbidden-error");
const NotFoundError = require("../../../core/errors/not-found-error");

async function requireBugAccess(userId, bugId, action, unavailable = "Defect not found") {
  const bug = await Bug.findById(bugId).select("projectId").lean();
  if (!bug) throw new NotFoundError(unavailable);
  await access(bug.projectId, userId, action, unavailable);
}

/**
 * GET /squash/comments?bugId=<id>
 */
const getComments = async (req, res, next) => {
  try {
    const { bugId } = req.query;

    if (!bugId) {
      throw new BadRequestError("bugId query param is required");
    }

    if (!mongoose.isValidObjectId(bugId)) {
      throw new BadRequestError("Invalid bugId");
    }

    await requireBugAccess(req.user._id, bugId);
    const comments = await Comment.find({ bugId })
      .sort({ createdAt: -1 })
      .populate("author", "name avatar")
      .lean();

    res.send(comments.map(exposeEvidence));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /squash/comments
 * body: { bugId, text, attachments?: string[] }
 */
const createComment = async (req, res, next) => {
  try {
    if (!req.user || !req.user._id) {
      throw new ForbiddenError("Authentication required");
    }

    const { bugId, text, attachments = [] } = req.body;

    if (!bugId || !mongoose.isValidObjectId(bugId)) {
      throw new BadRequestError("Valid bugId is required");
    }

    if (!text || typeof text !== "string" || !text.trim()) {
      throw new BadRequestError("Comment text is required");
    }

    await requireBugAccess(req.user._id, bugId, "comment");
    if (!Array.isArray(attachments) || attachments.length > 10 ||
        attachments.some(value => !externalLink(typeof value === "string" ? value.trim() : value))) {
      throw new BadRequestError("Use up to ten HTTPS evidence links without credentials.");
    }
    const safeAttachments = attachments.map(value => value.trim());

    const created = await Comment.create({
      bugId,
      author: req.user._id,
      text: text.trim(),
      attachments: safeAttachments,
    });

    const populated = await Comment.findById(created._id)
      .populate("author", "name avatar")
      .lean();

    res.status(201).send(populated);
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /squash/comments/:commentId
 * Only the author can delete
 */
const deleteComment = async (req, res, next) => {
  try {
    if (!req.user || !req.user._id) {
      throw new ForbiddenError("Authentication required");
    }

    const { commentId } = req.params;

    if (!mongoose.isValidObjectId(commentId)) {
      throw new BadRequestError("Invalid commentId");
    }

    const comment = await Comment.findById(commentId);

    if (!comment) {
      throw new NotFoundError("Comment not found");
    }

    await requireBugAccess(req.user._id, comment.bugId, "comment", "Comment not found");
    if (String(comment.author) !== String(req.user._id)) {
      throw new ForbiddenError("You can only delete your own comments");
    }

    const { project } = await evidenceAccess(req, "comment");
    await transaction({ project, user: req.user }, async (session, currentProject, role) => {
      permit(role, "comment");
      const current = await Comment.findOneAndDelete({ _id: commentId, author: req.user._id }).session(session);
      if (!current) throw new NotFoundError("Comment not found");
      await Attachment.deleteMany({ projectId: currentProject._id, itemId: itemKey(commentId) }).session(session);
    });

    res.send({ message: "Comment deleted" });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getComments,
  createComment,
  deleteComment,
};
