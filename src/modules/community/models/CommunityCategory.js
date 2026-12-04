const mongoose = require("mongoose");

const categorySchema = new mongoose.Schema({
  spaceId: { type: mongoose.Schema.Types.ObjectId, ref: "CommunitySpace", required: true },
  name: { type: String, trim: true, minlength: 2, maxlength: 60, required: true },
  slug: { type: String, required: true, maxlength: 80 },
  description: { type: String, maxlength: 300, default: "" },
  position: { type: Number, default: 0 },
  archived: { type: Boolean, default: false },
  announcements: { type: Boolean, default: false },
}, { timestamps: true });

categorySchema.index({ spaceId: 1, slug: 1 }, { unique: true });
categorySchema.index({ spaceId: 1, position: 1, _id: 1 });

module.exports = mongoose.model("CommunityCategory", categorySchema);
