import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { startTestMongo, verifyTestMongo } from "../support/mongo-fixture.mjs";

const { MongoClient, ObjectId } = createRequire(import.meta.url)("mongoose").mongo;
const run = promisify(execFile);
const executable = name => process.env.SQUASH_MONGO_TOOLS
  ? join(process.env.SQUASH_MONGO_TOOLS, name + (process.platform === "win32" ? ".exe" : ""))
  : name;
const cleanup = [];
const fixture = { after: hook => cleanup.unshift(hook) };
const temp = await mkdtemp(join(tmpdir(), "squash-restore-"));
try {
  const source = await startTestMongo(fixture);
  const target = await startTestMongo(fixture);
  await verifyTestMongo(source.uri, source.pid);
  await verifyTestMongo(target.uri, target.pid);
  assert.notEqual(source.pid, target.pid);
  const sourceClient = await new MongoClient(source.uri).connect();
  cleanup.unshift(() => sourceClient.close());
  const targetClient = await new MongoClient(target.uri).connect();
  cleanup.unshift(() => targetClient.close());
  const graphs = sourceClient.db().collection("squash_work_graphs");
  const attachments = sourceClient.db().collection("squash_work_attachments");
  const id = new ObjectId();
  await graphs.insertOne({ _id: id, revision: 3, items: [{
    id: "sample-ticket", status: "done", activity: [{ type: "revalidated" }],
  }], createOperations: [{ key: "sample-identity", itemId: "sample-ticket", expiresAt: Date.now() + 60000 }] });
  await attachments.insertOne({ _id: "sample-attachment", projectId: id, content: Buffer.from("restore evidence") });
  const archive = join(temp, "squash.archive.gz");
  await run(executable("mongodump"), ["--uri=" + source.uri, "--archive=" + archive, "--gzip"],
    { windowsHide: true, timeout: 30000 });
  await run(executable("mongorestore"), ["--uri=" + target.uri.replace(target.database, ""), "--archive=" + archive, "--gzip",
    "--nsInclude=" + source.database + ".*", "--nsFrom=" + source.database + ".*", "--nsTo=" + target.database + ".*", "--stopOnError"],
    { windowsHide: true, timeout: 30000 });
  for (const name of ["squash_work_graphs", "squash_work_attachments"]) {
    const original = await sourceClient.db().collection(name).find().toArray();
    const restored = await targetClient.db().collection(name).find().toArray();
    assert.equal(restored.length, 1);
    assert.deepEqual(restored, original);
  }
  console.log("Restored two disposable Squash records to a separate MongoDB instance, including ticket history, operation metadata and attachment bytes.");
} finally {
  for (const stop of cleanup) await stop();
  await rm(temp, { recursive: true, force: true });
}
