const { model, Schema } = require("mongoose");
const objectId = Schema.Types.ObjectId;

const schema = new Schema({
  spaceId: { type: objectId, required: true },
  userId: { type: objectId, required: true },
  blockedId: { type: objectId, required: true },
}, { timestamps: true });

schema.index({ spaceId: 1, userId: 1, blockedId: 1 }, { unique: true });
schema.index({ spaceId: 1, blockedId: 1, userId: 1 });

module.exports = model("CommunityBlock", schema);
