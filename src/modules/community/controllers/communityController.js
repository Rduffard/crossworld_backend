const CommunitySpace = require("../models/CommunitySpace");
const CommunityThread = require("../models/CommunityThread");
const CommunityComment = require("../models/CommunityComment");
const CommunityNotification = require("../models/CommunityNotification");
const CommunityMembership = require("../models/CommunityMembership");
const CommunityCategory = require("../models/CommunityCategory");
const { ThreadState, Reaction, Report } = require("../models/ForumState");
const {
  annotateThreads, audit, escapeSearch, memberRecipients, mentionsOf, reactionSummary, updateThreadState, upsertOnce,
} = require("../services/forumState");
const { notify } = require("../services/notifications");
const { blockedUserIds, publicIdentity, publicIdentityFields } = require("../services/profiles");
const { removeSpaceCommunications } = require("../services/communications");
const { creativeCommunitySlug } = require("../services/bootstrapCreativeCommunity");
const { emitCommunityEvent } = require("../sockets/communitySocket");
const {
  canCreateThread,
  canManageMembers,
  canManageSpaceSettings,
  canModerateSpace,
  canViewSpace,
  activeRestriction,
  getMembership,
  isSpaceOwner,
} = require("../middleware/access");
const BadRequestError = require("../../../core/errors/bad-request-error");
const ConflictError = require("../../../core/errors/conflict-error");
const ForbiddenError = require("../../../core/errors/forbidden-error");
const NotFoundError = require("../../../core/errors/not-found-error");
const UnauthorizedError = require("../../../core/errors/unauthorized-error");

const defaultThreadPageSize = 20;
const defaultCommentPageSize = 30;
const authorProjection = publicIdentityFields;
const membershipUserProjection = publicIdentityFields;
const toObjectIdString = (value) => String(value?._id || value || "");
const publicPost = (row) => {
  if (!row) throw new NotFoundError("Community post not found");
  const post = typeof row.toObject === "function" ? row.toObject() : { ...row };
  delete post.clientId;
  return { ...post, author: publicIdentity(post.author) };
};
const blockedFilter = async (user, spaceId) => {
  const blocked = await blockedUserIds(user, spaceId);
  return blocked.length ? { author: { $nin: blocked } } : {};
};
const registerParticipant = (space, user) => space.visibility === "public" && space.joinMode === "open"
  ? upsertOnce(CommunityMembership, { spaceId: space._id, userId: user._id }, {
    $setOnInsert: { role: "member", status: "active" },
  })
  : null;

async function createOnce(Model, fields, key) {
  try {
    return { row: await Model.create(fields), created: true };
  } catch (error) {
    if (error.code !== 11000 || !key) throw error;
    const row = await Model.findOne(key);
    if (!row) throw error;
    return { row, created: false };
  }
}

const slugify = (value) =>
  String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

const getSafePage = (value) => {
  const page = Number(value) || 1;
  return page > 0 ? page : 1;
};

const getSafeLimit = (value, fallback, max) => {
  const parsed = Number(value) || fallback;
  return Math.min(parsed > 0 ? parsed : fallback, max);
};

const ensureValidSlug = (slug) => {
  if (!slug) {
    throw new BadRequestError("A valid slug is required");
  }
};

const requireAuthenticatedUser = (user) => {
  if (!user) {
    throw new UnauthorizedError("Authorization required");
  }
};

const ensureSpaceExists = async (spaceId) => {
  const space = await CommunitySpace.findById(spaceId).populate("owner", authorProjection);
  if (!space) throw new NotFoundError("Community space not found");
  return space;
};

const ensureThreadExists = async (threadId) => {
  const thread = await CommunityThread.findById(threadId)
    .populate("author", authorProjection)
    .populate({ path: "spaceId", select: "name slug description icon visibility joinMode owner lastActiveAt" });
  if (!thread) throw new NotFoundError("Community thread not found");
  return thread;
};

const ensureCommentExists = async (commentId) => {
  const comment = await CommunityComment.findById(commentId).populate("author", authorProjection);
  if (!comment) throw new NotFoundError("Community comment not found");
  return comment;
};

