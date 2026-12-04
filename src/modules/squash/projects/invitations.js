const { createHash, randomBytes } = require("node:crypto");
const { Joi } = require("celebrate");
const { access, permit, expose, roleFor, memberRoles } = require("../access");
const transaction = require("../work/transaction");
const Project = require("./model");
const Invitation = require("./invitation-model");
const User = require("../../users/model");
const BadRequestError = require("../../../core/errors/bad-request-error");
const ConflictError = require("../../../core/errors/conflict-error");
const NotFoundError = require("../../../core/errors/not-found-error");

const validityMs = 7 * 24 * 60 * 60 * 1000;
const hash = value => createHash("sha256").update(value).digest("hex");

function parse(schema, input) {
  const { value, error } = schema.required().validate(input);
  if (error) throw new BadRequestError(error.message);
  return value;
}

function view(invitation, now = Date.now()) {
  const { _id, email, role, createdAt, expiresAt, acceptedAt, cancelledAt } = invitation;
  return { id: String(_id), email, role, createdAt, expiresAt,
    state: cancelledAt ? "cancelled" : acceptedAt ? "accepted" : expiresAt <= now ? "expired" : "pending" };
}

async function list(req, res) {
  const { project } = await access(req.params.projectId, req.user._id, "administer");
  const invitations = await Invitation.find({ projectId: project._id }).sort({ createdAt: -1 }).limit(100).lean();
  res.send(invitations.map(invitation => view(invitation)));
}

async function issue(req, res) {
  const { project } = await access(req.params.projectId, req.user._id, "editProject");
  const input = parse(Joi.object({
    email: Joi.string().email({ tlds: false }).trim().lowercase().max(254).required(),
    role: Joi.string().valid(...memberRoles).required(),
  }), req.body);
  const token = randomBytes(32).toString("hex");
  const invitation = await transaction({ project, user: req.user }, async (session, current, role) => {
    permit(role, "editProject");
    const account = await User.findOne({ email: input.email }, "_id").session(session).lean();
    if (account && roleFor(current, account._id)) throw new ConflictError("This account already has project access.");
    const now = new Date();
    const pending = { projectId: current._id, acceptedAt: null, cancelledAt: null, expiresAt: { $gt: now } };
    if (await Invitation.exists({ ...pending, email: input.email }).session(session)) {
      throw new ConflictError("A pending invitation already exists for this email.");
    }
    if (await Invitation.countDocuments(pending).session(session) >= 100) {
      throw new ConflictError("The project has reached its limit of active invitations.");
    }
    const [record] = await Invitation.create([{
      ...input, projectId: current._id, createdBy: req.user._id, tokenHash: hash(token),
      expiresAt: new Date(now.getTime() + validityMs),
    }], { session });
    return view(record);
  });
  res.status(201).send({ invitation, token });
}

async function cancel(req, res) {
  const { project } = await access(req.params.projectId, req.user._id, "editProject");
  const id = parse(Joi.string().hex().length(24), req.params.invitationId);
  const result = await transaction({ project, user: req.user }, async (session, current, role) => {
    permit(role, "editProject");
    const filter = { _id: id, projectId: current._id };
    const entry = await Invitation.findOne(filter).session(session);
    if (!entry) throw new NotFoundError("Invitation unavailable");
    if (entry.acceptedAt) throw new ConflictError("Use project membership settings to revoke accepted access.");
    if (!entry.cancelledAt) {
      entry.cancelledAt = new Date();
      await entry.save({ session });
    }
    return view(entry);
  });
  res.send(result);
}

async function accept(req, res) {
  const { token } = parse(Joi.object({ token: Joi.string().hex().length(64).lowercase().required() }), req.body);
  const actor = req.user._id;
  const person = await User.findById(actor, "email").lean();
  const invitation = await Invitation.findOne({ tokenHash: hash(token) }).lean();
  const unavailable = () => new NotFoundError("Invitation unavailable. Check the account, expiration or cancellation with the project owner.");
  if (!person || !invitation || person.email.toLowerCase() !== invitation.email) throw unavailable();
  const result = await Project.db.transaction(async session => {
    const project = await Project.findOneAndUpdate({ _id: invitation.projectId, archivedAt: null },
      { $inc: { verificationFence: 1 } }, { session, timestamps: false }).lean();
    if (!project) throw unavailable();
    const current = await Invitation.findById(invitation._id).session(session);
    if (!current || current.cancelledAt) throw unavailable();
    const existingRole = roleFor(project, actor);
    if (current.acceptedAt) {
      if (!existingRole || String(current.acceptedBy) !== String(actor)) throw unavailable();
      return expose(project, actor);
    }
    const now = new Date();
    if (current.expiresAt <= now) throw unavailable();
    let updated = project;
    if (!existingRole) {
      updated = await Project.findOneAndUpdate({ _id: project._id }, {
        $addToSet: { members: actor },
        $set: { ["memberRoles." + actor]: current.role },
        $inc: { accessRevision: 1 },
        $push: { accessHistory: { actor, member: actor, action: "invitation_accepted", from: null, to: current.role, at: now } },
      }, { session, new: true }).lean();
    }
    current.acceptedAt = now;
    current.acceptedBy = actor;
    await current.save({ session });
    return expose(updated, actor);
  });
  res.send(result);
}

module.exports = { list, issue, cancel, accept };
