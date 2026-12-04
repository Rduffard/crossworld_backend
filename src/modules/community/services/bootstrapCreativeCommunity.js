const CommunitySpace = require("../models/CommunitySpace");
const CommunityMembership = require("../models/CommunityMembership");
const CommunityCategory = require("../models/CommunityCategory");
const CommunityChannel = require("../models/CommunityChannel");
const User = require("../../users/model");

const categoryNames = [
  "General Discussion", "Announcements", "Engineering", "Squash", "Sanguine Archipelago",
  "Loom", "Music", "Writing", "Feedback and Suggestions", "Off Topic",
];
const channelNames = ["Lobby", "Engineering", "Squash", "Sanguine Archipelago", "Loom", "Music", "Writing"];
const creativeCommunitySlug = "crossworld-creative";
const slugOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const upsert = (Model, filter, values) => Model.updateOne(filter, { $setOnInsert: values }, { upsert: true });

async function bootstrapCreativeCommunity(ownerId = process.env.CROSSWORLD_OWNER_ID) {
  if (!/^[a-f0-9]{24}$/i.test(ownerId || "") || !await User.exists({ _id: ownerId })) return null;
  await Promise.all([CommunitySpace.init(), CommunityMembership.init(), CommunityCategory.init(), CommunityChannel.init()]);
  const slug = creativeCommunitySlug;
  await upsert(CommunitySpace, { slug }, {
    name: "Crossworld Creative",
    description: "A gathering place for Crossworld’s games, software, music and writing.",
    slug, visibility: "public", joinMode: "open", owner: ownerId, creativeSeedVersion: 0,
  }).catch((error) => {
    if (error.code !== 11000) throw error;
  });
  const space = await CommunitySpace.findOne({ slug }).select("+creativeSeedVersion").lean();
  if (space?.creativeSeedVersion !== 0 || String(space.owner) !== ownerId.toLowerCase()) return space?._id || null;

  await upsert(CommunityMembership, { spaceId: space._id, userId: ownerId }, { role: "owner", status: "active" });
  for (const [Model, names] of [[CommunityCategory, categoryNames], [CommunityChannel, channelNames]]) {
    await Model.bulkWrite(names.map((name, position) => ({
      updateOne: {
        filter: { spaceId: space._id, slug: slugOf(name) },
        update: { $setOnInsert: {
          name, position, ...(Model === CommunityCategory && { announcements: name === "Announcements" }),
        } },
        upsert: true,
      },
    })));
  }
  await CommunitySpace.updateOne({ _id: space._id, creativeSeedVersion: 0 }, { $set: { creativeSeedVersion: 1 } });
  return space._id;
}

module.exports = { bootstrapCreativeCommunity, creativeCommunitySlug };