const ensureOwnerMembership = async (space) =>
  CommunityMembership.findOneAndUpdate(
    { spaceId: space._id, userId: space.owner._id || space.owner },
    { $set: { role: "owner", status: "active" } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

const attachMembershipData = async (spaces, viewerId = null) => {
  if (!spaces.length) return [];

  const memberships = await CommunityMembership.find({
    spaceId: { $in: spaces.map((space) => space._id) },
  })
    .select("spaceId userId role status mutedUntil suspendedUntil createdAt updatedAt")
    .populate("userId", membershipUserProjection)
    .lean();

  const bySpaceId = memberships.reduce((accumulator, membership) => {
    const key = String(membership.spaceId);
    if (!accumulator[key]) accumulator[key] = [];
    accumulator[key].push(membership);
    return accumulator;
  }, {});

  return spaces.map((space) => {
    const { unreadCounters, ...raw } = typeof space.toObject === "function" ? space.toObject() : { ...space };
    const spaceMemberships = bySpaceId[String(space._id)] || [];
    const activeMembers = spaceMemberships.filter((membership) => membership.status === "active");
    const pendingMembers = spaceMemberships.filter((membership) => membership.status === "pending");
    const viewerMembership = viewerId
      ? spaceMemberships.find(
          (membership) => toObjectIdString(membership.userId) === String(viewerId)
        ) || null
      : null;

    const managesMembers = isSpaceOwner(viewerId, space) ||
      (viewerMembership?.status === "active" && viewerMembership.role === "admin");
    return {
      ...raw,
      owner: publicIdentity(raw.owner),
      members: activeMembers.slice(0, 50).map((membership) => publicIdentity(membership.userId)),
      memberRequests: managesMembers ? pendingMembers.slice(0, 50).map((membership) => publicIdentity(membership.userId)) : [],
      memberCount: activeMembers.length,
      pendingCount: managesMembers ? pendingMembers.length : 0,
      unreadCount: unreadCounters?.find(({ user }) => toObjectIdString(user) === String(viewerId))?.unreadCount || 0,
      viewerMembership: viewerMembership
        ? { role: viewerMembership.role, status: viewerMembership.status }
        : null,
    };
  });
};

const getSerializedSpaceBySlugOrThrow = async (slug, viewerId = null) => {
  const space = await CommunitySpace.findOne({ slug }).populate("owner", authorProjection);
  if (!space) throw new NotFoundError("Community space not found");
  await requireSpaceViewAuthorization(viewerId, space);
  const [serialized] = await attachMembershipData([space], viewerId);
  return serialized;
};

const getSerializedSpaceByIdOrThrow = async (spaceId, viewerId = null) => {
  const space = await ensureSpaceExists(spaceId);
  await requireSpaceViewAuthorization(viewerId, space);
  const [serialized] = await attachMembershipData([space], viewerId);
  return serialized;
};

const ensureUnreadCounter = (space, userId) => {
  const existing = space.unreadCounters.find((entry) => toObjectIdString(entry.user) === String(userId));
  if (!existing) {
    space.unreadCounters.push({ user: userId, unreadCount: 0, lastReadAt: null });
  }
};

const pruneUnreadCounter = (space, userId) => {
  space.unreadCounters = space.unreadCounters.filter(
    (entry) => toObjectIdString(entry.user) !== String(userId)
  );
};

const requireSpaceViewAuthorization = async (user, space) => {
  if (!(await canViewSpace(user, space))) {
    throw new NotFoundError("Community space not found");
  }
};

const requireSpacePostAuthorization = async (user, space) => {
  requireAuthenticatedUser(user);
  if (!(await canCreateThread(user, space))) {
    throw new ForbiddenError("You do not have permission to post in this space");
  }
};

const requireModerationAuthorization = async (user, space) => {
  requireAuthenticatedUser(user);
  if (!(await canModerateSpace(user, space))) {
    throw new ForbiddenError("You do not have permission to moderate this space");
  }
};

const requireManageMembersAuthorization = async (user, space) => {
  requireAuthenticatedUser(user);
  if (!(await canManageMembers(user, space))) {
    throw new ForbiddenError("You do not have permission to manage members in this space");
  }
};

const requireManageSpaceSettingsAuthorization = async (user, space) => {
  requireAuthenticatedUser(user);
  if (!(await canManageSpaceSettings(user, space))) {
    throw new ForbiddenError("You do not have permission to manage this space");
  }
};

const requireOwnerAuthorization = (user, space) => {
  requireAuthenticatedUser(user);
  if (!isSpaceOwner(user, space)) {
    throw new ForbiddenError("Only the space owner can perform this action");
  }
};

const getTargetMembershipOrThrow = async (spaceId, userId) => {
  const membership = await CommunityMembership.findOne({ spaceId, userId }).populate(
    "userId",
    membershipUserProjection
  );
  if (!membership) throw new NotFoundError("Membership not found");
  return membership;
};

const ensureTargetManageable = (actor, space, membership) => {
  if (
    membership.role === "owner" ||
    String(membership.userId._id || membership.userId) === String(space.owner._id || space.owner)
  ) {
    throw new BadRequestError("The space owner cannot be modified");
  }

  if (membership.role === "admin" && !isSpaceOwner(actor, space)) {
    throw new ForbiddenError("Only the space owner can manage admins");
  }
};
const membershipVersion = ({ _id, role, status, mutedUntil, suspendedUntil }) => ({
  _id, role, status, mutedUntil: mutedUntil ?? null, suspendedUntil: suspendedUntil ?? null,
});
const changedMembership = () => new ConflictError("Community membership changed. Refresh to retry.");

const listSpaces = async (req, res, next) => {
  try {
    const search = req.query.search ? req.query.search.trim() : "";
    const query = search ? { name: { $regex: escapeSearch(search), $options: "i" } } : {};
    const authUserId = req.user?._id;

    if (authUserId) {
      const [activeMembershipSpaceIds, excluded] = await Promise.all([
        CommunityMembership.find({ userId: authUserId, status: "active" }).distinct("spaceId"),
        CommunityMembership.find({
          userId: authUserId,
          $or: [{ status: "banned" }, { suspendedUntil: { $gt: new Date() } }],
        }).distinct("spaceId"),
      ]);

      query.$or = [
        { visibility: "public" },
        { owner: authUserId },
        { _id: { $in: activeMembershipSpaceIds } },
      ];
      query._id = { $nin: excluded };
    } else {
      query.visibility = "public";
    }

    const spaces = await CommunitySpace.find(query)
      .sort({ lastActiveAt: -1, createdAt: -1, name: 1 })
      .limit(100)
      .populate("owner", authorProjection);

    res.send(await attachMembershipData(spaces, authUserId));
  } catch (err) {
    next(err);
  }
};

const getSpace = async (req, res, next) => {
  try {
    const space = await getSerializedSpaceBySlugOrThrow(req.params.slug, req.user?._id);
    await requireSpaceViewAuthorization(req.user, space);
    res.send(space);
  } catch (err) {
    next(err);
  }
};

const createSpace = async (req, res, next) => {
  try {
    const name = req.body.name.trim();
    const slug = slugify(req.body.slug || name);
    ensureValidSlug(slug);
    if (slug === creativeCommunitySlug) throw new ConflictError("That community address is reserved");

    const createdSpace = await CommunitySpace.create({
      name,
      slug,
      description: req.body.description?.trim() || "",
      icon: req.body.icon?.trim() || "",
      visibility: req.body.visibility || "public",
      joinMode: req.body.joinMode || "request",
      owner: req.user._id,
      unreadCounters: [{ user: req.user._id, unreadCount: 0, lastReadAt: new Date() }],
      lastActiveAt: new Date(),
    });

    await ensureOwnerMembership(createdSpace);

    const populatedSpace = await getSerializedSpaceByIdOrThrow(createdSpace._id, req.user._id);
    emitCommunityEvent({
      eventName: "community:spaceCreated",
      payload: { spaceId: String(createdSpace._id) },
      spaceId: String(createdSpace._id),
    });

    res.status(201).send(populatedSpace);
  } catch (err) {
    next(err.code === 11000 ? new ConflictError("A community space with that slug already exists") : err);
  }
};

const updateSpace = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await ensureOwnerMembership(space);
    await requireManageSpaceSettingsAuthorization(req.user, space);

    if (req.body.name !== undefined) {
      space.name = req.body.name.trim();
    }

    if (req.body.slug !== undefined) {
      const nextSlug = slugify(req.body.slug);
      ensureValidSlug(nextSlug);
      if (nextSlug !== space.slug && [nextSlug, space.slug].includes(creativeCommunitySlug)) {
        throw new ConflictError("That community address is reserved");
      }
      space.slug = nextSlug;
    }

    if (req.body.description !== undefined) {
      space.description = req.body.description.trim();
    }
    if (req.body.icon !== undefined) {
      space.icon = req.body.icon.trim();
    }
    if (req.body.visibility !== undefined) {
      space.visibility = req.body.visibility;
    }
    if (req.body.joinMode !== undefined) {
      space.joinMode = req.body.joinMode;
    }

    await space.save();
    const serializedSpace = await getSerializedSpaceByIdOrThrow(space._id, req.user?._id);
    await audit({ actor: req.user, action: "space.update", spaceId: space._id, targetId: space._id });

    emitCommunityEvent({
      eventName: "community:spaceUpdated",
      payload: { spaceId: String(space._id) },
      spaceId: String(space._id),
    });

    res.send(serializedSpace);
  } catch (err) {
    next(err.code === 11000 ? new ConflictError("A community space with that slug already exists") : err);
  }
};

