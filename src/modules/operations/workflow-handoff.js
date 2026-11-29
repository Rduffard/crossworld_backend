const { lastResponseLine } = require("./objective-runs");

const protocol = "structured-v1";
const prefix = "WORKFLOW_HANDOFF ";
const fields = [
  "outcome", "qaVerdict", "evidence", "remainingCriteria", "nextAction", "capabilities",
  "defects", "dependencies", "intervention",
];
const handoffInstruction = 'End with one compact line prefixed WORKFLOW_HANDOFF followed by JSON with exactly these fields: ' +
  'outcome (completed or blocked), qaVerdict (pass, fail, unverified or null for non-QA), evidence, remainingCriteria, ' +
  'nextAction (advance, correct or escalate), capabilities, defects, dependencies, intervention (none, executive or owner). ' +
  'Use arrays of up to four short strings for evidence references, remaining criteria, capabilities, actionable defects and dependencies. ' +
  'Advance requires evidence with no defects, dependencies, intervention or remaining criteria. ' +
  'Correct requires failed QA with evidence, remaining criteria and actionable defects, with no dependencies or intervention. ' +
  'Use blocked and escalate for unavailable evidence or external restrictions; use unverified for blocked QA.';

function parseHandoff(line, { qa, correction = false }) {
  if (!line?.startsWith(prefix) || line.length > 4096) return null;
  let value;
  try {
    value = JSON.parse(line.slice(prefix.length));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Object.keys(value).length !== fields.length ||
      !fields.every(field => Object.hasOwn(value, field))) return null;
  for (const field of ["evidence", "remainingCriteria", "capabilities", "defects", "dependencies"]) {
    if (!Array.isArray(value[field]) || value[field].length > 4 ||
        !value[field].every(item => typeof item === "string" && item.trim() && item.isWellFormed() &&
          item.length <= 180 && ![...item].some(character => character.charCodeAt(0) < 32))) return null;
  }
  // Only independent QA owns a verdict. Some correction workers echo it.
  if (!qa && correction && value.qaVerdict === "pass") value.qaVerdict = null;
  const { outcome, qaVerdict, evidence, remainingCriteria, nextAction, defects, dependencies, intervention } = value;
  if (!["none", "executive", "owner"].includes(intervention)) return null;
  if (outcome === "blocked" && nextAction === "escalate" && qaVerdict === (qa ? "unverified" : null) &&
      (dependencies.length || remainingCriteria.length || intervention !== "none") && !defects.length) return value;
  if (outcome !== "completed" || !evidence.length || dependencies.length || intervention !== "none") return null;
  if (nextAction === "advance" && qaVerdict === (qa ? "pass" : null) && !defects.length && !remainingCriteria.length) return value;
  if (qa && nextAction === "correct" && qaVerdict === "fail" && defects.length && remainingCriteria.length) return value;
  return null;
}

async function readHandoff(job, batches, options) {
  return parseHandoff(await lastResponseLine(job, batches), options);
}

module.exports = { protocol, handoffInstruction, parseHandoff, readHandoff };
