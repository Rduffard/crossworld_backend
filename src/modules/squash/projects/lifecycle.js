const { Joi } = require("celebrate");
const Project = require("./model");
const Invitation = require("./invitation-model");
const { Graph, Attachment } = require("../work/model");
const { access, expose } = require("../access");
const BadRequestError = require("../../../core/errors/bad-request-error");
const ConflictError = require("../../../core/errors/conflict-error");

async function updateArchive(req, res) {
  const { project } = await access(req.params.projectId, req.user._id, "administer");
  const { value, error } = Joi.object({ archived: Joi.boolean().required() }).required().validate(req.body);
  if (error) throw new BadRequestError(error.message);
  const result = await Project.db.transaction(async session => {
    const filter = { _id: project._id, owner: req.user._id };
    const current = await Project.findOne(filter).session(session).lean();
    if (!current) throw new ConflictError("The project changed. Refresh project settings.");
    if (Boolean(current.archivedAt) === value.archived) return current;
    const at = new Date();
    const updated = await Project.findOneAndUpdate(filter, {
      $set: { archivedAt: value.archived ? at : null },
      $inc: { accessRevision: 1 },
      $push: { accessHistory: { actor: req.user._id, at, action: value.archived ? "archive" : "restore" } },
    }, { session, new: true }).lean();
    await Graph.updateOne({ _id: project._id }, { $inc: { revision: 1 } }, { session });
    return updated;
  });
  res.send(expose(result, req.user._id));
}

async function deleteArchivedProject(req, res) {
  const { project } = await access(req.params.projectId, req.user._id, "administer");
  if (req.body?.confirmPermanentDeletion !== true || req.body.confirmName !== project.name) {
    throw new BadRequestError("Confirm permanent deletion and enter the exact project name.");
  }
  await Project.db.transaction(async session => {
    const filter = { _id: project._id, owner: req.user._id, name: req.body.confirmName, archivedAt: { $type: "date" } };
    const deleted = await Project.deleteOne(filter).session(session);
    if (!deleted.deletedCount) throw new ConflictError("The project must be archived and the confirmation must match its current name.");
    await Graph.deleteOne({ _id: project._id }).session(session);
    await Invitation.deleteMany({ projectId: project._id }).session(session);
    await Attachment.deleteMany({ projectId: project._id }).session(session);
  });
  res.sendStatus(204);
}

module.exports = { updateArchive, deleteArchivedProject };