const deleteSpace = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await ensureOwnerMembership(space);
    requireOwnerAuthorization(req.user, space);
    if (space.slug === creativeCommunitySlug &&
        await CommunitySpace.exists({ _id: space._id, creativeSeedVersion: { $exists: true } })) {
      throw new ConflictError("The primary Creative community cannot be removed");
    }

    const threads = await CommunityThread.find({ spaceId: space._id }).select("_id").lean();
    const threadIds = threads.map((thread) => thread._id);

    await CommunityComment.deleteMany({ threadId: { $in: threadIds } });
    await CommunityNotification.deleteMany({
      $or: [{ spaceId: space._id }, { threadId: { $in: threadIds } }],
    });
    await CommunityMembership.deleteMany({ spaceId: space._id });
    await Promise.all([
      CommunityCategory.deleteMany({ spaceId: space._id }), ThreadState.deleteMany({ spaceId: space._id }),
      Reaction.deleteMany({ spaceId: space._id }), Report.deleteMany({ spaceId: space._id }),
      removeSpaceCommunications(space._id),
    ]);
    await CommunityThread.deleteMany({ spaceId: space._id });
    await CommunitySpace.deleteOne({ _id: space._id });

    emitCommunityEvent({
      eventName: "community:spaceDeleted",
      payload: { _id: String(space._id), slug: space.slug },
      spaceId: String(space._id),
    });

    res.send({ message: "Community space deleted" });
  } catch (err) {
    next(err);
  }
};

