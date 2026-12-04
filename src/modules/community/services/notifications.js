const { EventEmitter } = require("node:events");
const CommunityNotification = require("../models/CommunityNotification");
const Preference = require("../models/CommunityNotificationPreference");
const CommunitySpace = require("../models/CommunitySpace");
const CommunityThread = require("../models/CommunityThread");
const CommunityChannel = require("../models/CommunityChannel");
const CommunityBlock = require("../models/CommunityBlock");
const { canViewSpace } = require("../middleware/access");
const { idOf, mayReadChat } = require("./communicationScope");
const { blockedUserIds } = require("./profiles");
const NotFoundError = require("../../../core/errors/not-found-error");
const notificationEvents = new EventEmitter();

const preferences = Object.freeze({
  replies: true, mentions: true, subscriptions: true, moderation: true, announcements: true,
});
const preferenceForType = {
  reply: "replies", mention: "mentions", subscription: "subscriptions",
  moderation: "moderation", announcement: "announcements",
  "community.thread.created": "subscriptions", "community.comment.created": "replies",
};

function preferenceValues(row) {
  return Object.fromEntries(Object.keys(preferences).map((key) => [key, row?.[key] ?? preferences[key]]));
}

async function getPreferences(actor) {
  return preferenceValues(await Preference.findOne({ userId: idOf(actor) }).lean());
}

async function setPreferences(actor, patch) {
  const filter = { userId: idOf(actor) };
  const write = () => Preference.findOneAndUpdate(filter, { $set: patch }, { upsert: true, new: true }).lean();
  const row = await write().catch((error) => {
    if (error.code !== 11000) throw error;
    return write();
  });
  return preferenceValues(row);
}

async function notify({ recipients, actorId, type, spaceId, threadId, channelId, targetId, payload = {}, session }) {
  const actor = idOf(actorId);
  const preference = preferenceForType[type];
  if (!preference || !spaceId || !(targetId || threadId)) return;
  const blocked = new Set(await blockedUserIds(actorId, spaceId));
  const audience = [...new Set(recipients.map(idOf))].filter((user) => user !== actor && !blocked.has(user));
  const dedupeKey = type + ":" + idOf(targetId || threadId);
  for (let start = 0; start < audience.length; start += 100) {
    const batch = audience.slice(start, start + 100);
    const disabled = new Set((await Preference.find({
      userId: { $in: batch },
      [preference]: false,
    }).select("userId").session(session ?? null).lean()).map(({ userId }) => idOf(userId)));
    const operations = batch.filter((user) => !disabled.has(user)).map((user) => ({
      updateOne: {
        filter: { user, spaceId, dedupeKey },
        update: { $setOnInsert: { actorId, type, threadId, channelId, targetId, payload, createdAt: new Date() } },
        upsert: true,
        timestamps: false,
      },
    }));
    if (operations.length > 0) {
      let result;
      try {
        result = await CommunityNotification.bulkWrite(operations, { ordered: false, session });
      } catch (error) {
        if (session || !error.writeErrors?.length || error.writeErrors.some((write) => write.code !== 11000)) throw error;
        result = error.result;
      }
      if (!session) {
        for (const index of Object.keys(result?.upsertedIds ?? {})) {
          notificationEvents.emit("changed", {
            recipientId: idOf(operations[index].updateOne.filter.user),
            actorId: actor,
            spaceId: idOf(spaceId),
            threadId: threadId ? idOf(threadId) : null,
            channelId: channelId ? idOf(channelId) : null,
          });
        }
      }
    }
  }
}

async function inbox(actor) {
  const user = idOf(actor);
  const ids = await CommunityNotification.distinct("spaceId", { user });
  const candidates = await CommunitySpace.find({ _id: { $in: ids.filter(Boolean) } }).select("owner slug visibility joinMode").lean();
  const checks = await Promise.all(candidates.map(async (space) => await canViewSpace(actor, space) ? space : null));
  const spaces = checks.filter(Boolean);
  const spaceIds = spaces.map(({ _id }) => _id);
  const scope = { user, spaceId: { $in: spaceIds } };
  const chatAccess = await Promise.all(spaces.map(async (space) => await mayReadChat(actor, space) ? space._id : null));
  const chatSpaces = chatAccess.filter(Boolean);
  const [channelIds, threadIds, blocks] = await Promise.all([
    CommunityNotification.distinct("channelId", scope),
    CommunityNotification.distinct("threadId", scope),
    CommunityBlock.find({ spaceId: { $in: spaceIds }, $or: [{ userId: user }, { blockedId: user }] })
      .select("spaceId userId blockedId").lean(),
  ]);
  const [activeChannels, activeThreads] = await Promise.all([
    CommunityChannel.distinct("_id", { _id: { $in: channelIds.filter(Boolean) }, spaceId: { $in: chatSpaces }, archived: false }),
    CommunityThread.distinct("_id", { _id: { $in: threadIds.filter(Boolean) }, spaceId: { $in: spaceIds }, deletedAt: null }),
  ]);
  const query = {
    ...scope,
    channelId: { $in: [null, ...activeChannels] },
    threadId: { $in: [null, ...activeThreads] },
  };
  if (blocks.length) query.$nor = blocks.map(({ spaceId, userId, blockedId }) => ({
    spaceId, actorId: idOf(userId) === user ? blockedId : userId,
  }));
  return { query, slugs: new Map(spaces.map((space) => [idOf(space), space.slug])) };
}

async function listNotifications(actor, { before, limit, unread }) {
  const { query, slugs } = await inbox(actor);
  const [rows, unreadCount] = await Promise.all([
    CommunityNotification.find({
      ...query, ...(before ? { _id: { $lt: before } } : {}), ...(unread ? { readAt: null } : {}),
    }).select("type spaceId threadId channelId targetId readAt createdAt").sort({ _id: -1 }).limit(limit + 1).lean(),
    CommunityNotification.countDocuments({ ...query, readAt: null }),
  ]);
  const items = rows.slice(0, limit).map((row) => ({ ...row, spaceSlug: slugs.get(idOf(row.spaceId)) }));
  return { items, unreadCount, nextCursor: rows.length > limit ? idOf(items.at(-1)) : null };
}

async function changeNotification(actor, id, action) {
  const { query } = await inbox(actor);
  if (action === "all") {
    const result = await CommunityNotification.updateMany({ ...query, readAt: null }, { $set: { readAt: new Date() } });
    return { updated: result.modifiedCount };
  }
  const scope = { ...query, _id: id };
  const result = action === "dismiss" ? await CommunityNotification.deleteOne(scope) :
    await CommunityNotification.updateOne({ ...scope, readAt: null }, { $set: { readAt: new Date() } });
  if (!result.matchedCount && !result.deletedCount &&
      (action === "dismiss" || !await CommunityNotification.exists(scope))) throw new NotFoundError("Notification not found");
  return { updated: 1 };
}

module.exports = { notify, getPreferences, setPreferences, listNotifications, changeNotification, notificationEvents };
