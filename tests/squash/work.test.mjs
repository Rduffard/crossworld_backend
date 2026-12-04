import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { startHttp, stopHttp } from "../helpers/http.mjs";
import { startTestMongo } from "../support/mongo-fixture.mjs";

const require = createRequire(import.meta.url);

test("Squash work persists with membership, graph integrity, history and existing QA", async t => {
  const { uri, pid } = await startTestMongo(t);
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
  async function request(path, { user = owner, method = "GET", body, status = 200, raw = false, headers = {} } = {}) {
    const multipart = body instanceof FormData;
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/squash" + path, {
      method,
      headers: {
        ...headers,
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

  await t.test("B01 rejects Done while a prerequisite is incomplete", async () => {
    const prerequisite = await add({ title: "Unfinished prerequisite" });
    const dependent = await add({ title: "Blocked dependent", prerequisiteIds: [prerequisite.id] });
    const rejected = await edit(dependent, { status: "done" }, { status: 409 });
    assert.match(rejected.message, /Unfinished prerequisite/);
    await add({ title: "Blocked initial Done", status: "done", prerequisiteIds: [prerequisite.id] }, { status: 409 });
    assert.equal((await request(root + "/" + dependent.id)).status, "backlog");
    const completed = await edit(prerequisite, { status: "done" });
    const done = await edit(dependent, { status: "done" });
    const downstream = await add({ title: "Downstream", status: "done", prerequisiteIds: [done.id] });
    const reopened = await edit(completed, { status: "backlog" });
    const detail = id => request(root + "/" + id);
    const historical = await detail(done.id);
    assert.equal(historical.status, "done");
    assert.equal(historical.complete, false);
    assert.deepEqual(historical.revalidationIds, [prerequisite.id]);
    assert.deepEqual((await detail(downstream.id)).revalidationIds, [dependent.id]);
    await edit(historical, { revalidate: true }, { status: 409 });
    await edit(reopened, { status: "done" });
    assert.equal((await detail(done.id)).complete, false);
    await edit(historical, { revalidate: true });
    const verified = await detail(done.id);
    assert.equal(verified.complete, true);
    assert.deepEqual(verified.activity.map(entry => entry.type), ["created", "updated", "revalidation_required", "revalidated"]);
    assert.equal((await detail(downstream.id)).complete, false);
    await edit(await detail(downstream.id), { revalidate: true });
    assert.equal((await detail(downstream.id)).complete, true);
  });

  await t.test("B01 rolls up inherited prerequisites and deduplicates sprint work", async () => {
    const gate = await add({ title: "Inherited gate" });
    const iteration = await add({ title: "Sprint scope", type: "sprint" });
    const container = await add({ title: "Release scope", type: "release", prerequisiteIds: [gate.id], sprintId: iteration.id });
    const nested = await add({ title: "Nested story", type: "story", parentId: container.id });
    const task = await add({ title: "Nested task", parentId: nested.id, sprintId: iteration.id });
    const empty = await add({ title: "Empty planning", type: "epic", parentId: container.id });
    await edit(task, { status: "done" }, { status: 409 });
    await edit(gate, { status: "done" });
    await edit(task, { status: "done" });
    const detail = id => request(root + "/" + id);
    assert.equal((await detail(empty.id)).complete, false);
    assert.deepEqual((await detail(empty.id)).progress, { done: 0, total: 0 });
    assert.equal((await detail(container.id)).complete, true);
    assert.deepEqual((await detail(iteration.id)).progress, { done: 1, total: 1 });

    const { Graph } = require("../../src/modules/squash/work/model");
    const history = await add({ title: "Legacy Done with blocked dependency", prerequisiteIds: [peerA.id] });
    await Graph.updateOne({ _id: project._id, "items.id": history.id }, { $set: { "items.$.status": "done" } });
    const legacy = await detail(history.id);
    assert.equal(legacy.status, "done");
    assert.deepEqual(legacy.revalidationIds, [peerA.id]);
    assert.equal(legacy.complete, false);
    assert.equal(legacy.activity.length, 1);
  });

  await t.test("B02 concurrent replay creates only one ticket", async () => {
    const operation = { headers: { "Idempotency-Key": randomUUID() } };
    const payload = { title: "Retry the same operation" };
    const [first, second] = await Promise.all([add(payload, operation), add(payload, operation)]);
    assert.equal(first.id, second.id);
    assert.equal((await request(root)).items.filter(item => item.title === payload.title).length, 1);
    await stopHttp(server);
    await mongoose.disconnect();
    await mongoose.connect(uri);
    server = await startHttp(app);
    assert.equal((await add(payload, operation)).id, first.id);
    await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./restart-probe.mjs", import.meta.url))], {
      timeout: 20000,
      windowsHide: true,
      env: { ...process.env, SQUASH_REPLAY_FIXTURE: JSON.stringify({
        uri, pid, root, actorId: String(owner._id), key: operation.headers["Idempotency-Key"], payload, itemId: first.id,
      }) },
    });
    await add({ title: "Conflicting payload" }, { ...operation, status: 409 });
    assert.notEqual((await add(payload, { headers: { "Idempotency-Key": randomUUID() } })).id, first.id);
    assert.notEqual((await add(payload, { ...operation, user: member })).id, first.id);
    await add(payload, { ...operation, user: outsider, status: 404 });
    const other = await request("/projects", { method: "POST", body: { name: "Isolation project" }, status: 201 });
    const isolated = await request("/projects/" + other._id + "/work", {
      ...operation, method: "POST", body: payload, status: 201,
    });
    assert.notEqual(isolated.id, first.id);

    const failed = { headers: { "Idempotency-Key": randomUUID() } };
    await add({ title: "Failed first", parentId: randomUUID() }, { ...failed, status: 400 });
    assert.equal((await add({ title: "Retry after failed validation" }, failed)).title, "Retry after failed validation");

    const { Graph } = require("../../src/modules/squash/work/model");
    const graph = await Graph.findById(project._id).lean();
    const saved = graph.createOperations.find(entry => entry.itemId === first.id);
    assert.equal(saved.expiresAt - Date.parse(first.createdAt), 168 * 60 * 60 * 1000);
    const realNow = Date.now;
    try {
      Date.now = () => saved.expiresAt - 1;
      assert.equal((await add(payload, operation)).id, first.id);
      Date.now = () => saved.expiresAt;
      assert.notEqual((await add(payload, operation)).id, first.id);
    } finally {
      Date.now = realNow;
    }
    assert.equal((await request(root + "/" + first.id)).id, first.id);
  });
  await t.test("Configured verification is permissioned, versioned, and drives acceptance and rollups", async () => {
    async function fixture(verification, acceptance, role) {
      const created = await request("/projects", { method: "POST", body: { name: "Policy fixture" }, status: 201 });
      const base = "/projects/" + created._id;
      const work = base + "/work";
      const policy = base + "/verification-policy";
      if (role) await request(base + "/members", { method: "POST", body: { email: member.email, role } });
      else assert.equal((await request(policy)).policy.revision, 0);
      const settings = { verification, acceptance, revision: 0 };
      if (role) await request(policy, { method: "PATCH", body: settings, user: member, status: 403 });
      await request(policy, { method: "PATCH", body: settings, user: outsider, status: 404 });
      assert.equal((await request(policy, { method: "PATCH", body: settings })).revision, 1);
      assert.equal((await request(policy)).history[0].actorId, String(owner._id));
      const make = (data, status = 201) => request(work, { method: "POST", body: data, status });
      const post = (item, action, body, options) => request(work + "/" + item.id + "/" + action, {
        method: "POST", body: { version: item.version, ...body }, ...options,
      });
      const get = item => request(work + "/" + item.id);
      return { base, work, policy, make, post, get };
    }

    const evidence = (result = "pass") => ({
      operationId: randomUUID(), testedRevision: "fixture-revision", functionalResult: result,
      evidence: "Manual functional fixture check", automatedEvidence: "Fixture regression passed",
      results: [{ result, evidence: "Observed fixture result" }],
    });
    const criterion = [{ text: "The functional check passes", done: false }];
    const solo = await fixture("self_permitted", "automatic");
    const release = await solo.make({ title: "Release", type: "release" });
    const start = await solo.make({ title: "First check", status: "review", parentId: release.id, criteria: criterion });
    const next = await solo.make({ title: "Dependent check", status: "review", parentId: release.id, criteria: criterion, prerequisiteIds: [start.id] });
    await solo.make({ title: "Bypass", status: "done" }, 409);
    await request(solo.work + "/" + start.id, {
      method: "PATCH", body: { version: start.version, status: "done" }, status: 409,
    });
    const pending = await solo.post(next, "verification", evidence());
    assert.equal(pending.status, "review");
    const failed = await solo.post(start, "verification", evidence("fail"));
    assert.equal(failed.status, "review");
    assert.equal((await solo.get(start)).verification.outcome, "fail");
    const passing = evidence();
    const completions = await Promise.all([
      solo.post(failed, "verification", passing),
      solo.post(failed, "verification", passing),
    ]);
    assert.ok(completions.every(item => item.status === "done"));
    const accepted = await solo.get(start);
    assert.equal(accepted.activity.filter(entry => entry.type === "accepted").length, 1);
    assert.equal(accepted.verification.actorId, String(owner._id));
    assert.equal(accepted.verification.method, "self_verification");
    assert.deepEqual((await solo.get(release)).progress, { done: 2, total: 2 });
    assert.equal((await solo.get(next)).status, "done");
    await request(solo.work + "/" + start.id, { method: "PATCH", body: { version: accepted.version, status: "in_progress" } });
    assert.equal((await solo.get(next)).complete, false);

    const collaborative = await fixture("self_permitted", "automatic", "worker");
    const work = await collaborative.make({
      title: "Assigned worker check", assigneeId: String(member._id), status: "review", criteria: criterion,
    });
    assert.equal((await collaborative.post(work, "verification", evidence(), { user: member })).status, "done");
    await request(collaborative.work + "/" + start.id, { user: member, status: 404 });

    const strict = await fixture("independent", "automatic", "qa");
    const strictWork = await strict.make({ title: "Independent check", status: "review", criteria: criterion });
    await strict.post(strictWork, "verification", evidence(), { status: 403 });
    assert.equal((await strict.post(strictWork, "verification", evidence(), { user: member })).status, "done");
    assert.equal((await strict.get(strictWork)).verification.method, "independent_qa");

    const manual = await fixture("self_permitted", "owner", "worker");
    const manualWork = await manual.make({
      title: "Manual gate", assigneeId: String(member._id), status: "review", criteria: criterion,
    });
    const verified = await manual.post(manualWork, "verification", evidence(), { user: member });
    assert.equal(verified.status, "review");
    await manual.post(verified, "acceptance", {}, { user: member, status: 403 });
    assert.equal((await manual.post(verified, "acceptance", {})).status, "done");

    const manualPrerequisite = await manual.make({ title: "Manual prerequisite", status: "review", criteria: criterion });
    const prerequisitePassed = await manual.post(manualPrerequisite, "verification", evidence());
    const prerequisiteDone = await manual.post(prerequisitePassed, "acceptance", {});
    const waitingForOwner = await manual.make({
      title: "Previously verified while prerequisite was Done", status: "review",
      prerequisiteIds: [manualPrerequisite.id], criteria: criterion,
    });
    await manual.post(waitingForOwner, "verification", evidence());
    const reopenedManual = await request(manual.work + "/" + manualPrerequisite.id, {
      method: "PATCH", body: { version: prerequisiteDone.version, status: "review" },
    });
    const reconfirmedManual = await manual.post(reopenedManual, "verification", evidence());
    await manual.post(reconfirmedManual, "acceptance", {});
    const staleReview = await manual.get(waitingForOwner);
    assert.equal(staleReview.verification, null);
    await manual.post(staleReview, "acceptance", {}, { status: 409 });
    const freshReview = await manual.post(staleReview, "verification", evidence());
    assert.equal((await manual.post(freshReview, "acceptance", {})).status, "done");


    const both = await fixture("independent", "owner", "qa");
    const gated = await both.make({ title: "Both gates", status: "review", criteria: criterion });
    await both.post(gated, "acceptance", {}, { status: 409 });
    const review = await both.post(gated, "verification", evidence(), { user: member });
    await request(both.base + "/members/" + member._id, { method: "DELETE" });
    await both.post(review, "verification", evidence(), { user: member, status: 404 });
    await both.post(review, "acceptance", {}, { status: 409 });
    await request(both.policy, { method: "PATCH", body: { verification: "self_permitted", acceptance: "automatic", revision: 1 } });
    assert.equal((await both.get(gated)).status, "review");
    assert.equal((await both.get(gated)).verification, null);
    assert.equal((await request(both.policy)).history.length, 2);
    assert.equal((await both.post(review, "verification", evidence())).status, "done");

    const bug = await request("/bugs", {
      method: "POST", body: { projectId: solo.base.split("/").at(-1), title: "Blocking defect", assignee: String(owner._id) }, status: 201,
    });
    const linked = await solo.make({ title: "Linked correction", type: "bug", status: "review", qaBugId: bug._id, criteria: criterion });
    assert.equal((await solo.post(linked, "verification", evidence())).status, "review");
    let revision = 0;
    for (const state of ["accepted", "assigned", "correction", "retest", "verified"]) {
      const quality = await request("/bugs/" + bug._id + "/quality", {
        method: "PATCH", body: { state, revision, severity: "major", priority: "high", reason: "Retest fixture", testedRevision: "fixture-revision" },
      });
      revision = quality.revision;
      if (state === "verified") assert.equal(quality.history.at(-1).method, "self_verification");
    }
    const retested = await solo.get(linked);
    assert.equal(retested.status, "review");
    assert.equal((await solo.post(retested, "verification", evidence())).status, "done");

    const featureRelease = await solo.make({ title: "Workflow release", type: "release" });
    const feature = await solo.make({ title: "Workflow feature", type: "story", parentId: featureRelease.id,
      criteria: criterion, prerequisiteIds: [linked.id] });
    const template = {
      engineering: { title: "Implement feature", assigneeId: String(owner._id), priority: "high" },
      qa: { title: "Verify feature", assigneeId: String(owner._id), priority: "critical" },
    };
    const put = (fixture, body) => request(fixture.work + "/templates/feature", { method: "PUT", body });
    assert.equal((await put(solo, template)).version, 1);
    assert.equal((await put(solo, template)).version, 1);
    const applied = await solo.post(feature, "template", { template: "feature" });
    assert.deepEqual((await solo.post(feature, "template", { template: "feature" })).workflow, applied.workflow);
    const eligible = () => request(solo.work + "/eligible");
    assert.deepEqual((await eligible()).map(item => item.workflow.kind), ["engineering"]);
    const engineering = (await eligible())[0];
    const claimId = randomUUID();
    const competing = await Promise.allSettled([
      solo.post(engineering, "claim", { claimId }, { body: { claimId } }),
      solo.post(engineering, "claim", { claimId }, { body: { claimId } }),
    ]);
    assert.ok(competing.every(result => result.status === "fulfilled"));
    const claimed = competing[0].value;
    await solo.post(engineering, "claim", {}, { body: { claimId: randomUUID() }, status: 409 });
    const deliver = (item, revision) => solo.post(item, "delivery", {
      claimId: item.claim.id, testedRevision: revision, evidence: "Implementation and developer tests complete",
    });
    assert.equal((await deliver(claimed, "first")).status, "done");
    assert.equal((await solo.get(feature)).complete, false);
    const claim = item => solo.post(item, "claim", {}, { body: { claimId: randomUUID() } });
    const qa = await claim((await eligible()).find(item => item.workflow.kind === "qa"));
    const failedQa = await solo.post(qa, "verification", {
      ...evidence("fail"), testedRevision: "first", claimId: qa.claim.id,
      defect: { title: "Feature defect", reproduction: "Run acceptance check and observe failure." },
    });
    assert.ok(failedQa.workflow.defectId);
    assert.equal((await solo.get(feature)).complete, false);
    assert.deepEqual((await eligible()).map(item => item.workflow.kind), ["correction"]);
    const correction = await claim((await eligible())[0]);
    const delivered = await deliver(correction, "fixed");
    assert.equal(delivered.workflow.defectId, failedQa.workflow.defectId);
    assert.deepEqual((await eligible()).map(item => item.workflow.kind), ["qa"]);
    const retest = await claim((await eligible())[0]);
    await solo.post(retest, "verification", {
      ...evidence(), testedRevision: "first", claimId: retest.claim.id,
    }, { status: 409 });
    const passed = await solo.post(retest, "verification", {
      ...evidence(), testedRevision: "fixed", claimId: retest.claim.id,
    });
    assert.equal(passed.status, "done");
    assert.equal((await solo.get(retest)).verification.method, "self_verification");
    assert.equal((await solo.get(feature)).complete, true);
    assert.equal((await solo.get(featureRelease)).complete, true);
    const defectRecord = await request("/bugs/" + failedQa.workflow.defectId + "/quality");
    assert.deepEqual(defectRecord.history.map(entry => entry.to), ["assigned", "retest", "verified"]);
    assert.deepEqual(await eligible(), []);
    const prerequisite = await solo.get(linked);
    const dependencyUnderReview = await request(solo.work + "/" + linked.id, {
      method: "PATCH", body: { version: prerequisite.version, status: "review" },
    });
    assert.equal((await solo.get(feature)).complete, false);
    assert.deepEqual(await eligible(), []);
    await solo.post(dependencyUnderReview, "verification", evidence());
    const resumed = (await eligible()).filter(item => item.workflow?.featureId === feature.id);
    assert.deepEqual(resumed.map(item => item.workflow.kind), ["engineering"]);

    await request(strict.work + "/templates/feature", { method: "PUT", body: template, status: 409 });
    await put(strict, { ...template, qa: { ...template.qa, assigneeId: String(member._id) } });
    const strictFeature = await strict.make({ title: "Strict workflow feature", type: "story", criteria: criterion });
    const strictApplied = await strict.post(strictFeature, "template", { template: "feature" });
    const strictEngineering = await strict.get({ id: strictApplied.workflow.engineeringId });
    const strictClaim = await strict.post(strictEngineering, "claim", {}, { body: { claimId: randomUUID() } });
    await strict.post(strictClaim, "delivery", { claimId: strictClaim.claim.id, testedRevision: "strict", evidence: "Engineering complete" });
    const strictQa = await strict.get({ id: strictApplied.workflow.qaId });
    await strict.post(strictQa, "claim", {}, { body: { claimId: randomUUID() }, status: 409 });
    const reviewerClaim = await strict.post(strictQa, "claim", {}, { user: member, body: { claimId: randomUUID() } });
    const reviewed = await strict.post(reviewerClaim, "verification", {
      ...evidence(), testedRevision: "strict", claimId: reviewerClaim.claim.id,
    }, { user: member });
    assert.equal(reviewed.status, "done");
    assert.equal((await strict.get(strictQa)).verification.method, "independent_qa");
    await request(strict.work + "/eligible", { user: outsider, status: 404 });

  });

  await t.test("Lifecycle actions preserve evidence, links, and ticket identity", async () => {
    const project = await request("/projects", { method: "POST", body: { name: "Lifecycle fixture" }, status: 201 });
    const base = "/projects/" + project._id;
    const work = base + "/work";
    const create = body => request(work, { method: "POST", body, status: 201 });
    const archive = (item, archived, options) => request(work + "/" + item.id + "/archive", {
      method: "PATCH", body: { version: item.version, archived }, ...options,
    });
    await request(base + "/members", { method: "POST", body: { email: member.email, role: "worker" } });
    const parent = await create({ title: "Parent", type: "story" });
    const source = await create({
      title: "Source", parentId: parent.id, description: "Copy this requirement",
      assigneeId: String(member._id), criteria: [{ text: "Check this", done: true }],
    });
    await archive(source, true, { user: member, status: 403 });
    await archive(source, true, { user: outsider, status: 404 });
    await archive(parent, true, { status: 409 });
    const cloneOperation = { operationId: randomUUID() };
    const clone = () => request(work + "/" + source.id + "/clone", { method: "POST", body: cloneOperation, status: 201 });
    const copied = await clone();
    assert.equal((await clone()).id, copied.id);
    assert.deepEqual(copied.criteria, [{ text: "Check this", done: false }]);
    assert.equal(copied.parentId, null);
    assert.equal(copied.assigneeId, null);
    const form = new FormData();
    form.append("file", new Blob(["evidence"]), "evidence.txt");
    const attachment = await request(work + "/" + source.id + "/attachments", { method: "POST", body: form, status: 201 });
    const archived = await archive(source, true);
    assert.ok(archived.archivedAt);
    assert.equal(await (await request(work + "/" + source.id + "/attachments/" + attachment.id, { raw: true })).text(), "evidence");
    await request(work + "/" + source.id + "/comments", { method: "POST", body: { text: "Forbidden while archived" }, status: 409 });
    await request(work + "/" + source.id, { method: "DELETE", body: { version: archived.version, confirmNumber: source.number }, status: 409 });
    assert.equal((await archive(archived, false)).archivedAt, null);
    const historical = await create({ title: "Historical Done", status: "done" });
    const archivedHistory = await archive(historical, true);
    await request(work + "/" + historical.id, {
      method: "DELETE", body: { version: archivedHistory.version, confirmNumber: historical.number }, status: 409,
    });
    const draft = await create({ title: "Disposable draft" });
    const inactive = await archive(draft, true);
    await request(work + "/" + draft.id, {
      method: "DELETE", body: { version: inactive.version, confirmNumber: draft.number }, status: 204, raw: true,
    });
    await request(work + "/" + draft.id, { status: 404 });
    assert.ok((await create({ title: "Next item" })).number > draft.number);
    await request(base + "/archive", { method: "PATCH", body: { archived: true } });
    await request(work, { user: member });
    await request(work, { method: "POST", body: { title: "Blocked write" }, status: 409 });
    await request("/bugs", { method: "POST", body: { projectId: project._id, title: "Blocked defect" }, status: 409 });
    await request(base, { method: "DELETE", body: { confirmName: project.name }, status: 409 });
    await request(base + "/archive", { method: "PATCH", body: { archived: false } });
    await create({ title: "Restored project write" });

    const empty = await request("/projects", { method: "POST", body: { name: "Empty draft" }, status: 201 });
    await request("/projects/" + empty._id + "/archive", { method: "PATCH", body: { archived: true } });
    await request("/projects/" + empty._id, { method: "DELETE", body: { confirmName: empty.name }, status: 204, raw: true });
    await request("/projects/" + empty._id, { status: 404 });
  });

  await t.test("Invite acceptance and migrated evidence honor project boundaries", async () => {
    const project = await request("/projects", { method: "POST", body: { name: "Onboarding fixture" }, status: 201 });
    const base = "/projects/" + project._id;
    const invite = (email, role = "worker") => request(base + "/invitations", {
      method: "POST", body: { email, role }, status: 201,
    });
    const accept = (token, user, status = 200) => request("/projects/invitations/accept", {
      method: "POST", body: { token }, user, status,
    });
    const first = await invite("future-member@example.com");
    assert.match(first.token, /^[a-f0-9]{64}$/);
    const pending = await request(base + "/invitations");
    assert.equal(pending[0].state, "pending");
    assert.equal(pending[0].token, undefined);
    await request(base + "/invitations", { user: outsider, status: 404 });
    await accept(first.token, outsider, 404);
    const fresh = await User.create({ name: "Future member", email: "future-member@example.com", password: "test-password" });
    await request(base + "/work", { user: fresh, status: 404 });
    assert.ok((await request("/projects", { user: fresh })).every(entry => entry._id !== project._id));
    const accepted = await Promise.all([accept(first.token, fresh), accept(first.token, fresh)]);
    assert.ok(accepted.every(entry => entry._id === project._id && entry.role === "worker"));
    await request(base + "/work", { user: fresh });

    const cancelled = await invite(outsider.email, "qa");
    await request(base + "/invitations/" + cancelled.invitation.id, { method: "DELETE" });
    await accept(cancelled.token, outsider, 404);
    const expired = await invite(outsider.email, "viewer");
    const Invitation = require("../../src/modules/squash/projects/invitation-model");
    await Invitation.updateOne({ _id: expired.invitation.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await accept(expired.token, outsider, 404);
    await request(base + "/invitations", { user: fresh, method: "POST", body: { email: member.email, role: "qa" }, status: 403 });

    const defect = await request("/bugs", {
      method: "POST", body: { projectId: project._id, title: "Legacy evidence fixture" }, status: 201,
    });
    const note = await request("/comments", {
      method: "POST", body: { bugId: defect._id, text: "Legacy evidence",
        attachments: ["https://legacy.example/evidence"] }, status: 201,
    });
    const comments = "/comments?bugId=" + defect._id;
    assert.equal((await request(comments, { user: fresh }))[0].evidence[0].kind, "legacy");
    const evidence = () => {
      const form = new FormData();
      form.append("file", new Blob(["exact evidence bytes"]), "legacy.txt");
      return form;
    };
    const migrate = "/comments/" + note._id + "/evidence/0";
    await request(migrate, { user: outsider, method: "POST", body: evidence(), status: 404 });
    await request(migrate, { user: fresh, method: "POST", body: evidence(), status: 403 });
    const protectedCopy = await request(migrate, { method: "POST", body: evidence(), status: 201 });
    assert.equal((await request(migrate, { method: "POST", body: evidence(), status: 201 })).path, protectedCopy.path);
    const download = protectedCopy.path.replace(/^\/squash/, "");
    const projected = (await request(comments, { user: fresh }))[0];
    assert.equal(projected.evidence[0].kind, "protected");
    assert.equal(projected.attachments[0], protectedCopy.path);
    assert.ok(!JSON.stringify(projected).includes("https://legacy.example/evidence"));
    const bytes = await request(download, { user: fresh, raw: true });
    assert.equal(await bytes.text(), "exact evidence bytes");
    await request(download, { user: outsider, status: 404 });
    await request(base + "/members/" + fresh._id, { method: "DELETE" });
    await accept(first.token, fresh, 404);
    await request(download, { user: fresh, status: 404 });
    await request(comments, { user: fresh, status: 404 });
    await request("/comments/" + note._id, { method: "DELETE" });
    await request(download, { status: 404 });
    const { Attachment } = require("../../src/modules/squash/work/model");
    assert.equal(await Attachment.exists({ _id: protectedCopy.path.split("/").at(-1) }), null);
  });

  await t.test("Public demonstration publishes only explicitly selected snapshot fields", async () => {
    const project = await request("/projects", { method: "POST", body: { name: "Public demo fixture" }, status: 201 });
    const base = "/projects/" + project._id;
    const work = base + "/work";
    const showcase = await request(work, { method: "POST", body: {
      title: "Showcase work", description: "PRIVATE DESCRIPTION", assigneeId: String(owner._id), status: "ready",
    }, status: 201 });
    const privateItem = await request(work, { method: "POST", body: { title: "Unselected private work" }, status: 201 });
    await request(base + "/members", { method: "POST", body: { email: member.email } });
    const publish = (itemIds, options = {}) => request(base + "/demo", {
      method: "PATCH", body: { itemIds, confirmed: true }, ...options,
    });
    await publish([showcase.id], { status: 409 });
    await publish([showcase.id], { user: member, status: 403 });
    await request(base + "/public", { user: null, status: 404 });
    await request(base + "/visibility", { method: "PATCH", body: {
      visibility: "public", confirmed: true, publicSummary: "Information selected for demonstration",
    } });
    const foreign = await add({ title: "Private foreign project work" });
    await publish([foreign.id], { status: 400 });
    await request(base + "/demo", {
      method: "PATCH", body: { confirmed: false, itemIds: [showcase.id] }, status: 400,
    });
    const saved = await publish([showcase.id]);
    assert.deepEqual(saved.demoItemIds, [showcase.id]);
    const publicRecord = await request(base + "/public", { user: null });
    assert.deepEqual(publicRecord.demo, [{
      number: showcase.number, title: showcase.title, type: "task", status: "ready",
      priority: "medium", parentNumber: null,
    }]);
    assert.ok(!JSON.stringify(publicRecord).includes(privateItem.title));
    assert.ok(!JSON.stringify(publicRecord).includes("PRIVATE DESCRIPTION"));
    assert.ok((await request("/projects/demos", { user: null })).some(entry => entry.id === project._id));
    await request(work, { user: null, status: 401 });
    await request(work + "/" + showcase.id, {
      method: "PATCH", body: { version: showcase.version, title: "Unpublished edit" },
    });
    assert.equal((await request(base + "/public", { user: null })).demo[0].title, "Showcase work");
    await request(base + "/visibility", { method: "PATCH", body: { visibility: "private" } });
    await request(base + "/public", { user: null, status: 404 });
    assert.ok((await request("/projects/demos", { user: null })).every(entry => entry.id !== project._id));
    await request(base + "/visibility", { method: "PATCH", body: { visibility: "public", confirmed: true } });
    assert.equal((await request(base + "/public", { user: null })).demo, undefined);
  });

});
