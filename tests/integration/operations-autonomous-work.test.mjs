import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import { MongoClient } from "mongodb";
import { startTestMongo } from "../support/mongo-fixture.mjs";
import { createRouter } from "../../src/modules/operations/routes.js";

for (const fullAccess of [false, true]) test("Run commissions independent workflows (" +
  (fullAccess ? "Full Access" : "restricted profiles") + ")", async t => {
  const fixture = await startTestMongo(t);
  const client = await MongoClient.connect(fixture.uri);
  t.after(() => client.close());
  const db = client.db(fixture.database);
  const ownerId = "a".repeat(24);
  const actor = { id: randomUUID(), name: "Barnaby", role: "first-mate" };
  const hostId = randomUUID();
  const instance = randomUUID();
  const token = hostId + "." + "a".repeat(64);
  const projectId = randomUUID();
  const objectiveId = randomUUID();
  const firstCriterion = randomUUID();
  const secondCriterion = randomUUID();
  const firstMate = randomUUID();
  const workforce = db.collection("operations_workforce");
  const jobs = db.collection("operations_jobs");
  const objectives = db.collection("operations_objectives");
  const employee = (role, supervisorId) => ({ _id: randomUUID(), ownerId, kind: "employee", role, supervisorId,
    status: "available", workspace: "development", revision: 0, name: role });
  const lead = employee("lead", actor.id);
  const engineer = employee("worker", lead._id);
  const reviewer = employee("qa", actor.id);
  await workforce.insertMany([{ ...employee("first-mate"), _id: actor.id }, lead, engineer, reviewer]);
  await db.collection("operations_projects").insertOne({ _id: projectId, ownerId, status: "active", workspace: "development", revision: 0 });
  await objectives.insertOne({ _id: objectiveId, projectId, ownerId, status: "active", revision: 0, title: "Fixture deliverable",
    priority: "high", autonomousMigration: { ownerAcceptance: true },
    criteria: [{ id: firstCriterion, text: "Verify the fixture" }, { id: secondCriterion, text: "Confirm evidence" }] });
  await db.collection("operations_hosts").insertOne({ _id: hostId, ownerId, instance, lastSeen: new Date(), revokedAt: null,
    profiles: ["read-only", "development"], efforts: ["low"], boundedCorrections: true, backgroundReviews: true,
    digest: createHash("sha256").update(token).digest("hex") });
  const router = createRouter({ db: () => db, owner: () => ownerId, enabled: () => true, executiveEnabled: true,
    authenticate(req, _res, next) { req.user = { _id: ownerId }; next(); } });
  const app = express();
  app.use(router);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function send(path, method, fields, expected = 200) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
      method, headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify(path.startsWith("/worker/") ? { instance, ...fields } : fields),
    });
    const body = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  }
  const mode = value => send("/executive-service", "PATCH", { mode: value });
  const studio = (fields, status) => send("/worker/jobs/" + firstMate + "/studio-mission", "POST",
    { action: "assign", objectiveId, instruction: "Exercise the fixture",
      assignmentKey: fields.sourceJobId ? "source-" + fields.sourceJobId : "fixture", ...fields }, status);
  const claim = fields => send("/worker/claim", "POST", fields);
  const finish = (job, status, fields = {}) => jobs.updateOne({ _id: job }, { $set: {
    status, finishedAt: new Date(), ...fields,
  }, $unset: { activeHost: "", leaseUntil: "" } });

  assert.equal((await mode("run")).mode, "run");
  await jobs.insertOne({ _id: firstMate, ownerId, hostId, instance, activeHost: hostId, status: "running",
    leaseUntil: new Date(Date.now() + 60_000), workspace: "development", studioTools: true, studioActor: actor,
    executiveReview: true, operatingGeneration: 0, sessionId: firstMate, workerRole: "direct", model: "fixture", effort: "low" });
  const assign = { employeeId: engineer._id, assignmentType: "implementation" };
  const work = await studio(assign);
  assert.equal((await studio(assign)).assignmentId, work.assignmentId);
  await finish(firstMate, "completed");
  assert.equal((await mode("pause")).mode, "pause");
  assert.equal(await claim({}), null);
  assert.equal((await mode("run")).mode, "run");
  const initial = await claim({});
  assert.equal(initial._id, work.assignmentId);
  assert.equal(initial.profile, "development");
  await finish(initial._id, "failed");
  await Promise.all([router.reconcileOperations(), router.reconcileOperations()]);
  const retry = await claim({});
  assert.ok(retry && retry._id !== initial._id);
  assert.equal(await jobs.countDocuments({ "autonomous.retryOf": initial._id }), 1);
  await finish(retry._id, "completed", { eventCount: 1, events: [{ view: "response", text: "Fixture deliverable" }] });
  await jobs.updateOne({ _id: firstMate }, { $set: { status: "running", activeHost: hostId,
    leaseUntil: new Date(Date.now() + 60_000) } });
  const qa = { employeeId: reviewer._id, assignmentType: "qa", sourceJobId: retry._id };
  await studio({ ...qa, employeeId: engineer._id }, 403);
  const review = await studio(qa);
  await finish(firstMate, "completed");
  const independentlyClaimed = await claim({ lane: "review" });
  assert.equal(independentlyClaimed?._id, review.assignmentId);
  assert.equal(independentlyClaimed.profile, "read-only");
  await finish(review.assignmentId, "completed", { eventCount: 1,
    events: [{ view: "response", text: "Fixture has a reproducible defect\nQA_CRITERIA " + JSON.stringify([{ id: firstCriterion, verdict: "pass", evidence: "First check passed" }, { id: secondCriterion, verdict: "fail", evidence: "Second check failed" }]) + "\nQA_VERDICT: FAIL" }] });
  await router.reconcileOperations();
  assert.equal((await objectives.findOne({ _id: objectiveId })).autonomousDelivery, undefined);
  assert.equal((await objectives.findOne({ _id: objectiveId })).autonomousVerification.status, "partial");
  assert.deepEqual((await objectives.findOne({ _id: objectiveId })).autonomousVerification.outstanding, [secondCriterion]);
  const approvals = () => send("/approvals/autonomous-deliveries", "GET");
  assert.deepEqual(await approvals(), []);
  const reactivateFirstMate = () => jobs.updateOne({ _id: firstMate }, { $set: { status: "running", activeHost: hostId,
    leaseUntil: new Date(Date.now() + 60_000) } });
  await reactivateFirstMate();
  const correction = await studio({ ...assign, sourceJobId: review.assignmentId });
  await finish(firstMate, "completed");
  assert.equal((await claim({}))._id, correction.assignmentId);
  await finish(correction.assignmentId, "completed", { eventCount: 1,
    events: [{ view: "response", text: "Fixture corrected" }] });
  await reactivateFirstMate();
  const retest = await studio({ ...qa, sourceJobId: correction.assignmentId });
  await finish(firstMate, "completed");
  assert.equal((await claim({ lane: "review" }))._id, retest.assignmentId);
  await finish(retest.assignmentId, "completed", { eventCount: 1,
    events: [{ view: "response", text: "Fixture checked independently\nQA_CRITERIA " + JSON.stringify([firstCriterion, secondCriterion].map(id => ({ id, verdict: "pass", evidence: "Fixture checked independently" }))) + "\nQA_VERDICT: PASS" }] });
  await router.reconcileOperations();
  assert.equal((await objectives.findOne({ _id: objectiveId })).autonomousDelivery.qaJobId, retest.assignmentId);
  const [delivery] = await approvals();
  assert.equal(delivery._id, objectiveId);
  assert.equal(delivery.autonomousDelivery.sourceJobId, correction.assignmentId);
  assert.match(delivery.qaEvidence, /Fixture checked independently/);
  const decision = { decision: "accepted", evidence: "Fixture receipt", revision: 0 };
  const accept = (criterion, fields, status) =>
    send(`/objectives/${objectiveId}/criteria/${criterion}/review`, "POST", fields, status);
  await accept(firstCriterion, decision, 409);
  await accept(firstCriterion, { ...decision, qaJobId: review.assignmentId }, 409);
  const verified = { ...decision, qaJobId: retest.assignmentId };
  await accept(firstCriterion, verified, 204);
  assert.equal((await approvals())[0].revision, 1);
  await accept(secondCriterion, verified, 409);
  await accept(secondCriterion, { ...verified, revision: 1, decision: "rejected" }, 204);
  assert.deepEqual(await approvals(), []);

  const replacementQa = randomUUID();
  await objectives.updateOne({ _id: objectiveId }, { $set: {
    "autonomousDelivery.qaJobId": replacementQa, "autonomousDelivery.objectiveRevision": 2,
  } });
  const replacementDecision = { ...decision, qaJobId: replacementQa, revision: 2 };
  assert.equal((await approvals())[0].qaEvidence, "");
  await accept(secondCriterion, replacementDecision, 409);
  await jobs.insertOne({ _id: replacementQa, ownerId, objectiveId: randomUUID(), status: "completed",
    executiveAssignmentType: "qa", eventCount: 1, events: [{ view: "response", text: "Replacement verified\nQA_VERDICT: PASS" }] });
  assert.equal((await approvals())[0].qaEvidence, "");
  await accept(secondCriterion, replacementDecision, 409);
  await jobs.updateOne({ _id: replacementQa }, { $set: { objectiveId } });
  assert.match((await approvals())[0].qaEvidence, /Replacement verified/);
  await accept(secondCriterion, replacementDecision, 204);
  assert.equal((await approvals())[0].revision, 3);
  assert.equal((await objectives.findOne({ _id: objectiveId })).status, "active");
  await accept(firstCriterion, { ...replacementDecision, revision: 3 }, 204);
  assert.deepEqual(await approvals(), []);
  assert.equal((await objectives.findOne({ _id: objectiveId })).status, "completed");

  await db.collection("operations_hosts").updateOne({ _id: hostId }, { $set: {
    blueprintBranches: true, extendedPrompts: true,
    ...(fullAccess ? { workforceFullAccess: true, profiles: ["read-only", "development", "full-access"] } : {}),
  } });
  await objectives.updateOne({ _id: objectiveId }, {
    $set: { status: "active" }, $unset: { autonomousDelivery: "", autonomousVerification: "" },
    $inc: { revision: 1 },
  });
  const ownerTurn = randomUUID();
  await jobs.insertOne({ _id: ownerTurn, ownerId, hostId, status: "queued", workspace: "development",
    profile: fullAccess ? "full-access" : "read-only", ...(fullAccess ? { workforceFullAccess: true } : {}),
    studioTools: true, studioActor: actor, operatingGeneration: 0, sessionId: ownerTurn, workerRole: "direct", model: "fixture",
    effort: "low", prompt: "Owner conversation", events: [], eventCount: 0, dispatchPriority: -10, createdAt: new Date() });
  assert.equal((await claim({ lane: "review" }))._id, ownerTurn);
  const commissioned = await send("/worker/jobs/" + ownerTurn + "/studio-mission", "POST", {
    action: "assign", objectiveId, instruction: "Run the ordinary fixture", assignmentKey: "commissioned", ...assign,
  });
  const claimWorkflow = () => claim({ extendedPrompts: true });
  const implementation = await claimWorkflow();
  assert.equal(implementation._id, commissioned.assignmentId);
  assert.equal(implementation.profile, fullAccess ? "full-access" : "development");
  assert.equal((await claim({ lane: "review" }))._id, ownerTurn);
  await finish(ownerTurn, "completed");
  const sync = (job, text, status = "completed") => send("/worker/jobs/" + job._id + "/sync", "POST", {
    offset: 0, events: [{ view: "response", label: "Fixture", text }], result: { status, error: "" },
  });
  const handoff = fields => "WORKFLOW_HANDOFF " + JSON.stringify({
    outcome: "completed", qaVerdict: null, evidence: ["fixture:work"], remainingCriteria: [],
    nextAction: "advance", capabilities: [], defects: [], dependencies: [], intervention: "none", ...fields,
  });
  const criterionLine = failed => "QA_CRITERIA " + JSON.stringify([firstCriterion, secondCriterion].map(id =>
    ({ id, verdict: id === failed ? "fail" : "pass", evidence: "Fixture evidence" })));
  const successor = (step, status = "queued") => jobs.findOne({ blueprintRunId: implementation._id, status, executiveAssignmentType: step });
  await sync(implementation, "", "failed");
  const retried = await claimWorkflow();
  assert.equal((await jobs.findOne({ _id: retried._id })).autonomous.retryOf, implementation._id);
  await sync(retried, handoff());
  const automaticReview = await successor("qa");
  assert.equal(automaticReview.employeeId, reviewer._id);
  assert.equal(automaticReview.autonomous.sourceJobId, retried._id);
  const reviewClaim = await claimWorkflow();
  assert.equal(reviewClaim._id, automaticReview._id);
  assert.equal(reviewClaim.profile, fullAccess ? "full-access" : "read-only");
  await sync(automaticReview, criterionLine(secondCriterion) + "\n" + handoff({
    qaVerdict: "fail", nextAction: "correct", defects: ["Fixture defect"], remainingCriteria: [secondCriterion],
  }));
  assert.deepEqual((await objectives.findOne({ _id: objectiveId })).autonomousVerification.outstanding, [secondCriterion]);
  const automaticCorrection = await successor("correction");
  assert.equal(automaticCorrection.employeeId, engineer._id);
  const correctionClaim = await claimWorkflow();
  assert.equal(correctionClaim._id, automaticCorrection._id);
  assert.equal(correctionClaim.profile, fullAccess ? "full-access" : "development");
  const legacyHandoff = handoff({ qaVerdict: "pass" });
  const blueprintRuns = db.collection("operations_blueprint_runs");
  if (fullAccess) {
    // Simulate the persisted state from before correction verdict normalization.
    await finish(automaticCorrection._id, "completed", {
      workflowHandoff: { status: "malformed" }, commissionedOutcome: "blocked",
      events: [{ view: "response", text: legacyHandoff }], eventCount: 1,
    });
    await blueprintRuns.updateOne({ _id: implementation._id }, { $set: { status: "blocked" } });
  } else {
    await sync(automaticCorrection, legacyHandoff);
  }
  const retestClaim = await claimWorkflow();
  assert.ok(retestClaim, "A completed correction queues a retest");
  assert.equal((await jobs.findOne({ _id: automaticCorrection._id })).workflowHandoff.value?.qaVerdict, null);
  const automaticRetest = await jobs.findOne({ _id: retestClaim._id });
  assert.equal(automaticRetest.employeeId, reviewer._id);
  assert.equal(automaticRetest.autonomous.sourceJobId, automaticCorrection._id);
  assert.equal(retestClaim.profile, fullAccess ? "full-access" : "read-only");
  await sync(automaticRetest, criterionLine() + "\n" + handoff({ qaVerdict: "pass" }));
  assert.equal((await approvals())[0].autonomousDelivery.qaJobId, automaticRetest._id);
  assert.equal((await db.collection("operations_blueprint_runs").findOne({ _id: implementation._id })).status, "completed");
  assert.equal(await jobs.countDocuments({ blueprintRunId: implementation._id }), 5);
  assert.equal(await jobs.countDocuments({ blueprintRunId: implementation._id, commissionedOutcome: { $exists: true } }), 1);

  assert.equal((await mode("stop")).state, "Stopped");
  assert.equal(await claim({}), null);
  assert.equal(await jobs.countDocuments({ missionId: { $exists: true } }), 0);
});
