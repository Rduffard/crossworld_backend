const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const mongoose = require("mongoose");
const { DB_URI } = require("../src/config/env");
const { projectWork, validateGraph } = require("../src/modules/squash/work/graph");

async function run() {
  const [projectId, previousGraph, mode, backupPath] = process.argv.slice(2);
  assert.match(projectId, /^[a-f0-9]{24}$/);
  assert.ok(previousGraph, "Provide the prior deployed graph module");
  if (mode) assert.ok(mode === "--apply" && backupPath, "Apply requires a new backup file path");
  const legacyProjectWork = require(resolve(previousGraph)).projectWork;
  await mongoose.connect(DB_URI);
  const db = mongoose.connection.db;
  const id = new mongoose.Types.ObjectId(projectId);
  const graphs = db.collection("squash_work_graphs");
  const graph = await graphs.findOne({ _id: id });
  assert.ok(graph, "Project work graph is missing");
  assert.equal(await db.collection("squash_bugs").countDocuments(), 0, "Separate defect records require a migration plan");
  const before = legacyProjectWork(graph.items, graph.policy);
  const old = new Map(before.items.map(item => [item.id, item]));
  const counts = {};
  const at = new Date().toISOString();
  const items = graph.items.map(item => {
    const { workflow, claim, qaBugId, ...ticket } = item;
    void claim;
    assert.ok(!qaBugId && !workflow?.defectId, "Unexpected legacy defect relationship");
    if (!workflow) return ticket;
    counts[workflow.kind] = (counts[workflow.kind] || 0) + 1;
    const projected = old.get(item.id);
    const status = projected.complete ? "done" : item.status === "done" ? "review" : item.status;
    const discipline = workflow.kind === "qa" ? "qa" : "engineering";
    return {
      ...ticket, status, discipline, version: item.version + 1,
      activity: [...item.activity, { type: "architecture_migrated", at,
        ...(status !== item.status && { changes: { status: { from: item.status, to: status } } }) }],
    };
  });
  validateGraph(items);
  const after = projectWork(items);
  assert.deepEqual(after.progress, before.progress, "Project rollup changed");
  for (const projected of after.items) {
    const previous = old.get(projected.id);
    assert.equal(projected.complete, previous.complete, "Effective completion changed for #" + projected.number);
    if (["release", "milestone", "epic", "sprint"].includes(projected.type)) {
      assert.deepEqual(projected.progress, previous.progress, "Planning rollup changed for #" + projected.number);
    }
  }
  for (const [index, migrated] of items.entries()) {
    const { workflow, claim, qaBugId, status, version, activity, ...unchanged } = graph.items[index];
    void claim;
    void qaBugId;
    const { status: nextStatus, version: nextVersion, activity: nextActivity, ...remaining } = migrated;
    if (workflow && !Object.hasOwn(unchanged, "discipline")) delete remaining.discipline;
    assert.deepEqual(remaining, unchanged);
    assert.deepEqual(nextActivity.slice(0, activity.length), activity);
    assert.equal(nextVersion, version + (workflow ? 1 : 0));
    if (!workflow) assert.equal(nextStatus, status);
  }
  const changes = graph.items.filter(item => item.workflow || Object.hasOwn(item, "claim") || Object.hasOwn(item, "qaBugId")).length;
  const summary = { projectId, revision: graph.revision, tickets: items.length, converted: counts, changes,
    statusesReconciled: items.filter((item, index) => item.status !== graph.items[index].status).length,
    activityPreserved: graph.items.reduce((total, item) => total + item.activity.length, 0),
    commentsPreserved: graph.items.reduce((total, item) => total + item.comments.length, 0),
    attachmentsPreserved: graph.items.reduce((total, item) => total + item.attachments.length, 0),
    verificationMethods: items.flatMap(item => item.activity).filter(entry => entry.type === "verification_recorded")
      .reduce((counts, entry) => ({ ...counts, [entry.method]: (counts[entry.method] || 0) + 1 }), {}),
    progress: after.progress,
    planning: after.items.filter(item => ["release", "milestone"].includes(item.type)).map(item => ({ number: item.number, title: item.title, ...item.progress })),
  };
  console.log(JSON.stringify(summary, null, 2));
  if (mode !== "--apply" || (!changes && !graph.policy && !graph.workflowTemplates)) return;

  const bson = mongoose.mongo.BSON;
  const backup = bson.serialize(graph);
  assert.deepEqual(bson.deserialize(backup), graph, "Backup failed BSON round trip");
  fs.writeFileSync(backupPath, backup, { flag: "wx", mode: 0o600, flush: true });
  const written = await graphs.updateOne({ _id: id, revision: graph.revision },
    { $set: { items }, $unset: { workflowTemplates: "", policy: "" }, $inc: { revision: 1 } },
    { writeConcern: { w: "majority" } });
  assert.equal(written.modifiedCount, 1, "Work graph changed since validation; no migration applied");
  const persisted = await graphs.findOne({ _id: id });
  assert.equal(persisted.revision, graph.revision + 1);
  assert.deepEqual(persisted.items, items);
  assert.deepEqual(persisted.policyHistory, graph.policyHistory);
  assert.deepEqual(persisted.createOperations, graph.createOperations);
  assert.ok(!persisted.policy && !persisted.workflowTemplates);
  console.log("Verified persisted revision " + persisted.revision);
}

run().catch(error => { console.error(error.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
