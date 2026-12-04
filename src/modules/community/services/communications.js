const { createHash } = require("node:crypto");
const { Types } = require("mongoose");
const Channel = require("../models/CommunityChannel");
const Message = require("../models/CommunityMessage");
const Reaction = require("../models/CommunityMessageReaction");
const ChannelRead = require("../models/CommunityChannelRead");
const Membership = require("../models/CommunityMembership");
const Profile = require("../models/CommunityProfile");
const Block = require("../models/CommunityBlock");
const { canManageSpaceSettings, canModerateSpace, canCreateThread } = require("../middleware/access");
const BadRequestError = require("../../../core/errors/bad-request-error");
const ConflictError = require("../../../core/errors/conflict-error");
const ForbiddenError = require("../../../core/errors/forbidden-error");
const NotFoundError = require("../../../core/errors/not-found-error");
const { publicIdentity, publicIdentityFields, blockedUserIds } = require("./profiles");
const { idOf, literalRegex, findVisibleSpace, getChatContext } = require("./communicationScope");
const { notify } = require("./notifications");

const reactionKeys = ["like", "heart", "spark"];
const channelSlug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const scopeOf = ({ spaceId, channelId }) => ({ spaceId, channelId });

async function mayPost(actor, context) {
  if (!await canCreateThread(actor, context.space)) throw new ForbiddenError("You cannot post in this community");
}

async function listChannels(actor, spaceId, { q, manage }) {
  const { space, actorId } = await getChatContext(actor, spaceId);
  if (manage && !await canManageSpaceSettings(actor, space)) throw new ForbiddenError("Channel management required");
  const channels = await Channel.find({
    spaceId,
    ...(!manage ? { archived: false } : {}),
    ...(q ? { name: literalRegex(q) } : {}),
  }).sort({ position: 1, _id: 1 }).limit(100).lean();
  const [reads, blocked] = await Promise.all([
    ChannelRead.find({ spaceId, userId: actorId, channelId: { $in: channels.map(({ _id }) => _id) } }).lean(),
    blockedUserIds(actor, spaceId),
  ]);
  const readByChannel = new Map(reads.map((read) => [idOf(read.channelId), read.messageId]));
  const items = await Promise.all(channels.map(async (channel) => {
    const lastReadMessageId = readByChannel.get(idOf(channel)) ?? null;
    const filter = { spaceId, channelId: channel._id, deletedAt: null, author: { $nin: blocked } };
    const [newest, unreadCount] = await Promise.all([
      Message.findOne(filter).sort({ _id: -1 }).select("_id").lean(),
      Message.countDocuments({
        ...filter, author: { $nin: [...blocked, actorId] },
        ...(lastReadMessageId ? { _id: { $gt: lastReadMessageId } } : {}),
      }).limit(1000).maxTimeMS(2500),
    ]);
    return { ...channel, lastReadMessageId, lastMessageId: newest?._id ?? null, unreadCount };
  }));
  return { items };
}

async function saveChannel(actor, spaceId, channelId, patch) {
  const space = await findVisibleSpace(actor, spaceId);
  if (!await canManageSpaceSettings(actor, space)) throw new ForbiddenError("Channel management required");
  const fields = { ...patch };
  if (fields.name) {
    fields.slug = channelSlug(fields.name);
    if (!fields.slug) throw new BadRequestError("Channel name requires a letter or number");
  }
  const channel = await (channelId
    ? Channel.findOneAndUpdate({ _id: channelId, spaceId }, { $set: fields }, { new: true, runValidators: true })
    : Channel.create({ ...fields, spaceId })).catch((error) => {
    if (error.code === 11000) throw new ConflictError("A channel already uses that name");
    throw error;
  });
  if (!channel) throw new NotFoundError("Channel not found");
  return channel;
}

