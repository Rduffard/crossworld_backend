import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { startTestMongo } from "../support/mongo-fixture.mjs";

const require = createRequire(import.meta.url);
const { MongoClient, ObjectId, BSON } = require("mongoose").mongo;
const migration = fileURLToPath(new URL("../../src/modules/squash/migrate-consolidation.cjs", import.meta.url));
const slugMigration = fileURLToPath(new URL("../../src/modules/squash/migrate-project-slugs.cjs", import.meta.url));

test("Consolidation migrates the ticket graph and published snapshot atomically and restores both", async t => {
  const { uri } = await startTestMongo(t);
  const client = await new MongoClient(uri).connect();
  const db = client.db();
  const resources = await mkdtemp(join(tmpdir(), "squash-consolidation-test-"));
  t.after(() => client.close());
  t.after(() => rm(resources, { recursive: true, force: true }));
  const execute = (...args) => promisify(execFile)(process.execPath, [migration, ...args], {
    env: { ...process.env, DB_URI: uri, NODE_ENV: "test" },
    timeout: 20000,
    windowsHide: true,
  });
  const run = async (...args) => JSON.parse((await execute(...args)).stdout.trim());
  const backup = join(resources, "prior-work.ejson");
  const projectId = new ObjectId();
  const actorId = new ObjectId().toString();
  const createdAt = "2026-12-01T14:00:00.000Z";
  function ticket(number, type, fields = {}) {
    return {
      id: randomUUID(), number, type, title: "Ticket " + number, status: "ready", priority: "medium",
      parentId: null, sprintId: null, prerequisiteIds: [], criteria: [], comments: [], attachments: [],
      version: 2, createdAt, updatedAt: createdAt, activity: [{ actorId, type: "created", at: createdAt }],
      ...fields,
    };
  }
  const milestone = ticket(1, "milestone");
  const release = ticket(2, "release", { parentId: milestone.id });
  const objective = ticket(3, "epic", { parentId: release.id });
  const parent = ticket(4, "story", {
    parentId: objective.id, qaBugId: null,
    activity: [{ actorId, type: "updated", at: createdAt, changes: { type: { from: "task", to: "story" } } }],
  });
  const child = ticket(5, "task", { parentId: parent.id, status: "done", criteria: [{ text: "Checked", done: true }] });
  const attachment = { id: randomUUID(), name: "verification.txt", size: 8, authorId: actorId, createdAt };
  const bug = ticket(6, "bug", {
    parentId: parent.id, status: "done", prerequisiteIds: [child.id],
    comments: [{ id: randomUUID(), text: "Completed retest", authorId: actorId, createdAt }],
    attachments: [attachment],
    activity: [{ actorId, type: "verification_recorded", at: createdAt, method: "independent_qa", evidence: "Passed" }],
  });
  const graphs = db.collection("squash_work_graphs");
  const projects = db.collection("squash_projects");
  const attachments = db.collection("squash_work_attachments");
  const oldGraph = {
    _id: projectId, revision: 6, items: [milestone, release, objective, parent, child, bug],
    policyHistory: [{ at: createdAt, type: "obsolete policy" }],
    createOperations: [{ key: randomUUID(), actorId, itemId: child.id, expiresAt: Date.now() + 300000 }],
  };
  const oldProject = {
    _id: projectId, accessRevision: 3, visibility: "public", publicSummary: "Published delivery",
    publicDemo: {
      publishedAt: new Date(createdAt),
      itemIds: [objective.id, parent.id],
      items: [objective, parent].map(({ number, title, type, status, priority }) =>
        ({ number, title, type, status, priority, parentNumber: number === 4 ? 3 : null })),
    },
  };
  await graphs.insertOne(oldGraph);
  await projects.insertOne(oldProject);
  await attachments.insertOne({ _id: attachment.id, projectId, itemId: bug.id, content: Buffer.from("evidence") });

  assert.deepEqual(await run(), { mode: "inspect", graphs: 1, publicDemos: 1 });
  assert.deepEqual(await graphs.findOne({ _id: projectId }), oldGraph);
  assert.deepEqual(await run("--apply", backup), { mode: "--apply", graphs: 1, publicDemos: 1 });
  const migrated = await graphs.findOne({ _id: projectId });
  const { policyHistory, ...expectedGraph } = oldGraph;
  void policyHistory;
  assert.deepEqual(migrated, {
    ...expectedGraph, revision: 7, items: oldGraph.items.map(({ sprintId, qaBugId, ...item }) => {
      void sprintId;
      void qaBugId;
      return { ...item, type: { epic: "objective", story: "task" }[item.type] || item.type };
    }),
  });
  const migratedProject = await projects.findOne({ _id: projectId });
  assert.deepEqual(migratedProject, {
    ...oldProject, accessRevision: 4, publicDemo: {
      ...oldProject.publicDemo, items: oldProject.publicDemo.items.map((item, index) =>
        ({ ...item, type: index === 0 ? "objective" : "task" })),
    },
  });
  assert.equal((await attachments.findOne({ _id: attachment.id })).content.value().toString(), "evidence");
  const snapshot = BSON.EJSON.parse(await readFile(backup, "utf8"));
  assert.deepEqual(snapshot.changes[0].before.items, oldGraph.items);
  assert.deepEqual(await run("--apply", backup), { mode: "--apply", graphs: 0, publicDemos: 0 });

  await projects.updateOne({ _id: projectId }, { $inc: { accessRevision: 1 } });
  await assert.rejects(execute("--rollback", backup), error => error.stderr.includes("Stored state changed"));
  assert.deepEqual(await graphs.findOne({ _id: projectId }), migrated);
  await projects.updateOne({ _id: projectId }, { $set: { accessRevision: 4 } });
  assert.deepEqual(await run("--rollback", backup), { mode: "--rollback", graphs: 1, publicDemos: 1 });
  assert.deepEqual(await graphs.findOne({ _id: projectId }), oldGraph);
  assert.deepEqual(await projects.findOne({ _id: projectId }), oldProject);
  await run("--rollback", backup);

  await graphs.updateOne({ _id: projectId, "items.id": child.id }, { $set: { "items.$.sprintId": randomUUID() } });
  await assert.rejects(execute("--apply", join(resources, "unexpected.ejson")),
    error => error.stderr.includes("remove an existing sprint membership"));
  assert.equal((await graphs.findOne({ _id: projectId })).revision, 6);
});

