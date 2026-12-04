const { model, Schema } = require("mongoose");

const schema = new Schema({
  spaceId: { type: Schema.Types.ObjectId, ref: "CommunitySpace", required: true },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  slug: { type: String, required: true, maxlength: 70 },
  description: { type: String, trim: true, default: "", maxlength: 300 },
  position: { type: Number, min: 0, max: 1000, default: 0 },
  archived: { type: Boolean, default: false },
}, { timestamps: true });

schema.index({ spaceId: 1, slug: 1 }, { unique: true });
schema.index({ spaceId: 1, archived: 1, position: 1, _id: 1 });

module.exports = model("CommunityChannel", schema);
