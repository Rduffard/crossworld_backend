import { test } from "node:test";
import assert from "node:assert/strict";
import evidence from "../../src/modules/operations/criterion-evidence.js";

const criteria = [{ id: "a" }, { id: "b" }];
const row = (id, verdict = "pass") => ({ id, verdict, evidence: "reproduced test" });
const receipt = (...rows) => "QA_CRITERIA " + JSON.stringify(rows);

test("only full exact criterion coverage verifies", () => {
  assert.equal(evidence.evaluateCriteria(criteria, receipt(row("a"), row("b"))).status, "verified");
  assert.deepEqual(evidence.evaluateCriteria(criteria, receipt(row("a"))).outstanding, ["b"]);
  assert.equal(evidence.evaluateCriteria(criteria, receipt(row("a"), row("b", "fail"))).status, "partial");
  assert.equal(evidence.evaluateCriteria(criteria, "QA_VERDICT: PASS").status, "unverified");
  assert.equal(evidence.evaluateCriteria(criteria, receipt(row("a"), row("a"))).status, "unverified");
  assert.equal(evidence.evaluateCriteria(criteria, receipt(row("a"), row("unknown"))).status, "unverified");
});
