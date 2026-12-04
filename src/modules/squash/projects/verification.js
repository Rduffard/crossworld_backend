const { Joi } = require("celebrate");
const { Graph } = require("../work/model");
const { access } = require("../access");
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
  const { project } = await access(req.params.projectId, req.user._id, "administer");
  const { value, error } = dimensions.validate(req.body);
  if (error) throw new BadRequestError(error.message);
  const { revision, ...selection } = value;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const graph = await Graph.findById(project._id, "revision policy").lean();
    const previous = graph?.policy || legacy;
    if (previous.verification === selection.verification && previous.acceptance === selection.acceptance &&
        previous.revision > 0) return res.send(previous);
    if (previous.revision !== revision) throw new ConflictError("Policy changed. Refresh project settings.");
    const policy = { ...selection, revision: revision + 1 };
    const entry = { actorId: String(req.user._id), at: new Date(), previous, policy };
    if (graph) {
      const result = await Graph.updateOne({ _id: project._id, revision: graph.revision },
        { $set: { policy }, $push: { policyHistory: entry }, $inc: { revision: 1 } });
      if (result.modifiedCount) return res.send(policy);
    } else {
      try {
        await Graph.create({ _id: project._id, revision: 1, items: [], policy, policyHistory: [entry] });
        return res.send(policy);
      } catch (failure) {
        if (failure.code !== 11000) throw failure;
      }
    }
  }
  throw new ConflictError("Project work changed. Retry saving the policy.");
}

module.exports = { getPolicy, setPolicy, legacy };
