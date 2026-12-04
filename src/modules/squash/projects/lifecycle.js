const { Joi } = require("celebrate");
const Project = require("./model");
const Invitation = require("./invitation-model");
const Bug = require("../bugs/model");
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
  if (req.body?.confirmName !== project.name) throw new BadRequestError("Enter the exact project name to confirm permanent deletion.");
  await Project.db.transaction(async session => {
    const filter = { _id: project._id, owner: req.user._id, name: req.body.confirmName };
    const current = await Project.findOneAndUpdate(filter, { $inc: { verificationFence: 1 } },
      { session, timestamps: false }).lean();
    if (!current?.archivedAt) throw new ConflictError("Archive this project before requesting permanent deletion.");
    const graph = await Graph.findById(project._id).session(session).lean();
    const prior = current.accessHistory.some(entry => !["archive", "restore"].includes(entry.action));
    if (current.visibility === "public" || current.members.some(member => String(member) !== String(current.owner)) ||
        prior || graph?.items.length || graph?.policyHistory?.length || Object.keys(graph?.workflowTemplates || {}).length ||
        await Invitation.exists({ projectId: project._id }).session(session) ||
        await Bug.exists({ projectId: project._id }).session(session) ||
        await Attachment.exists({ projectId: project._id }).session(session)) {
      throw new ConflictError("Permanent deletion is available for empty private projects without work, members or evidence history. Keep this project archived.");
    }
    await Graph.deleteOne({ _id: project._id }).session(session);
    await Project.deleteOne(filter).session(session);
  });
  res.sendStatus(204);
}

module.exports = { updateArchive, deleteArchivedProject };
