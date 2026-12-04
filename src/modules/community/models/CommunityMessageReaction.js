const { model, Schema } = require("mongoose");
const objectId = Schema.Types.ObjectId;

const schema = new Schema({
  spaceId: { type: objectId, required: true },
  channelId: { type: objectId, required: true },
  messageId: { type: objectId, required: true },
  userId: { type: objectId, required: true },
  reaction: { type: String, enum: ["like", "heart", "spark"], required: true },
}, { timestamps: true });

schema.index({ spaceId: 1, channelId: 1, messageId: 1, userId: 1, reaction: 1 }, { unique: true });

module.exports = model("CommunityMessageReaction", schema);