test("Project slug backfill is collision-safe, preserves project data, and can roll back", async t => {
  const { uri } = await startTestMongo(t);
  const client = await new MongoClient(uri).connect();
  const projects = client.db().collection("squash_projects");
  const resources = await mkdtemp(join(tmpdir(), "squash-slug-test-"));
  t.after(() => client.close());
  t.after(() => rm(resources, { recursive: true, force: true }));
  const execute = (...args) => promisify(execFile)(process.execPath, [slugMigration, ...args], {
    env: { ...process.env, DB_URI: uri, NODE_ENV: "test" }, timeout: 20000, windowsHide: true,
  });
  const run = async (...args) => JSON.parse((await execute(...args)).stdout.trim());
  const backup = join(resources, "prior-slugs.ejson");
  const owner = new ObjectId();
  const starting = [
    { _id: new ObjectId(), name: "Squäsh", owner, members: [owner] },
    { _id: new ObjectId(), name: "Squash", owner, members: [owner], archivedAt: new Date() },
    { _id: new ObjectId(), name: "Already named", owner, members: [owner], slug: "squash-2" },
  ];
  const readProjects = () => projects.find().sort({ _id: 1 }).toArray();
  await projects.insertMany(starting);
  assert.deepEqual(await run(), { mode: "inspect", projects: 2 });
  assert.deepEqual(await readProjects(), starting);
  assert.deepEqual(await run("--apply", backup), { mode: "--apply", projects: 2 });
  const migrated = starting.map((project, index) => ({ ...project, slug: ["squash", "squash-3", "squash-2"][index] }));
  assert.deepEqual(await readProjects(), migrated);
  assert.deepEqual(await run("--apply", backup), { mode: "--apply", projects: 0 });
  const snapshot = BSON.EJSON.parse(await readFile(backup, "utf8"));
  assert.deepEqual(snapshot.changes, [{ id: starting[0]._id, slug: "squash" }, { id: starting[1]._id, slug: "squash-3" }]);

  await projects.updateOne({ _id: starting[1]._id }, { $set: { slug: "owner-edited" } });
  await assert.rejects(execute("--rollback", backup), error => error.stderr.includes("Project slug changed"));
  assert.equal((await projects.findOne({ _id: starting[0]._id })).slug, "squash");
  await projects.updateOne({ _id: starting[1]._id }, { $set: { slug: "squash-3" } });
  assert.deepEqual(await run("--rollback", backup), { mode: "--rollback", projects: 2 });
  assert.deepEqual(await readProjects(), starting);
});