const listThreads = async (req, res, next) => {
  try {
    const page = getSafePage(req.query.page);
    const limit = getSafeLimit(req.query.limit, defaultThreadPageSize, 50);
    const sort = req.query.sort || "newest";
    const skip = (page - 1) * limit;
    const search = req.query.search ? req.query.search.trim() : "";
    const space = await getSerializedSpaceByIdOrThrow(req.params.spaceId, req.user?._id);

    await requireSpaceViewAuthorization(req.user, space);

    const threadQuery = { spaceId: req.params.spaceId, ...await blockedFilter(req.user, space._id) };
    if (search) {
      const literal = { $regex: escapeSearch(search), $options: "i" };
      threadQuery.$or = [{ title: literal }, { body: literal }];
    }
    if (req.query.categoryId) threadQuery.categoryId = req.query.categoryId;

    const totalItems = await CommunityThread.countDocuments(threadQuery);
    const totalPages = totalItems ? Math.ceil(totalItems / limit) : 1;
    const sortQuery = {
      most_active: { pinned: -1, replyCount: -1, lastActivityAt: -1, _id: -1 },
      recent: { pinned: -1, lastActivityAt: -1, _id: -1 },
      oldest: { pinned: -1, createdAt: 1, _id: 1 },
      newest: { pinned: -1, createdAt: -1, _id: -1 },
    }[sort];

    const threads = await CommunityThread.find(threadQuery)
      .sort(sortQuery)
      .skip(skip)
      .limit(limit)
      .populate("author", authorProjection)
      .lean();

    res.send({
      space,
      threads: await annotateThreads(threads.map(publicPost), space._id, req.user),
      pagination: {
        page,
        limit,
        totalItems,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
      filters: { sort, search },
    });
  } catch (err) {
    next(err);
  }
};

const createThread = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await requireSpacePostAuthorization(req.user, space);

    const wantsModerationFlags =
      req.body.pinned !== undefined || req.body.locked !== undefined;

    const category = req.body.categoryId && await CommunityCategory.findOne({
      spaceId: space._id, _id: req.body.categoryId, archived: false,
    });
    if (req.body.categoryId && !category) throw new NotFoundError("Open category not found");
    if ((wantsModerationFlags || category?.announcements) && !(await canModerateSpace(req.user, space))) {
      throw new ForbiddenError("Only moderators, admins, or owners can pin or lock threads");
    }

    const clientKey = req.body.clientId && { spaceId: space._id, author: req.user._id, clientId: req.body.clientId };
    const { row: createdThread, created } = await createOnce(CommunityThread, {
      title: req.body.title.trim(),
      body: req.body.body?.trim() || "",
      spaceId: space._id,
      author: req.user._id,
      categoryId: category?._id || null,
      ...(clientKey || {}),
      pinned: Boolean(req.body.pinned),
      locked: Boolean(req.body.locked),
      lastActivityAt: new Date(),
    }, clientKey);

    const populatedThread = await CommunityThread.findById(createdThread._id)
      .populate("author", authorProjection)
      .lean();
    const response = publicPost(populatedThread);

    if (created) {
      await registerParticipant(space, req.user);
      await CommunitySpace.updateOne({ _id: space._id }, { $max: { lastActiveAt: new Date() } });
      const mentions = await memberRecipients(space, mentionsOf(createdThread.body));
      const recipients = category?.announcements ? await memberRecipients(space) : [];
      const notification = { actorId: req.user._id, spaceId: space._id, threadId: createdThread._id, targetId: createdThread._id };
      await notify({ ...notification, recipients: mentions, type: "mention" });
      await notify({ ...notification, recipients: recipients.filter((id) => !mentions.includes(id)), type: "announcement" });
      emitCommunityEvent({ eventName: "community:threadCreated", payload: response, spaceId: String(space._id) });
    }
    res.status(created ? 201 : 200).send(response);
  } catch (err) {
    next(err);
  }
};