async function messageDtos(actor, context, messages, blocked) {
  if (!messages.length) return [];
  const scope = scopeOf(context);
  const [reactions, replies] = await Promise.all([
    Reaction.aggregate([
      { $match: { spaceId: new Types.ObjectId(scope.spaceId), channelId: new Types.ObjectId(scope.channelId),
        messageId: { $in: messages.map(({ _id }) => _id) }, userId: { $nin: blocked.map((id) => new Types.ObjectId(id)) } } },
      { $group: { _id: { messageId: "$messageId", reaction: "$reaction" }, count: { $sum: 1 },
        mine: { $max: { $eq: ["$userId", new Types.ObjectId(idOf(actor))] } } } },
    ]).option({ maxTimeMS: 2000 }),
    Message.find({ ...scope, _id: { $in: messages.map(({ replyTo }) => replyTo).filter(Boolean) },
      deletedAt: null, author: { $nin: blocked } }).select("body author").populate("author", publicIdentityFields).lean(),
  ]);
  const replyById = new Map(replies.map((row) => [idOf(row), row]));
  const byId = new Map();
  reactions.forEach(({ _id, count, mine }) => {
    const id = idOf(_id.messageId);
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push({ reaction: _id.reaction, count, mine });
  });
  return messages.map((message) => {
    const deleted = Boolean(message.deletedAt);
    const reply = replyById.get(idOf(message.replyTo));
    return {
      _id: message._id, ...scope,
      author: publicIdentity(message.author),
      body: deleted ? "" : message.body,
      clientId: idOf(message.author) === idOf(actor) ? message.clientId : undefined,
      replyTo: !deleted && reply ? reply._id : null,
      reply: !deleted && reply ? { _id: reply._id, body: reply.body.slice(0, 180), author: publicIdentity(reply.author) } : null,
      mentions: deleted ? [] : message.mentions.filter((id) => !blocked.includes(idOf(id))),
      reactions: deleted ? [] : byId.get(idOf(message)) ?? [],
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
      editedAt: message.editedAt,
      revision: message.revision ?? 1,
      deletedAt: message.deletedAt,
    };
  });
}

async function listMessages(actor, context, { before, after, q, limit }) {
  const blocked = await blockedUserIds(actor, context.spaceId);
  const query = {
    ...scopeOf(context),
    author: { $nin: blocked },
    ...(before || after ? { _id: before ? { $lt: before } : { $gt: after } } : {}),
    ...(q ? { deletedAt: null, body: literalRegex(q) } : {}),
  };
  const rows = await Message.find(query).sort({ _id: after ? 1 : -1 })
    .limit(limit + 1).maxTimeMS(3000).populate("author", publicIdentityFields).lean();
  const batch = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? idOf(batch.at(-1)) : null;
  if (!after) batch.reverse();
  return { items: await messageDtos(actor, context, batch, blocked), nextCursor };
}

async function getMessage(actor, context, messageId) {
  const blocked = await blockedUserIds(actor, context.spaceId);
  const row = await Message.findOne({ ...scopeOf(context), _id: messageId,
    author: { $nin: blocked } }).populate("author", publicIdentityFields).lean();
  if (!row) throw new NotFoundError("Message not found");
  const [message] = await messageDtos(actor, context, [row], blocked);
  return message;
}

async function acceptedMentions(context, input, blocked) {
  const eligible = input.filter((id) => !blocked.includes(id));
  if (!eligible.length) return [];
  const ids = await Membership.distinct("userId", {
    spaceId: context.spaceId, userId: { $in: eligible }, status: "active",
    $or: [{ suspendedUntil: null }, { suspendedUntil: { $lte: new Date() } }],
  });
  if (eligible.includes(idOf(context.space.owner))) ids.push(context.space.owner);
  return [...new Set(ids.map(idOf))];
}

async function deliverMessageNotices(row) {
  if (!row.noticePending || row.deletedAt) return;
  const scope = { spaceId: row.spaceId, channelId: row.channelId };
  const parent = row.replyTo && await Message.findOne({ ...scope, _id: row.replyTo, deletedAt: null }).select("author").lean();
  const recipients = row.mentions.map(idOf).filter((id) => id !== idOf(parent?.author));
  const notice = { ...scope, actorId: row.author, targetId: row._id };
  await notify({ ...notice, recipients, type: "mention" });
  if (parent) await notify({ ...notice, recipients: [parent.author], type: "reply" });
  await Message.updateOne({ ...scope, _id: row._id, noticePending: true }, { $set: { noticePending: false } }, { timestamps: false });
}

async function recoverMessageNotices() {
  if (Message.db.readyState !== 1) return;
  const rows = await Message.find({ noticePending: true }).sort({ _id: 1 }).limit(24).lean();
  await Promise.allSettled(rows.map(deliverMessageNotices));
}

