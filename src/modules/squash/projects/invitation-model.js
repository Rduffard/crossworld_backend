const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  email: { type: String, required: true },
  role: { type: String, enum: ["worker", "qa", "viewer"], required: true },
  tokenHash: { type: String, required: true, unique: true, select: false },
  createdBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  expiresAt: { type: Date, required: true },
  acceptedAt: Date,
  acceptedBy: mongoose.Schema.Types.ObjectId,
  cancelledAt: Date,
}, { timestamps: true });

module.exports = mongoose.model("squash_project_invitation", schema);
