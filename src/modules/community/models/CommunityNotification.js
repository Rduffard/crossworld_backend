const mongoose = require("mongoose");

const communityNotificationSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    spaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CommunitySpace",
      default: null,
      index: true,
    },
    threadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CommunityThread",
      default: null,
      index: true,
    },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    channelId: { type: mongoose.Schema.Types.ObjectId, ref: "CommunityChannel", default: null },
    targetId: { type: mongoose.Schema.Types.ObjectId, default: null },
    dedupeKey: { type: String },
    type: {
      type: String,
      required: true,
      trim: true,
    },
    payload: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    readAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

communityNotificationSchema.index({ user: 1, readAt: 1, createdAt: -1 });
communityNotificationSchema.index({ user: 1, _id: -1 });
communityNotificationSchema.index({ user: 1, spaceId: 1, dedupeKey: 1 }, {
  unique: true,
  partialFilterExpression: { dedupeKey: { $type: "string" } },
});

module.exports = mongoose.model("CommunityNotification", communityNotificationSchema);
