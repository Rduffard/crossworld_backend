const mongoose = require("mongoose");

const communityCommentSchema = new mongoose.Schema(
  {
    body: {
      type: String,
      required: true,
      trim: true,
      maxlength: 3000,
    },
    threadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CommunityThread",
      required: true,
      index: true,
    },
    author: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    clientId: { type: String, maxlength: 80 },
    replyToId: { type: mongoose.Schema.Types.ObjectId, ref: "CommunityComment", default: null },
    editedAt: { type: Date },
  },
  { timestamps: true }
);

communityCommentSchema.index({ threadId: 1, createdAt: 1 });
communityCommentSchema.index({ updatedAt: -1 });
communityCommentSchema.index({ author: 1, _id: -1 });
communityCommentSchema.index({ threadId: 1, createdAt: 1, _id: 1 });
communityCommentSchema.index({ threadId: 1, author: 1, clientId: 1 }, {
  unique: true, partialFilterExpression: { clientId: { $type: "string" } },
});

module.exports = mongoose.model("CommunityComment", communityCommentSchema);
