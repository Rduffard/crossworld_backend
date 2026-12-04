const mongoose = require("mongoose");
const { ThreadState, Reaction, Report, Audit, reactionKinds } = require("../models/ForumState");
const CommunityMembership = require("../models/CommunityMembership");
const { activeRestriction } = require("../middleware/access");

const idOf = (value) => String(value?._id || value || "");
const escapeSearch = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function upsertOnce(Model, filter, update) {
  try {
    return await Model.findOneAndUpdate(filter, update, { upsert: true, new: true, runValidators: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    return Model.findOneAndUpdate(filter, update, { new: true, runValidators: true });
  }
}

function reportContent({ actor, spaceId, kind, targetId, threadId, channelId, reason }) {
  return upsertOnce(Report, { spaceId, kind, targetId, actorId: idOf(actor) }, {
    $setOnInsert: { reason, status: "open", threadId, channelId },
  });
}

function audit({ actor, spaceId, action, targetId, details }) {
  return Audit.create({ spaceId, actorId: idOf(actor), action, targetId, details });
}

function updateThreadState(spaceId, threadId, user, update) {
  return upsertOnce(ThreadState, { spaceId, threadId, userId: idOf(user) }, update);
}

async function reactionSummary(spaceId, targetKind, targetIds, user) {
  if (!targetIds.length) return new Map();
  const actor = mongoose.isValidObjectId(idOf(user)) ? new mongoose.Types.ObjectId(idOf(user)) : null;
  const rows = await Reaction.aggregate([
    { $match: { spaceId: new mongoose.Types.ObjectId(idOf(spaceId)), targetKind, targetId: { $in: targetIds } } },
    { $group: {
      _id: { targetId: "$targetId", kind: "$kind" },
      count: { $sum: 1 },
      reacted: { $max: { $cond: [{ $eq: ["$userId", actor] }, 1, 0] } },
    } },
  ]);
  const byTarget = new Map();
  for (const row of rows) {
    const key = idOf(row._id.targetId);
    if (!byTarget.has(key)) byTarget.set(key, {});
    byTarget.get(key)[row._id.kind] = { count: row.count, reacted: Boolean(row.reacted) };
  }
  return byTarget;
}

async function annotateThreads(threads, spaceId, user) {
  const ids = threads.map(({ _id }) => _id);
  const [states, reactions] = await Promise.all([
    user ? ThreadState.find({ spaceId, threadId: { $in: ids }, userId: idOf(user) }).lean() : [],
    reactionSummary(spaceId, "thread", ids, user),
  ]);
  const map = new Map(states.map((state) => [idOf(state.threadId), state]));
  return threads.map((thread) => {
    const key = idOf(thread._id);
    const state = map.get(key);
    return {
      ...thread,
      subscribed: Boolean(state?.subscribed),
      unread: Boolean(user && new Date(thread.lastActivityAt) > (
        state?.readAt || (idOf(thread.author) === idOf(user) ? new Date(thread.createdAt) : 0)
      )),
      reactions: reactions.get(key) || {},
    };
  });
}

function mentionsOf(body) {
  return Array.from(new Set(Array.from(body.matchAll(/@\{([0-9a-f]{24})\}/gi), (match) => match[1].toLowerCase()))).slice(0, 20);
}

async function memberRecipients(space, candidateIds) {
  if (candidateIds && !candidateIds.length) return [];
  const members = await CommunityMembership.find({
    spaceId: space._id,
    status: "active",
    ...(candidateIds ? { userId: { $in: candidateIds } } : {}),
  }).select("userId suspendedUntil").limit(1000).lean();
  return members.filter((member) => !activeRestriction(member.suspendedUntil)).map((member) => idOf(member.userId));
}

module.exports = {
  annotateThreads, audit, escapeSearch, idOf, memberRecipients, mentionsOf, reactionKinds,
  reactionSummary, reportContent, updateThreadState, upsertOnce,
};
