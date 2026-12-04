const { Joi } = require("celebrate");
const { Graph } = require("../work/model");
const { access, permit } = require("../access");
const acceptanceTransaction = require("../work/transaction");
const BadRequestError = require("../../../core/errors/bad-request-error");
const ConflictError = require("../../../core/errors/conflict-error");

const legacy = { verification: "independent", acceptance: "owner", revision: 0 };
const dimensions = Joi.object({
  verification: Joi.string().valid("self_permitted", "independent").required(),
  acceptance: Joi.string().valid("automatic", "owner").required(),
  revision: Joi.number().integer().min(0).required(),
}).required();

async function getPolicy(req, res) {
  const { project } = await access(req.params.projectId, req.user._id);
  const graph = await Graph.findById(project._id, "policy policyHistory").lean();
  res.set("Cache-Control", "no-store").send({
    policy: graph?.policy || legacy,
    history: String(project.owner) === String(req.user._id) ? graph?.policyHistory || [] : undefined,
  });
}

async function setPolicy(req, res) {
  const { project } = await access(req.params.projectId, req.user._id, "editProject");
  const { value, error } = dimensions.validate(req.body);
  if (error) throw new BadRequestError(error.message);
  const { revision, ...selection } = value;
  const saved = await acceptanceTransaction({ project, user: req.user }, async (session, fresh, role) => {
    permit(role, "editProject");
    const graph = await Graph.findById(fresh._id, "policy").session(session).lean();
    const previous = graph?.policy || legacy;
    if (previous.verification === selection.verification && previous.acceptance === selection.acceptance &&
        previous.revision > 0) return previous;
    if (previous.revision !== revision) throw new ConflictError("Policy changed. Refresh project settings.");
    const policy = { ...selection, revision: revision + 1 };
    const entry = { actorId: String(req.user._id), at: new Date(), previous, policy };
    if (graph) {
      await Graph.updateOne({ _id: fresh._id },
        { $set: { policy }, $push: { policyHistory: entry }, $inc: { revision: 1 } }, { session });
    } else {
      await Graph.create([{ _id: fresh._id, revision: 1, items: [], policy, policyHistory: [entry] }], { session });
    }
    return policy;
  });
  res.send(saved);
}

module.exports = { getPolicy, setPolicy, legacy };