const moderateThread = async (req, res, next) => {
  try {
    const thread = await ensureThreadExists(req.params.threadId);
    const space = await ensureSpaceExists(thread.spaceId._id || thread.spaceId);
    await requireModerationAuthorization(req.user, space);

    if (req.body.pinned !== undefined) thread.pinned = req.body.pinned;
    if (req.body.locked !== undefined) thread.locked = req.body.locked;
    await thread.save();

    await audit({ actor: req.user, action: "thread.status", spaceId: space._id, targetId: thread._id, details: req.body });
    const updatedThread = publicPost(await CommunityThread.findById(thread._id)
      .populate("author", authorProjection)
      .lean());

    emitCommunityEvent({
      eventName: "community:threadUpdated",
      payload: updatedThread,
      spaceId: String(space._id),
      threadId: String(thread._id),
    });

    res.send(updatedThread);
  } catch (err) {
    next(err);
  }
};

const deleteThread = async (req, res, next) => {
  try {
    const thread = await ensureThreadExists(req.params.threadId);
    const space = await ensureSpaceExists(thread.spaceId._id || thread.spaceId);
    await requireSpaceViewAuthorization(req.user, space);
    if (toObjectIdString(thread.author) !== req.user._id) await requireModerationAuthorization(req.user, space);
    else await requireSpacePostAuthorization(req.user, space);

    const commentIds = await CommunityComment.distinct("_id", { threadId: thread._id });
    await CommunityComment.deleteMany({ threadId: thread._id });
    await CommunityNotification.deleteMany({ spaceId: space._id, threadId: thread._id });
    await ThreadState.deleteMany({ spaceId: space._id, threadId: thread._id });
    await Reaction.deleteMany({ spaceId: space._id, $or: [
      { targetKind: "thread", targetId: thread._id }, { targetKind: "comment", targetId: { $in: commentIds } },
    ] });
    await CommunityThread.deleteOne({ _id: thread._id });
    await audit({ actor: req.user, action: "thread.delete", spaceId: space._id, targetId: thread._id });

    emitCommunityEvent({
      eventName: "community:threadRemoved",
      payload: { threadId: String(thread._id), spaceId: String(space._id) },
      spaceId: String(space._id),
      threadId: String(thread._id),
    });

    res.send({ message: "Thread removed" });
  } catch (err) {
    next(err);
  }
};

