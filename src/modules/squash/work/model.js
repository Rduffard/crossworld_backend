const mongoose = require("mongoose");

// A single versioned graph per project lets standalone MongoDB enforce
// dependency and hierarchy invariants across concurrent edits.
const graph = new mongoose.Schema({
  _id: mongoose.Schema.Types.ObjectId,
  revision: { type: Number, required: true },
  items: { type: [mongoose.Schema.Types.Mixed], required: true },
  workflowTemplates: mongoose.Schema.Types.Mixed,
  policy: mongoose.Schema.Types.Mixed,
  policyHistory: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  createOperations: { type: [mongoose.Schema.Types.Mixed], default: undefined },
}, { versionKey: false });

const attachment = new mongoose.Schema({
  _id: String,
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  itemId: { type: String, required: true },
  content: { type: Buffer, required: true },
}, { versionKey: false });

module.exports = {
  Graph: mongoose.model("squash_work_graph", graph),
  Attachment: mongoose.model("squash_work_attachment", attachment),
};
