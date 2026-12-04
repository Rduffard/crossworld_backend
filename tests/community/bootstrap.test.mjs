import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { startTestMongo } from "../support/mongo-fixture.mjs";

const require = createRequire(import.meta.url);
const mongoose = require("mongoose");
const User = require("../../src/modules/users/model");
const Space = require("../../src/modules/community/models/CommunitySpace");
const Membership = require("../../src/modules/community/models/CommunityMembership");
const Category = require("../../src/modules/community/models/CommunityCategory");
const Channel = require("../../src/modules/community/models/CommunityChannel");
const { bootstrapCreativeCommunity } = require("../../src/modules/community/services/bootstrapCreativeCommunity");

test("Creative seed adds only verified defaults and preserves subsequent community administration", async (t) => {
  const fixture = await startTestMongo(t);
  await mongoose.connect(fixture.uri);
  t.after(async () => mongoose.disconnect());

  const missingOwner = new mongoose.Types.ObjectId();
  assert.equal(await bootstrapCreativeCommunity(String(missingOwner)), null);
  assert.equal(await Space.countDocuments({}), 0);

  const [owner, other] = await User.create([
    { name: "Fixture Owner", email: "community-owner@example.test", password: "fixture" },
    { name: "Another Owner", email: "another-owner@example.test", password: "fixture" },
  ]);
  const seededId = await bootstrapCreativeCommunity(String(owner._id));
  const space = await Space.findById(seededId).lean();
  assert.equal(space.slug, "crossworld-creative");
  assert.equal(space.visibility, "public");
  assert.equal(space.joinMode, "open");
  assert.equal(String(space.owner), String(owner._id));
  assert.equal(await Membership.countDocuments({ spaceId: seededId, userId: owner._id, role: "owner", status: "active" }), 1);
  assert.equal(await Category.countDocuments({ spaceId: seededId }), 10);
  assert.equal(await Channel.countDocuments({ spaceId: seededId }), 7);

  const announcements = await Category.findOne({ spaceId: seededId, slug: "announcements" });
  assert.equal(announcements.announcements, true);
  await Category.updateOne({ _id: announcements._id }, { $set: { name: "Creative news", position: 42, archived: true } });
  await Channel.updateOne({ spaceId: seededId, slug: "lobby" }, { $set: { name: "Workshop", position: 50, archived: true } });
  await Space.updateOne({ _id: seededId }, { $set: { description: "Administrator’s note" } });
  assert.equal(String(await bootstrapCreativeCommunity(String(owner._id))), String(seededId));
  assert.equal(await Category.countDocuments({ spaceId: seededId }), 10);
  assert.equal(await Channel.countDocuments({ spaceId: seededId }), 7);
  assert.equal(await Category.countDocuments({ _id: announcements._id, name: "Creative news", position: 42, archived: true }), 1);
  assert.equal(await Channel.countDocuments({ spaceId: seededId, slug: "lobby", name: "Workshop", position: 50, archived: true }), 1);
  assert.equal(await Space.countDocuments({ _id: seededId, description: "Administrator’s note" }), 1);

  await Space.updateOne({ _id: seededId }, { $set: { slug: "renamed-creative" } });
  const reserved = await Space.create({ name: "Private group", slug: "crossworld-creative", owner: other._id, visibility: "private" });
  assert.equal(String(await bootstrapCreativeCommunity(String(owner._id))), String(reserved._id));
  assert.equal(await Space.countDocuments({ _id: reserved._id, owner: other._id, visibility: "private" }), 1);
  assert.equal(await Category.countDocuments({ spaceId: reserved._id }) + await Channel.countDocuments({ spaceId: reserved._id }), 0);
});
