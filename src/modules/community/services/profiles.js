const { Types } = require("mongoose");
const User = require("../../users/model");
const CommunityMembership = require("../models/CommunityMembership");
const CommunityThread = require("../models/CommunityThread");
const CommunityComment = require("../models/CommunityComment");
const CommunityMessage = require("../models/CommunityMessage");
const CommunityProfile = require("../models/CommunityProfile");
const CommunityBlock = require("../models/CommunityBlock");
const NotFoundError = require("../../../core/errors/not-found-error");
const BadRequestError = require("../../../core/errors/bad-request-error");
const { idOf, literalRegex, findVisibleSpace, mayReadChat } = require("./communicationScope");

const publicIdentityFields = "name displayName avatar settings.profileDisplayName settings.avatarUrl";

function safeAvatar(value) {
  if (!value) return "";
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function publicIdentity(user) {
  if (!user) return null;
  return {
    _id: idOf(user),
    name: user.settings?.profileDisplayName || user.displayName || user.name || "Community member",
    avatar: safeAvatar(user.settings?.avatarUrl) || safeAvatar(user.avatar),
  };
}

async function blockedUserIds(user, spaceId) {
  if (!user) return [];
  const userId = idOf(user);
  const rows = await CommunityBlock.find({
    spaceId,
    $or: [{ userId }, { blockedId: userId }],
  }).select("userId blockedId").lean();
  return rows.map((record) => idOf(idOf(record.userId) === userId ? record.blockedId : record.userId));
}

async function getProfile(actor, spaceId, userId) {
  const space = await findVisibleSpace(actor, spaceId);
  const [record, membership, blocked, threads, replies] = await Promise.all([
    CommunityProfile.findOne({ spaceId, userId }).select("bio createdAt").lean(),
    CommunityMembership.findOne({ spaceId, userId }).select("status role createdAt").lean(),
    blockedUserIds(actor, spaceId),
    CommunityThread.find({ spaceId, author: userId, deletedAt: null })
      .select("title categoryId createdAt").sort({ _id: -1 }).limit(5).lean(),
    CommunityComment.aggregate([
      { $match: { author: new Types.ObjectId(userId), deletedAt: null } },
      { $sort: { _id: -1 } },
      { $lookup: {
        from: CommunityThread.collection.name, localField: "threadId", foreignField: "_id", as: "discussion",
        pipeline: [{ $match: { spaceId: space._id, deletedAt: null } }, { $project: { title: 1 } }],
      } },
      { $unwind: "$discussion" },
      { $project: { threadId: 1, title: "$discussion.title", createdAt: 1 } },
      { $limit: 5 },
    ]).option({ maxTimeMS: 1500 }),
  ]);
  const owner = idOf(space.owner) === userId;
  const mine = idOf(actor) === userId;
  const knownMember = owner || mine || membership?.status === "active" || threads.length || replies.length;
  const chatAuthor = !knownMember && actor && await mayReadChat(actor, space) &&
    await CommunityMessage.exists({ spaceId, author: userId, deletedAt: null });
  if ((!mine && blocked.includes(userId)) || membership?.status === "banned" || !(knownMember || chatAuthor)) {
    throw new NotFoundError("Community profile not found");
  }
  const identity = await User.findById(userId).select(publicIdentityFields).lean();
  if (!identity) throw new NotFoundError("Community profile not found");
  return {
    ...publicIdentity(identity),
    bio: record?.bio ?? "",
    joinedAt: membership?.createdAt ?? null,
    role: owner ? "owner" : membership?.status === "active" ? membership.role : null,
    activity: threads,
    replyActivity: replies,
  };
}

async function setProfile(actor, spaceId, bio) {
  const space = await findVisibleSpace(actor, spaceId);
  if (!await mayReadChat(actor, space)) throw new NotFoundError("Community profile not found");
  const userId = idOf(actor);
  await CommunityProfile.updateOne({ spaceId, userId }, { $set: { bio } }, { upsert: true }).catch((error) => {
    if (error.code !== 11000) throw error;
    return CommunityProfile.updateOne({ spaceId, userId }, { $set: { bio } });
  });
  return getProfile(actor, spaceId, userId);
}

async function profileDirectory(actor, spaceId, query) {
  const space = await findVisibleSpace(actor, spaceId);
  if (!await mayReadChat(actor, space)) throw new NotFoundError("Community directory not found");
  const blocked = await blockedUserIds(actor, spaceId);
  const matcher = query ? literalRegex(query) : null;
  const users = await CommunityMembership.aggregate([
    { $match: { spaceId: space._id, status: "active",
      userId: { $nin: blocked.map((id) => new Types.ObjectId(id)) },
      $or: [{ suspendedUntil: null }, { suspendedUntil: { $lte: new Date() } }] } },
    { $lookup: { from: User.collection.name, localField: "userId", foreignField: "_id", as: "identity" } },
    { $unwind: "$identity" },
    { $project: { _id: "$identity._id", name: "$identity.name", displayName: "$identity.displayName",
      avatar: "$identity.avatar", "settings.profileDisplayName": "$identity.settings.profileDisplayName",
      "settings.avatarUrl": "$identity.settings.avatarUrl" } },
    ...(matcher ? [{ $match: { $or: [{ name: matcher }, { displayName: matcher }, { "settings.profileDisplayName": matcher }] } }] : []),
    { $limit: 12 },
  ]).option({ maxTimeMS: 1500 });
  return { items: users.map(publicIdentity) };
}

async function setBlock(actor, spaceId, blockedId, active) {
  const space = await findVisibleSpace(actor, spaceId);
  if (!await mayReadChat(actor, space)) throw new NotFoundError("Community not found");
  const userId = idOf(actor);
  if (userId === blockedId) throw new BadRequestError("You can only block another member");
  const filter = { spaceId, userId, blockedId };
  if (active) {
    if (!await CommunityBlock.exists(filter)) await getProfile(actor, spaceId, blockedId);
    await CommunityBlock.updateOne(filter, { $setOnInsert: filter }, { upsert: true }).catch((error) => {
      if (error.code !== 11000) throw error;
    });
  } else {
    await CommunityBlock.deleteOne(filter);
  }
}

async function ownBlocks(actor, spaceId) {
  await findVisibleSpace(actor, spaceId);
  const rows = await CommunityBlock.find({ spaceId, userId: idOf(actor) }).select("blockedId").limit(500).lean();
  const users = await User.find({ _id: { $in: rows.map(({ blockedId }) => blockedId) } }).select(publicIdentityFields).lean();
  return { items: users.map(publicIdentity) };
}

module.exports = { publicIdentity, publicIdentityFields, blockedUserIds, getProfile, setProfile, profileDirectory, setBlock, ownBlocks };
