import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { startHttp, stopHttp } from "../helpers/http.mjs";
import { startTestMongo } from "../support/mongo-fixture.mjs";

const require = createRequire(import.meta.url);

test("Squash work persists with membership, graph integrity, history and existing QA", async t => {
  const { uri } = await startTestMongo(t);
  const mongoose = require("mongoose");
  const express = require("express");
  const jwt = require("jsonwebtoken");
  const { JWT_SECRET } = require("../../src/config/env");
  const User = require("../../src/modules/users/model");
  await mongoose.connect(uri);
  const app = express();
  app.use(express.json());
  app.use("/squash", require("../../src/modules/squash/routes"));
  app.use(require("../../src/core/middleware/errorHandler"));
  let server = await startHttp(app);
  t.after(async () => {
    await stopHttp(server);
    await mongoose.disconnect();
  });

  const [owner, member, outsider] = await User.create(
    ["owner", "member", "outsider"].map(name => ({ name, email: name + "@example.com", password: "test-password" })),
  );
  const auth = user => "Bearer " + jwt.sign({ _id: user._id }, JWT_SECRET);
  async function request(path, { user = owner, method = "GET", body, status = 200, raw = false } = {}) {
    const multipart = body instanceof FormData;
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/squash" + path, {
      method,
      headers: {
        ...(user ? { Authorization: auth(user) } : {}),
        ...(body && !multipart ? { "Content-Type": "application/json" } : {}),
      },
      body: body && !multipart ? JSON.stringify(body) : body,
    });
    assert.equal(response.status, status, method + " " + path + ": " + await response.clone().text());
    return raw ? response : response.json();
  }

  const project = await request("/projects", { method: "POST", body: { name: "Delivery project" }, status: 201 });
  const root = "/projects/" + project._id + "/work";
  await request(root, { user: null, status: 401 });
  await request(root, { user: outsider, status: 404 });
  await request(root + "/members", { method: "POST", body: { email: member.email } });
  assert.equal((await request("/projects", { user: member }))[0]._id, project._id);
  const add = (body, options) => request(root, { method: "POST", body, status: 201, ...options });
  const edit = (item, body, options) => request(root + "/" + item.id, {
    method: "PATCH", body: { ...body, version: item.version }, ...options,
  });

  const milestone = await add({ title: "Foundation", type: "milestone" });
  const release = await add({ title: "First release", type: "release", parentId: milestone.id });
  const epic = await add({ title: "Work management", type: "epic", parentId: release.id });
  const story = await add({ title: "A shared board", type: "story", parentId: epic.id });
  const sprint = await add({ title: "Sprint one", type: "sprint", startDate: "2026-11-30", dueDate: "2026-12-14" });
  const first = await add({ title: "Backend", parentId: story.id, assigneeId: String(member._id), sprintId: sprint.id });
  const leaf = await add({ title: "Store task data", type: "subtask", parentId: first.id });
  const second = await add({
    title: "Frontend", parentId: story.id, prerequisiteIds: [first.id], status: "ready",
    labels: ["delivery"], estimate: 2.5, criteria: [{ text: "Works on mobile", done: false }],
  }, { user: member });
  await edit(first, { prerequisiteIds: [second.id] }, { status: 400 });
  await edit(leaf, { prerequisiteIds: [story.id] }, { status: 400 });
  await edit(second, { parentId: sprint.id }, { status: 400 });
  await edit(second, { assigneeId: String(outsider._id) }, { status: 400 });
  await edit(second, { dueDate: "2026-02-30" }, { status: 400 });
  const initial = await request(root, { user: member });
  assert.equal(initial.items.find(item => item.id === second.id).readyToStart, false);
  assert.deepEqual(initial.items.find(item => item.id === second.id).waitingOn, [first.id]);
  assert.deepEqual(initial.progress, { done: 0, total: 2 });
  await edit(leaf, { status: "done" });
  await edit(leaf, { title: "Stale edit" }, { status: 409 });
  const after = await request(root, { user: member });
  assert.equal(after.items.find(item => item.id === second.id).readyToStart, true);
  assert.deepEqual(after.items.find(item => item.id === milestone.id).progress, { done: 1, total: 2 });

  const peerA = await add({ title: "Concurrent A" });
  const peerB = await add({ title: "Concurrent B" });
  const race = await Promise.allSettled([
    edit(peerA, { prerequisiteIds: [peerB.id] }),
    edit(peerB, { prerequisiteIds: [peerA.id] }),
  ]);
  assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
  assert.match(race.find(result => result.status === "rejected").reason.message, /Circular prerequisites/);

  const defect = await request("/bugs", {
    method: "POST", body: { projectId: project._id, title: "Legacy QA defect" }, status: 201,
  });
  const bug = await add({ title: "Plan the repair", type: "bug", qaBugId: defect._id });
  const quality = await request("/bugs/" + defect._id + "/quality");
  assert.equal(typeof quality, "object");
  await request(root + "/" + second.id + "/comments", { method: "POST", body: { text: "Reviewed the board" }, status: 201, user: member });
  const form = new FormData();
  form.append("file", new Blob(["reference data"]), "reference.txt");
  const file = await request(root + "/" + bug.id + "/attachments", { method: "POST", body: form, status: 201 });
  const fileUrl = root + "/" + bug.id + "/attachments/" + file.id;
  await request(fileUrl, { user: outsider, status: 404 });
  await stopHttp(server);
  await mongoose.disconnect();
  await mongoose.connect(uri);
  server = await startHttp(app);
  const download = await request(fileUrl, { user: member, raw: true });
  assert.match(download.headers.get("content-disposition"), /^attachment/);
  assert.equal(await download.text(), "reference data");
  const detail = await request(root + "/" + second.id, { user: member });
  assert.equal(detail.comments[0].text, "Reviewed the board");
  assert.deepEqual(detail.activity.map(event => event.type), ["created", "commented"]);
  assert.equal((await request("/bugs?projectId=" + project._id))[0]._id, defect._id);
});
