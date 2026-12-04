const CommunitySpace = require("../models/CommunitySpace");
const CommunityThread = require("../models/CommunityThread");
const CommunityComment = require("../models/CommunityComment");
const CommunityCategory = require("../models/CommunityCategory");
const CommunityMembership = require("../models/CommunityMembership");
const { Audit, Reaction, Report } = require("../models/ForumState");
const { canViewSpace, canCreateThread, canModerateSpace, canManageSpaceSettings, canManageMembers, isSpaceOwner } = require("../middleware/access");
const { annotateThreads, audit, idOf, reactionSummary, reportContent, updateThreadState, upsertOnce } = require("../services/forumState");
const { blockedUserIds, publicIdentity, publicIdentityFields } = require("../services/profiles");
const { notify } = require("../services/notifications");
const User = require("../../users/model");
const { emitCommunityEvent } = require("../sockets/communitySocket");
const ForbiddenError = require("../../../core/errors/forbidden-error");
const NotFoundError = require("../../../core/errors/not-found-error");
const ConflictError = require("../../../core/errors/conflict-error");

async function visibleSpace(user, spaceId) {
  const space = await CommunitySpace.findById(spaceId).select("owner visibility joinMode").lean();
  if (!await canViewSpace(user, space)) throw new NotFoundError("Community space not found");
  return space;
}

async function forumTarget(req, kind) {
  const { resourceId } = req.params;
  const comment = kind === "comment" ? await CommunityComment.findById(resourceId).lean() : null;
  if (kind === "comment" && !comment) throw new NotFoundError("Community reply not found");
  const thread = await CommunityThread.findById(comment?.threadId || resourceId).lean();
  if (!thread) throw new NotFoundError("Community thread not found");
  const space = await visibleSpace(req.user, thread.spaceId);
  const target = comment || thread;
  const blocked = await blockedUserIds(req.user, space._id);
  if ([target.author, thread.author].some((author) => blocked.includes(idOf(author)))) {
    throw new NotFoundError("Community post not found");
  }
  return { space, target, thread, kind };
}

async function authorDetails(row) {
  const result = { ...row };
  delete result.clientId;
  const identity = await User.findById(row.author).select(publicIdentityFields).lean();
  return { ...result, author: publicIdentity(identity) };
}

async function categoryList(req, res) {
  const space = await visibleSpace(req.user, req.params.spaceId);
  const categories = await CommunityCategory.find({ spaceId: space._id }).sort({ position: 1, name: 1, _id: 1 }).limit(100).lean();
  res.send({ categories });
}

async function categorySave(req, res) {
  const space = await visibleSpace(req.user, req.params.spaceId);
  if (!await canManageSpaceSettings(req.user, space)) throw new ForbiddenError("Category management requires a community administrator");
  const { categoryId } = req.params;
  let category;
  if (categoryId) {
    category = await CommunityCategory.findOneAndUpdate({ spaceId: space._id, _id: categoryId }, req.body, {
      new: true, runValidators: true,
    });
    if (!category) throw new NotFoundError("Community category not found");
  } else {
    if (await CommunityCategory.countDocuments({ spaceId: space._id }) >= 100) throw new ConflictError("Category limit reached");
    const slug = req.body.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "category";
    category = await CommunityCategory.create({ ...req.body, spaceId: space._id, slug }).catch((error) => {
      if (error.code === 11000) throw new ConflictError("A category with this name already exists");
      throw error;
    });
  }
  await audit({
    actor: req.user, spaceId: space._id, targetId: category._id,
    action: categoryId ? "category.update" : "category.create",
  });
  res.status(categoryId ? 200 : 201).send(category);
}

async function getThread(req, res) {
  const { thread, space } = await forumTarget(req, "thread");
  const [result] = await annotateThreads([await authorDetails(thread)], space._id, req.user);
  res.send(result);
}

