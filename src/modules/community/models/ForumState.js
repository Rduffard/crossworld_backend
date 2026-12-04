const mongoose = require("mongoose");

const id = (ref) => ({ type: mongoose.Schema.Types.ObjectId, ...(ref && { ref }), required: true });
const reactionKinds = ["like", "celebrate", "insightful"];
const kinds = ["thread", "comment", "message"];

const state = new mongoose.Schema({
  spaceId: id("CommunitySpace"), threadId: id("CommunityThread"), userId: id("User"),
  subscribed: { type: Boolean, default: false }, readAt: { type: Date, default: null },
}, { timestamps: true });
state.index({ spaceId: 1, threadId: 1, userId: 1 }, { unique: true });
state.index({ spaceId: 1, userId: 1, threadId: 1 });
state.index({ spaceId: 1, threadId: 1, subscribed: 1 });

const reaction = new mongoose.Schema({
  spaceId: id("CommunitySpace"), targetId: id(), userId: id("User"),
  targetKind: { type: String, enum: kinds, required: true },
  kind: { type: String, enum: reactionKinds, required: true },
}, { timestamps: true });
reaction.index({ spaceId: 1, targetKind: 1, targetId: 1, userId: 1, kind: 1 }, { unique: true });

const report = new mongoose.Schema({
  spaceId: id("CommunitySpace"), targetId: id(), actorId: id("User"),
  threadId: { type: mongoose.Schema.Types.ObjectId, ref: "CommunityThread" },
  channelId: { type: mongoose.Schema.Types.ObjectId, ref: "CommunityChannel" },
  kind: { type: String, enum: kinds, required: true },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  status: { type: String, enum: ["open", "resolved", "dismissed"], default: "open" },
  handledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  note: { type: String, maxlength: 500 },
}, { timestamps: true });
report.index({ spaceId: 1, kind: 1, targetId: 1, actorId: 1 }, { unique: true });
report.index({ spaceId: 1, status: 1, createdAt: -1, _id: -1 });

const audit = new mongoose.Schema({
  spaceId: id("CommunitySpace"), actorId: id("User"), targetId: id(),
  action: { type: String, required: true, maxlength: 100 },
  details: { type: Map, of: String },
}, { timestamps: true });
audit.index({ spaceId: 1, createdAt: -1, _id: -1 });

module.exports = {
  ThreadState: mongoose.model("CommunityThreadState", state),
  Reaction: mongoose.model("CommunityReaction", reaction),
  Report: mongoose.model("CommunityReport", report),
  Audit: mongoose.model("CommunityAudit", audit),
  reactionKinds,
};