const listComments = async (req, res, next) => {
  try {
    let page = getSafePage(req.query.page);
    const limit = getSafeLimit(req.query.limit, defaultCommentPageSize, 100);
    const thread = await ensureThreadExists(req.params.threadId);
    const space = await getSerializedSpaceByIdOrThrow(thread.spaceId._id || thread.spaceId, req.user?._id);

    await requireSpaceViewAuthorization(req.user, space);

    const blocked = await blockedFilter(req.user, space._id);
    if (blocked.author?.$nin.includes(toObjectIdString(thread.author))) throw new NotFoundError("Community thread not found");
    const filter = { threadId: thread._id, ...blocked };
    if (req.query.postId) {
      const post = await CommunityComment.findOne({ ...filter, _id: req.query.postId }).select("createdAt").lean();
      if (!post) throw new NotFoundError("Community reply not found");
      const prior = await CommunityComment.countDocuments({ ...filter, $or: [
        { createdAt: { $lt: post.createdAt } },
        { createdAt: post.createdAt, _id: { $lt: post._id } },
      ] });
      page = Math.floor(prior / limit) + 1;
    }
    const totalItems = await CommunityComment.countDocuments(filter);
    const totalPages = totalItems ? Math.ceil(totalItems / limit) : 1;
    const comments = await CommunityComment.find(filter)
      .sort({ createdAt: 1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("author", authorProjection)
      .lean();

    const reactions = await reactionSummary(space._id, "comment", comments.map(({ _id }) => _id), req.user);
    const [serializedThread] = await annotateThreads([publicPost(thread)], space._id, req.user);
    res.send({
      thread: serializedThread,
      comments: comments.map((comment) => ({
        ...publicPost(comment), reactions: reactions.get(toObjectIdString(comment._id)) || {},
      })),
      pagination: {
        page,
        limit,
        totalItems,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    });
  } catch (err) {
    next(err);
  }
};

const createComment = async (req, res, next) => {
  try {
    const thread = await CommunityThread.findById(req.params.threadId);
    if (!thread) throw new NotFoundError("Community thread not found");

    const space = await ensureSpaceExists(thread.spaceId);
    await requireSpacePostAuthorization(req.user, space);
    const blocked = await blockedFilter(req.user, space._id);
    if (blocked.author?.$nin.includes(toObjectIdString(thread.author))) throw new NotFoundError("Community thread not found");
    if (thread.locked) throw new ForbiddenError("Thread is locked");
    if (thread.categoryId && await CommunityCategory.exists({ _id: thread.categoryId, spaceId: space._id, archived: true })) {
      throw new ForbiddenError("Category is archived");
    }

    const parent = req.body.replyToId && await CommunityComment.findOne({
      _id: req.body.replyToId, threadId: thread._id, ...blocked,
    }).select("author").lean();
    if (req.body.replyToId && !parent) throw new NotFoundError("Community reply not found");
    const body = req.body.body.trim();
    const clientKey = req.body.clientId && { threadId: thread._id, author: req.user._id, clientId: req.body.clientId };
    const { row: createdComment, created } = await createOnce(CommunityComment, {
      body,
      threadId: thread._id,
      author: req.user._id,
      replyToId: parent?._id || null,
      ...(clientKey || {}),
    }, clientKey);

    const populatedComment = publicPost(await CommunityComment.findById(createdComment._id)
      .populate("author", authorProjection)
      .lean());

    if (created) {
      await registerParticipant(space, req.user);
      const now = new Date();
      await Promise.all([
        CommunityThread.updateOne({ _id: thread._id }, { $inc: { replyCount: 1 }, $max: { lastActivityAt: now } }),
        CommunitySpace.updateOne({ _id: space._id }, { $max: { lastActiveAt: now } }),
        updateThreadState(space._id, thread._id, req.user, { $max: { readAt: now } }),
      ]);
      const mentions = await memberRecipients(space, mentionsOf(body));
      const direct = Array.from(new Set([toObjectIdString(thread.author), toObjectIdString(parent?.author)]))
        .filter((id) => id && !mentions.includes(id));
      const subscribers = await ThreadState.find({ spaceId: space._id, threadId: thread._id, subscribed: true })
        .distinct("userId");
      const subscribersOnly = subscribers.map(toObjectIdString).filter((id) => !mentions.includes(id) && !direct.includes(id));
      const notification = { actorId: req.user._id, spaceId: space._id, threadId: thread._id, targetId: createdComment._id };
      await notify({ ...notification, recipients: mentions, type: "mention" });
      await notify({ ...notification, recipients: direct, type: "reply" });
      await notify({ ...notification, recipients: subscribersOnly, type: "subscription" });
      emitCommunityEvent({
        eventName: "community:commentCreated",
        payload: { ...populatedComment, threadId: String(thread._id), spaceId: String(space._id) },
        spaceId: String(space._id), threadId: String(thread._id),
      });
    }
    res.status(created ? 201 : 200).send(populatedComment);
  } catch (err) {
    next(err);
  }
};

const deleteComment = async (req, res, next) => {
  try {
    const comment = await ensureCommentExists(req.params.commentId);
    const thread = await CommunityThread.findById(comment.threadId);
    if (!thread) throw new NotFoundError("Community thread not found");

    const space = await ensureSpaceExists(thread.spaceId);
    await requireSpaceViewAuthorization(req.user, space);
    if (toObjectIdString(comment.author) !== req.user._id) await requireModerationAuthorization(req.user, space);
    else await requireSpacePostAuthorization(req.user, space);

    const { deletedCount } = await CommunityComment.deleteOne({ _id: comment._id });
    if (deletedCount) await CommunityThread.updateOne({ _id: thread._id, replyCount: { $gt: 0 } }, { $inc: { replyCount: -1 } });
    await Reaction.deleteMany({ spaceId: space._id, targetKind: "comment", targetId: comment._id });
    await CommunityNotification.deleteMany({ spaceId: space._id, targetId: comment._id });
    await audit({ actor: req.user, action: "comment.delete", spaceId: space._id, targetId: comment._id });

    emitCommunityEvent({
      eventName: "community:commentRemoved",
      payload: {
        commentId: String(comment._id),
        threadId: String(thread._id),
        spaceId: String(space._id),
      },
      spaceId: String(space._id),
      threadId: String(thread._id),
    });

    res.send({ message: "Comment removed" });
  } catch (err) {
    next(err);
  }
};

const joinSpace = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await ensureOwnerMembership(space);
    requireAuthenticatedUser(req.user);

    if (isSpaceOwner(req.user, space)) {
      return res.send(await getSerializedSpaceByIdOrThrow(space._id, req.user._id));
    }

    const membership = await getMembership(req.user._id, space._id);
    if (membership?.status === "banned") throw new ForbiddenError("You are banned from this space");
    if (activeRestriction(membership?.suspendedUntil)) throw new ForbiddenError("Membership is temporarily suspended");
    if (membership?.status === "active") {
      return res.send(await getSerializedSpaceByIdOrThrow(space._id, req.user._id));
    }
    if (space.joinMode !== "open") {
      throw new ForbiddenError("This space does not allow direct joining");
    }

    const joined = membership
      ? await CommunityMembership.findOneAndUpdate(membershipVersion(membership), { $set: { status: "active" } }, { new: true })
      : await upsertOnce(CommunityMembership, { spaceId: space._id, userId: req.user._id }, {
        $setOnInsert: { role: "member", status: "active" },
      });
    if (!joined || joined.status !== "active" || activeRestriction(joined.suspendedUntil)) throw changedMembership();

    ensureUnreadCounter(space, req.user._id);
    await space.save();

    emitCommunityEvent({
      eventName: "community:memberJoined",
      payload: { spaceId: String(space._id), userId: String(req.user._id) },
      spaceId: String(space._id),
    });

    res.send(await getSerializedSpaceByIdOrThrow(space._id, req.user._id));
  } catch (err) {
    next(err);
  }
};

const requestSpaceAccess = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await ensureOwnerMembership(space);
    requireAuthenticatedUser(req.user);

    if (isSpaceOwner(req.user, space)) return res.send({ message: "Already a member" });

    const membership = await getMembership(req.user._id, space._id);
    if (membership?.status === "banned") throw new ForbiddenError("You are banned from this space");
    if (activeRestriction(membership?.suspendedUntil)) throw new ForbiddenError("Membership is temporarily suspended");
    if (membership?.status === "active") return res.send({ message: "Already a member" });
    if (space.joinMode !== "request") {
      throw new ForbiddenError("This space does not accept access requests");
    }
    if (membership?.status === "pending") {
      throw new ConflictError("You have already requested access to this space");
    }

    const requested = await upsertOnce(CommunityMembership, { spaceId: space._id, userId: req.user._id }, {
      $setOnInsert: { role: "member", status: "pending" },
    });
    if (requested.status !== "pending") throw changedMembership();

    res.send({ message: "Access request submitted" });
  } catch (err) {
    next(err);
  }
};

