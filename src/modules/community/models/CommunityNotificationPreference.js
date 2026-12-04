const { model, Schema } = require("mongoose");

const schema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true, unique: true },
  replies: { type: Boolean, default: true },
  mentions: { type: Boolean, default: true },
  subscriptions: { type: Boolean, default: true },
  moderation: { type: Boolean, default: true },
  announcements: { type: Boolean, default: true },
}, { timestamps: true });

module.exports = model("CommunityNotificationPreference", schema);
