const prefix = "QA_CRITERIA ";
const criterionInstruction = "On the penultimate line write QA_CRITERIA followed by a JSON array of objects with id, verdict (pass, fail, or unverified), and evidence (up to 600 characters). Include every criterion, using its exact ID.";

function evaluateCriteria(criteria, line) {
  const required = Array.isArray(criteria) ? criteria.map(item => item.id) : [];
  const incomplete = { status: "unverified", covered: [], outstanding: required };
  if (!required.length || new Set(required).size !== required.length || !line?.startsWith(prefix) || line.length > 12000) return incomplete;
  let receipt;
  try { receipt = JSON.parse(line.slice(prefix.length)); } catch { return incomplete; }
  if (!Array.isArray(receipt) || receipt.length > required.length) return incomplete;
  const seen = new Set();
  const covered = [];
  for (const item of receipt) {
    if (!item || !required.includes(item.id) || seen.has(item.id) ||
        !["pass", "fail", "unverified"].includes(item.verdict) ||
        typeof item.evidence !== "string" || !item.evidence.trim() || item.evidence.length > 600) return incomplete;
    seen.add(item.id);
    if (item.verdict === "pass") covered.push({ id: item.id, evidence: item.evidence.trim() });
  }
  const outstanding = required.filter(id => !covered.some(item => item.id === id));
  return { status: outstanding.length ? covered.length ? "partial" : "unverified" : "verified", covered, outstanding };
}

module.exports = { criterionInstruction, evaluateCriteria };
