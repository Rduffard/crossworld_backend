const { model, Schema } = require("mongoose");
const objectId = Schema.Types.ObjectId;

const schema = new Schema({
  spaceId: { type: objectId, ref: "CommunitySpace", required: true, immutable: true },
  channelId: { type: objectId, ref: "CommunityChannel", required: true, immutable: true },
  author: { type: objectId, ref: "User", required: true, immutable: true },
  body: { type: String, maxlength: 4000, default: "" },
  clientId: { type: String, required: true, maxLength: 80, immutable: true },
  submissionHash: { type: String, required: true, immutable: true, select: false },
  replyTo: { type: objectId, ref: "CommunityMessage", default: null, immutable: true },
  mentions: [{ type: objectId, ref: "User" }],
  deletedAt: { type: Date, default: null },
  removedBy: { type: objectId, ref: "User", default: null, select: false },
  editedAt: { type: Date, default: null },
  revision: { type: Number, default: 1, min: 1 },
  noticePending: { type: Boolean, default: false },
}, { timestamps: true });

schema.index({ spaceId: 1, channelId: 1, _id: -1 });
schema.index({ spaceId: 1, author: 1, _id: -1 });
schema.index({ spaceId: 1, channelId: 1, author: 1, clientId: 1 }, { unique: true });
schema.index({ noticePending: 1, _id: 1 }, { partialFilterExpression: { noticePending: true } });

module.exports = model("CommunityMessage", schema);
