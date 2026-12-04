const { model, Schema } = require("mongoose");
const objectId = Schema.Types.ObjectId;

const schema = new Schema({
  spaceId: { type: objectId, required: true },
  userId: { type: objectId, required: true },
  bio: { type: String, trim: true, default: "", maxlength: 400 },
}, { timestamps: true });

schema.index({ spaceId: 1, userId: 1 }, { unique: true });

module.exports = model("CommunityProfile", schema);