function editPost(kind) {
  return async (req, res) => {
    const { space, target, thread } = await forumTarget(req, kind);
    const moderator = await canModerateSpace(req.user, space);
    if (idOf(target.author) !== idOf(req.user) || !await canCreateThread(req.user, space) || (thread.locked && !moderator)) {
      throw new ForbiddenError("You cannot edit this post");
    }
    const category = thread.categoryId && await CommunityCategory.findOne({
      spaceId: space._id, _id: thread.categoryId,
    }).select("archived").lean();
    if (category?.archived && !moderator) throw new ForbiddenError("Category is archived");
    const Model = kind === "thread" ? CommunityThread : CommunityComment;
    const filter = { _id: target._id, author: req.user._id };
    if (req.body.updatedAt) filter.updatedAt = req.body.updatedAt;
    const patch = { ...req.body };
    delete patch.updatedAt;
    const updated = await Model.findOneAndUpdate(filter, { ...patch, editedAt: new Date() }, {
      new: true, runValidators: true,
    }).lean();
    if (!updated) throw new ConflictError("This post changed. Refresh before editing.");
    emitCommunityEvent({
      eventName: kind === "thread" ? "community:threadUpdated" : "community:commentUpdated",
      payload: { spaceId: idOf(space), threadId: idOf(thread), targetId: idOf(target) },
      spaceId: idOf(space), threadId: idOf(thread),
    });
    res.send(await authorDetails(updated));
  };
}

function reaction(kind) {
  return async (req, res) => {
    const { space, target, thread } = await forumTarget(req, kind);
    if (!await canCreateThread(req.user, space)) throw new ForbiddenError("You cannot react in this community");
    const key = {
      spaceId: space._id, targetId: target._id, targetKind: kind, userId: req.user._id, kind: req.params.kind,
    };
    if (req.method === "DELETE") await Reaction.deleteOne(key);
    else await upsertOnce(Reaction, key, { $setOnInsert: key });
    const summary = await reactionSummary(space._id, kind, [target._id], req.user);
    emitCommunityEvent({
      eventName: "community:reactionsUpdated",
      payload: { targetId: idOf(target), threadId: idOf(thread), kind },
      spaceId: idOf(space), threadId: idOf(thread),
    });
    res.send({ reactions: summary.get(idOf(target)) || {} });
  };
}

function readOrSubscribe(mode) {
  return async (req, res) => {
    const { space, thread } = await forumTarget(req, "thread");
    const update = mode === "read"
      ? { $max: { readAt: thread.lastActivityAt } }
      : { $set: { subscribed: req.method === "PUT" } };
    const state = await updateThreadState(space._id, thread._id, req.user, update);
    res.send({ readAt: state.readAt, subscribed: Boolean(state.subscribed) });
  };
}

function report(kind) {
  return async (req, res) => {
    const { space, target, thread } = await forumTarget(req, kind);
    res.status(201).send(await reportContent({
      actor: req.user, spaceId: space._id, kind, targetId: target._id, threadId: thread._id, reason: req.body.reason,
    }));
  };
}