const listMembers = async (req, res, next) => {
  try {
    const space = await getSerializedSpaceByIdOrThrow(req.params.spaceId, req.user?._id);
    await requireSpaceViewAuthorization(req.user, space);

    const canManage = await canManageMembers(req.user, space);
    const memberships = await CommunityMembership.find({
      spaceId: req.params.spaceId, ...(canManage ? {} : { status: "active", $or: [
        { suspendedUntil: null }, { suspendedUntil: { $lte: new Date() } },
      ] }),
    })
      .populate("userId", membershipUserProjection)
      .sort({ status: 1, role: -1, createdAt: 1 })
      .limit(200)
      .lean();

    res.send({
      space,
      members: memberships.map((membership) => ({
        _id: String(membership._id),
        user: publicIdentity(membership.userId),
        role: membership.role,
        status: membership.status,
        createdAt: membership.createdAt,
        updatedAt: membership.updatedAt,
        ...(canManage && { mutedUntil: membership.mutedUntil, suspendedUntil: membership.suspendedUntil }),
      })),
    });
  } catch (err) {
    next(err);
  }
};

const approveMember = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await ensureOwnerMembership(space);
    await requireManageMembersAuthorization(req.user, space);

    const membership = await getTargetMembershipOrThrow(space._id, req.params.userId);
    if (membership.status !== "pending") {
      throw new BadRequestError("Only pending requests can be approved");
    }

    const approval = await CommunityMembership.updateOne({
      _id: membership._id, status: "pending",
    }, { $set: { status: "active", role: membership.role || "member" } });
    if (!approval.modifiedCount) throw changedMembership();
    membership.status = "active";
    await audit({ actor: req.user, action: "member.approve", spaceId: space._id, targetId: req.params.userId });
    ensureUnreadCounter(space, req.params.userId);
    await space.save();

    emitCommunityEvent({
      eventName: "community:memberApproved",
      payload: {
        spaceId: String(space._id),
        userId: String(req.params.userId),
        role: membership.role,
        status: membership.status,
      },
      spaceId: String(space._id),
    });

    res.send({ message: "Member approved" });
  } catch (err) {
    next(err);
  }
};

