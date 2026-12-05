const assert = require("node:assert/strict");
const { readFile, writeFile } = require("node:fs/promises");
const mongoose = require("mongoose");
const { DB_URI } = require("../../config/env");
const Project = require("./projects/model");
const { maxSlugLength, slugPattern, slugFromName, withSuffix } = require("./projects/slug");

async function snapshotFor(db, session) {
  const projects = await db.collection("squash_projects").find({}, {
    session, projection: { name: 1, slug: 1 },
  }).sort({ _id: 1 }).toArray();
  const taken = new Set();
  for (const project of projects) {
    if (!Object.hasOwn(project, "slug")) continue;
    assert.ok(typeof project.slug === "string" && project.slug.length <= maxSlugLength &&
      slugPattern.test(project.slug) && !taken.has(project.slug), "Existing project slug is invalid or duplicated");
    taken.add(project.slug);
  }
  const projectsWithoutSlugs = projects.filter(project => !Object.hasOwn(project, "slug"));
  const changes = projectsWithoutSlugs.map(project => {
    const base = slugFromName(project.name);
    let slug = base;
    for (let suffix = 2; taken.has(slug); suffix += 1) slug = withSuffix(base, suffix);
    taken.add(slug);
    return { id: project._id, slug };
  });
  return { version: 1, database: db.databaseName, changes };
}

async function apply(db, session, { changes }, rollback) {
  const projects = db.collection("squash_projects");
  for (const { id, slug } of changes) {
    const current = await projects.findOne({ _id: id }, { session, projection: { slug: 1 } });
    assert.ok(current, "A migration project is missing");
    if (current.slug === (rollback ? undefined : slug)) continue;
    const result = await projects.updateOne(
      { _id: id, slug: rollback ? slug : { $exists: false } },
      rollback ? { $unset: { slug: "" } } : { $set: { slug } },
      { session },
    );
    assert.equal(result.modifiedCount, 1, "Project slug changed since the migration snapshot");
  }
}

async function run() {
  const [mode, backupPath, ...rest] = process.argv.slice(2);
  assert.ok(!rest.length && (mode === undefined || ["--apply", "--rollback"].includes(mode) && backupPath),
    "Usage: node migrate-project-slugs.cjs [--apply backup-path | --rollback backup-path]");
  await mongoose.connect(DB_URI, { autoIndex: false });
  if (mode === "--apply") await Project.createIndexes();
  const db = mongoose.connection.db;
  const { EJSON } = mongoose.mongo.BSON;
  let snapshot;
  if (mode === "--rollback") {
    snapshot = EJSON.parse(await readFile(backupPath, "utf8"));
    assert.ok(snapshot.version === 1 && snapshot.database === db.databaseName && Array.isArray(snapshot.changes),
      "The backup does not belong to this migration and database");
  }
  await mongoose.connection.transaction(async session => {
    if (mode !== "--rollback") {
      const current = await snapshotFor(db, session);
      if (snapshot) assert.deepEqual(current, snapshot, "Migration input changed during retry");
      else if (mode === "--apply" && current.changes.length) {
        await writeFile(backupPath, EJSON.stringify(current), { flag: "wx", mode: 0o600, flush: true });
      }
      snapshot = current;
    }
    if (mode) await apply(db, session, snapshot, mode === "--rollback");
  }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
  console.log(JSON.stringify({ mode: mode || "inspect", projects: snapshot.changes.length }));
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
