import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import express from "express";
import mongoose from "mongoose";
import { startHttp, stopHttp } from "../helpers/http.mjs";
import { startTestMongo } from "../support/mongo-fixture.mjs";
import operations from "../../src/modules/operations/routes.js";

test("direct Codex claims and resumes without workforce or executive services", async t => {
  const fixture = await startTestMongo(t);
  const client = await mongoose.mongo.MongoClient.connect(fixture.uri);
  t.after(() => client.close());
  const db = client.db(fixture.database);
  const ownerId = "a".repeat(24);
  const hostId = randomUUID();
  const instance = randomUUID();
  const token = hostId + "." + "b".repeat(64);
  const directoryId = "c".repeat(32);
  const jobs = db.collection("operations_jobs");
  await db.collection("operations_hosts").insertOne({
    _id: hostId, ownerId, instance, lastSeen: new Date(), revokedAt: null,
    profiles: ["read-only"], efforts: ["low"], digest: createHash("sha256").update(token).digest("hex"),
  });
  const app = express();
  app.use(operations.createRouter({
    db: () => db, owner: () => ownerId, enabled: () => true, executiveEnabled: false,
    authenticate(req, res, next) {
      const account = req.get("x-account");
      if (!account) return res.sendStatus(401);
      req.user = { _id: account };
      next();
    },
  }));
  const server = await startHttp(app);
  t.after(() => stopHttp(server));
  async function request(path, body, account = ownerId, status = 200) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(account ? { "x-account": account } : {}),
        ...(path.startsWith("/worker") ? { authorization: "Bearer " + token } : {}) },
      body: body && JSON.stringify(body),
    });
    const raw = await response.text();
    assert.equal(response.status, status, raw);
    return response.ok && raw ? JSON.parse(raw) : null;
  }
  const first = randomUUID();
  const second = randomUUID();
  const thread = randomUUID();
  const model = { id: "gpt-6.1-sol", name: "Fixture model", efforts: ["medium"], defaultEffort: "medium" };
  const directory = { id: directoryId, workspace: "development", directory: "C:\\Fixture\\Repo", profiles: ["read-only"] };
  await request("/worker/heartbeat", { instance, efforts: ["low"], profiles: ["read-only"],
    directDirectories: [directory], directModels: [model] });
  const [observed] = await request("/hosts");
  assert.deepEqual(observed.directDirectories, [directory]);
  assert.deepEqual(observed.directModels, [model]);
  const submission = { hostId, workspace: "development", directoryId, model: model.id, effort: "medium",
    profile: "read-only", prompt: "Check the repository.", directCodex: true };
  await request("/jobs", { ...submission, id: first }, null, 401);
  await request("/jobs", { ...submission, id: first }, "b".repeat(24), 403);
  await request("/schedule", { ...submission, id: first }, ownerId, 404);
  await request("/recurrence", { ...submission, id: first }, ownerId, 404);
  await request("/jobs", { ...submission, id: first, studioTools: true }, ownerId, 400);
  await request("/jobs", { ...submission, id: first, directoryId: "d".repeat(32) }, ownerId, 409);
  await request("/jobs", { ...submission, id: first, effort: "low" }, ownerId, 409);
  await request("/jobs", { ...submission, id: first }, ownerId, 201);
  const claimed = await request("/worker/claim", { instance });
  assert.equal(claimed._id, first);
  assert.equal(claimed.directoryId, directoryId);
  await jobs.updateOne({ _id: first }, {
    $set: { codexThreadId: thread, status: "completed" }, $unset: { activeHost: "", leaseUntil: "" },
  });
  await request("/jobs", { ...submission, id: second, parentId: first }, ownerId, 201);
  assert.equal((await request("/worker/claim", { instance })).codexThreadId, thread);
  assert.deepEqual((await request("/jobs?directCodex=true")).map(job => job._id), [second, first]);
  await request("/jobs/" + second + "/cancel", {}, ownerId, 204);
  assert.equal((await request("/worker/claim", { instance })).status, "cancelling");
});
