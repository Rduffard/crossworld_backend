const CommunitySpace = require("../models/CommunitySpace");
const CommunityChannel = require("../models/CommunityChannel");
const { canViewSpace, getMembership, isSpaceOwner } = require("../middleware/access");
const NotFoundError = require("../../../core/errors/not-found-error");

const objectIdPattern = /^[a-f0-9]{24}$/i;
const idOf = (value) => String(value?._id ?? value ?? "");
const isId = (value) => typeof value === "string" && objectIdPattern.test(value);
const literalRegex = (value) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

async function findVisibleSpace(actor, spaceId) {
  const space = await CommunitySpace.findById(spaceId).select("owner slug visibility joinMode").lean();
  if (!space || !await canViewSpace(actor, space)) throw new NotFoundError("Community not found");
  return space;
}

async function mayReadChat(actor, space) {
  if (!actor) return false;
  if (isSpaceOwner(actor, space)) return true;
  const membership = await getMembership(actor, space._id);
  return membership?.status === "active" ||
    (!membership && space.visibility === "public" && space.joinMode === "open");
}

async function getChatContext(actor, spaceId, channelId) {
  const space = await findVisibleSpace(actor, spaceId);
  if (!await mayReadChat(actor, space)) throw new NotFoundError("Community chat not found");
  if (!channelId) return { space, channel: null, spaceId: idOf(space), actorId: idOf(actor) };
  const channel = await CommunityChannel.findOne({ _id: channelId, spaceId, archived: false }).lean();
  if (!channel) throw new NotFoundError("Channel not found");
  return { space, channel, spaceId: idOf(space), channelId: idOf(channel), actorId: idOf(actor) };
}

module.exports = { idOf, isId, literalRegex, findVisibleSpace, getChatContext, mayReadChat };