const promoteMember = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await ensureOwnerMembership(space);
    await requireManageMembersAuthorization(req.user, space);

    const membership = await getTargetMembershipOrThrow(space._id, req.params.userId);
    ensureTargetManageable(req.user, space, membership);
    if (membership.status !== "active") {
      throw new BadRequestError("Only active members can be promoted");
    }
    const version = membershipVersion(membership);

    if (membership.role === "member") {
      membership.role = "moderator";
    } else if (membership.role === "moderator") {
      if (!isSpaceOwner(req.user, space)) {
        throw new ForbiddenError("Only the space owner can promote admins");
      }
      membership.role = "admin";
    } else if (membership.role === "admin") {
      throw new BadRequestError("This member is already an admin");
    } else {
      throw new BadRequestError("This member cannot be promoted");
    }

    const update = await CommunityMembership.updateOne(version, { $set: { role: membership.role } });
    if (!update.modifiedCount) throw changedMembership();
    await audit({ actor: req.user, action: "member.promote", spaceId: space._id, targetId: req.params.userId, details: { role: membership.role } });
    emitCommunityEvent({
      eventName: "community:memberRoleChanged",
      payload: {
        spaceId: String(space._id),
        userId: String(req.params.userId),
        role: membership.role,
        status: membership.status,
      },
      spaceId: String(space._id),
    });

    res.send({ message: "Member promoted", role: membership.role });
  } catch (err) {
    next(err);
  }
};

const demoteMember = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await ensureOwnerMembership(space);
    await requireManageMembersAuthorization(req.user, space);

    const membership = await getTargetMembershipOrThrow(space._id, req.params.userId);
    ensureTargetManageable(req.user, space, membership);
    if (membership.status !== "active") {
      throw new BadRequestError("Only active members can be demoted");
    }
    const version = membershipVersion(membership);

    if (membership.role === "admin") {
      if (!isSpaceOwner(req.user, space)) {
        throw new ForbiddenError("Only the space owner can demote admins");
      }
      membership.role = "moderator";
    } else if (membership.role === "moderator") {
      membership.role = "member";
    } else if (membership.role === "member") {
      throw new BadRequestError("This member is already at the lowest role");
    } else {
      throw new BadRequestError("This member cannot be demoted");
    }

    const update = await CommunityMembership.updateOne(version, { $set: { role: membership.role } });
    if (!update.modifiedCount) throw changedMembership();
    await audit({ actor: req.user, action: "member.demote", spaceId: space._id, targetId: req.params.userId, details: { role: membership.role } });
    emitCommunityEvent({
      eventName: "community:memberRoleChanged",
      payload: {
        spaceId: String(space._id),
        userId: String(req.params.userId),
        role: membership.role,
        status: membership.status,
      },
      spaceId: String(space._id),
    });

    res.send({ message: "Member demoted", role: membership.role });
  } catch (err) {
    next(err);
  }
};

const banMember = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await ensureOwnerMembership(space);
    await requireManageMembersAuthorization(req.user, space);

    const membership = await getTargetMembershipOrThrow(space._id, req.params.userId);
    ensureTargetManageable(req.user, space, membership);

    if (membership.status === "banned") return res.send({ message: "Member banned" });
    const banned = await CommunityMembership.updateOne(membershipVersion(membership), {
      $set: { role: "member", status: "banned" },
    });
    if (!banned.modifiedCount) throw changedMembership();
    membership.status = "banned";
    membership.role = "member";
    await audit({ actor: req.user, action: "member.ban", spaceId: space._id, targetId: req.params.userId });

    pruneUnreadCounter(space, req.params.userId);
    await space.save();

    emitCommunityEvent({
      eventName: "community:memberBanned",
      payload: { spaceId: String(space._id) },
      spaceId: String(space._id),
    });

    res.send({ message: "Member banned" });
  } catch (err) {
    next(err);
  }
};

const removeMember = async (req, res, next) => {
  try {
    const space = await ensureSpaceExists(req.params.spaceId);
    await ensureOwnerMembership(space);
    await requireManageMembersAuthorization(req.user, space);

    const membership = await getTargetMembershipOrThrow(space._id, req.params.userId);
    ensureTargetManageable(req.user, space, membership);

    const removal = await CommunityMembership.deleteOne(membershipVersion(membership));
    if (!removal.deletedCount) throw changedMembership();
    await audit({ actor: req.user, action: "member.remove", spaceId: space._id, targetId: req.params.userId });
    pruneUnreadCounter(space, req.params.userId);
    await space.save();

    emitCommunityEvent({
      eventName: "community:memberRemoved",
      payload: { spaceId: String(space._id) },
      spaceId: String(space._id),
    });

    res.send({ message: "Member removed" });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  approveMember,
  banMember,
  createComment,
  createSpace,
  createThread,
  deleteComment,
  deleteSpace,
  deleteThread,
  demoteMember,
  getSpace,
  joinSpace,
  listComments,
  listMembers,
  listSpaces,
  listThreads,
  moderateThread,
  promoteMember,
  removeMember,
  requestSpaceAccess,
  updateSpace,
};