function reviewList(log) {
  return async (req, res) => {
    const space = await visibleSpace(req.user, req.params.spaceId);
    if (!await canModerateSpace(req.user, space)) throw new ForbiddenError("Community moderation required");
    const Model = log ? Audit : Report;
    const page = req.query.page || 1;
    const limit = req.query.limit || 30;
    const filter = { spaceId: space._id, ...(!log && req.query.status && { status: req.query.status }) };
    const [totalItems, rows] = await Promise.all([
      Model.countDocuments(filter),
      Model.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);
    res.send({
      [log ? "entries" : "reports"]: rows,
      pagination: { page, limit, totalItems, totalPages: Math.max(1, Math.ceil(totalItems / limit)) },
    });
  };
}

async function adjudicate(req, res) {
  const space = await visibleSpace(req.user, req.params.spaceId);
  if (!await canModerateSpace(req.user, space)) throw new ForbiddenError("Community moderation required");
  const filter = { spaceId: space._id, _id: req.params.reportId };
  const result = await Report.findOneAndUpdate({ ...filter, status: "open" }, {
    ...req.body, handledBy: req.user._id,
  }, { new: true, runValidators: true });
  if (!result) throw new NotFoundError("Open report not found");
  await audit({
    actor: req.user, spaceId: space._id, action: "report." + req.body.status, targetId: result.targetId,
  });
  await notify({
    type: "moderation", recipients: [result.actorId], actorId: req.user._id, spaceId: space._id,
    targetId: result._id, payload: { status: result.status },
  });
  res.send(result);
}

async function restrictMember(req, res) {
  const space = await visibleSpace(req.user, req.params.spaceId);
  if (!await canModerateSpace(req.user, space)) throw new ForbiddenError("Community moderation required");
  const filter = { spaceId: space._id, userId: req.params.userId };
  const member = await CommunityMembership.findOne(filter).lean();
  if (!member || member.status !== "active") throw new NotFoundError("Active community member not found");
  if (isSpaceOwner(req.params.userId, space) ||
      (member.role === "admin" && !isSpaceOwner(req.user, space)) ||
      (member.role === "moderator" && !await canManageMembers(req.user, space))) {
    throw new ForbiddenError("You cannot restrict this community role");
  }
  const { action, durationMinutes } = req.body;
  const until = new Date(Date.now() + (durationMinutes || 60) * 60_000);
  const dates = action === "clear" ? { mutedUntil: null, suspendedUntil: null }
    : { [action === "mute" ? "mutedUntil" : "suspendedUntil"]: until };
  const result = await CommunityMembership.findOneAndUpdate({ ...filter, role: member.role, status: "active" }, dates, { new: true });
  if (!result) throw new ConflictError("Community membership changed. Refresh to retry.");
  await audit({
    actor: req.user, spaceId: space._id, targetId: req.params.userId,
    action: "member." + action, details: action === "clear" ? undefined : { until: until.toISOString() },
  });
  emitCommunityEvent({
    eventName: "community:membershipChanged", payload: { spaceId: idOf(space) }, spaceId: idOf(space),
  });
  res.send(result);
}

async function addMember(req, res) {
  const space = await visibleSpace(req.user, req.params.spaceId);
  if (!await canManageMembers(req.user, space)) throw new ForbiddenError("Community administrator required");
  const user = await User.findById(req.params.userId).select(publicIdentityFields).lean();
  if (!user) throw new NotFoundError("Crossworld account not found");
  if (isSpaceOwner(user, space)) throw new ConflictError("The community owner is already a member");
  const key = { spaceId: space._id, userId: user._id };
  const existing = await CommunityMembership.findOne(key).lean();
  if (existing?.status !== "active") {
    if (existing?.status === "banned" && !isSpaceOwner(req.user, space)) {
      throw new ForbiddenError("Only the owner can reverse a community ban");
    }
    const accepted = existing
      ? await CommunityMembership.findOneAndUpdate({ ...key, status: existing.status, role: existing.role }, {
        $set: { status: "active", role: "member", mutedUntil: null, suspendedUntil: null },
      }, { new: true })
      : await upsertOnce(CommunityMembership, key, { $setOnInsert: { status: "active", role: "member" } });
    if (accepted?.status !== "active") throw new ConflictError("Community membership changed. Refresh to retry.");
    await audit({ actor: req.user, spaceId: space._id, targetId: user._id, action: "member.add" });
  }
  res.send({ user: publicIdentity(user), status: "active", role: existing?.status === "active" ? existing.role : "member" });
}

async function requestBySlug(req, res) {
  const space = await CommunitySpace.findOne({ slug: req.params.slug, joinMode: "request" }).select("_id");
  if (space) await upsertOnce(CommunityMembership, { spaceId: space._id, userId: req.user._id }, {
    $setOnInsert: { status: "pending", role: "member" },
  });
  res.status(202).send({ message: "If this community accepts requests, your request is on file." });
}

module.exports = {
  categoryList, categorySave, getThread, editPost, reaction, readOrSubscribe, report, reviewList, adjudicate,
  restrictMember, addMember, requestBySlug,
};