async function createMessage(actor, context, input) {
  await mayPost(actor, context);
  const { body, clientId, replyTo = null, mentions: rawMentions = [] } = input;
  const mentions = [...new Set(rawMentions)].sort();
  const filter = { ...scopeOf(context), author: idOf(actor), clientId };
  const submissionHash = createHash("sha256").update(JSON.stringify([body, replyTo, mentions])).digest("hex");
  const blocked = await blockedUserIds(actor, context.spaceId);
  let row = await Message.findOne(filter).select("+submissionHash").lean();
  let created = false;
  if (!row) {
    if (replyTo && !await Message.exists({ ...scopeOf(context), _id: replyTo, deletedAt: null, author: { $nin: blocked } })) {
      throw new NotFoundError("Reply destination not found");
    }
    const accepted = await acceptedMentions(context, mentions, blocked);
    try {
      row = await Message.create({ ...filter, body, submissionHash, replyTo, mentions: accepted,
        noticePending: Boolean(replyTo || accepted.length) });
      created = true;
    } catch (error) {
      if (error.code !== 11000) throw error;
      row = await Message.findOne(filter).select("+submissionHash").lean();
    }
  }
  if (!row || row.submissionHash !== submissionHash) {
    throw new ConflictError("This submission key is already in use");
  }
  // Saving the message also records its notification work. Retry the same work after a process restart.
  await deliverMessageNotices(row).catch(() => {});
  return { created, message: await getMessage(actor, context, idOf(row)) };
}

async function changeMessage(actor, context, messageId, { body, updatedAt, revision }, remove) {
  const blocked = await blockedUserIds(actor, context.spaceId);
  const scope = { ...scopeOf(context), _id: messageId, deletedAt: null, author: { $nin: blocked } };
  const row = await Message.findOne(scope).select("author revision updatedAt").lean();
  if (!row) throw new NotFoundError("Message not found");
  const mine = idOf(row.author) === idOf(actor);
  if (!mine && !(remove && await canModerateSpace(actor, context.space))) {
    throw new ForbiddenError("You cannot change this message");
  }
  if (!remove) await mayPost(actor, context);
  const changes = remove
    ? { deletedAt: new Date(), removedBy: idOf(actor), body: "", mentions: [], noticePending: false }
    : { body, editedAt: new Date() };
  if (revision !== undefined && revision !== (row.revision ?? 1)) {
    throw new ConflictError("This message changed. Reload it and try again.");
  }
  const result = await Message.updateOne({
    ...scope, updatedAt: updatedAt || row.updatedAt,
    revision: row.revision ?? { $exists: false },
  }, { $set: changes, $inc: { revision: row.revision ? 1 : 2 } });
  if (!result.matchedCount) throw new ConflictError("This message changed. Reload it and try again.");
  return { message: await getMessage(actor, context, messageId), moderator: !mine };
}

async function changeReaction(actor, context, messageId, reaction, active) {
  await mayPost(actor, context);
  const message = await getMessage(actor, context, messageId);
  if (message.deletedAt) throw new NotFoundError("Message not found");
  const filter = { ...scopeOf(context), messageId, userId: idOf(actor), reaction };
  if (active) {
    await Reaction.updateOne(filter, { $setOnInsert: filter }, { upsert: true }).catch((error) => {
      if (error.code !== 11000) throw error;
    });
  } else {
    await Reaction.deleteOne(filter);
  }
  return getMessage(actor, context, messageId);
}

async function markChannelRead(actor, context, messageId) {
  const blocked = await blockedUserIds(actor, context.spaceId);
  if (!await Message.exists({ ...scopeOf(context), _id: messageId, author: { $nin: blocked } })) {
    throw new NotFoundError("Message not found");
  }
  const filter = { ...scopeOf(context), userId: idOf(actor) };
  const update = { $max: { messageId: new Types.ObjectId(messageId) } };
  const row = await ChannelRead.findOneAndUpdate(filter, update, { new: true, upsert: true }).catch((error) => {
    if (error.code !== 11000) throw error;
    return ChannelRead.findOneAndUpdate(filter, update, { new: true });
  });
  return { lastReadMessageId: row.messageId };
}

async function removeSpaceCommunications(spaceId, { session } = {}) {
  const models = [Reaction, ChannelRead, Message, Channel, Profile, Block];
  if (session) {
    for (const model of models) await model.deleteMany({ spaceId }, { session });
  } else {
    await Promise.all(models.map((model) => model.deleteMany({ spaceId })));
  }
}

module.exports = {
  reactionKeys, listChannels, saveChannel, listMessages, getMessage, createMessage, changeMessage, changeReaction,
  markChannelRead, recoverMessageNotices, removeSpaceCommunications,
};
