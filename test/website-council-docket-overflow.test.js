import assert from "node:assert/strict";
import test from "node:test";
import { applyCouncilVerification, verifyCouncilIndependently } from "../audits/utils/auditCouncilGovernance.js";

const reasons = { pass: "Independent observed evidence supports the selected exact repairs with regression tests.",
  hold: "Independent evidence does not support the proposed material conclusion." };
function fixture() {
  const rows = Array.from({ length: 9 }, (_, n) => ({
    findingId: "W" + (n + 1), classification: "code_fix", severity: n === 8 ? "Low" : "High", confidence: "Confirmed",
    sourceFindingIds: ["S" + n], affectedPaths: ["fixture/" + n + ".html"], fixClass: "html_fix",
    exactRemediation: "Repair the observed broken fixture attribute.", verificationMethod: "Run the exact fixture test.",
    evidence: ["Original evidence " + n], acceptanceCriterion: "Exact fixture is corrected.",
  }));
  const originals = new Map(rows.map((row, n) => ["S" + n, { affectedPaths: row.affectedPaths, evidence: row.evidence }]));
  return { report: { synthesisState: "Complete", masterIssueLedger: rows, unifiedFindings: rows, topActions: rows,
    implementationProgramme: { days0to14: rows }, evidenceIntegrity: { executableFindings: 9 } }, originals };
}

test("website overflow admits one bounded independent docket, preserves held original details and every source", async () => {
  const { report, originals } = fixture();
  let calls = 0;
  const verification = await verifyCouncilIndependently("website", report, originals, {}, async (_, options) => {
    calls++;
    assert.equal(options.maxRetries, 0);
    const docket = JSON.parse(options.messages[1].content);
    assert.equal(docket.proposedRepairs.length, 8);
    assert.deepEqual(docket.proposedRepairs.map(row => row.findingId), ["W1","W2","W3","W4","W5","W6","W7","W8"]);
    return JSON.stringify({ verdict: "pass", reason: reasons.pass, approvedFindingIds: ["W1","W2"] });
  });
  assert.equal(calls, 1);
  assert.deepEqual(verification.deferredFindingIds, ["W9"]);
  const held = applyCouncilVerification(report, verification);
  assert.equal(held.synthesisState, "Complete");
  assert.equal(held.masterIssueLedger.length, 9);
  assert.equal(held.evidenceIntegrity.executableFindings, 2);
  const row = held.masterIssueLedger.find(row => row.findingId === "W9");
  assert.equal(row.classification, "manual_review");
  assert.deepEqual(row.affectedPaths, []);
  assert.deepEqual(row.sourceFindingIds, ["S8"]);
  assert.deepEqual(row.evidence, ["Original evidence 8"]);
  assert.deepEqual(row.deferredRepairEvidence.affectedPaths, ["fixture/8.html"]);
  assert.match(row.evidenceIntegrityNote, /docket capacity/);
  assert.equal(held.implementationProgramme.days0to14[8].classification, "manual_review");
  assert.equal(report.masterIssueLedger[8].classification, "code_fix");
});

test("selection is order-independent; ambiguity or any original per-row bound still prevents reviewer calls", async () => {
  const { report, originals } = fixture();
  report.masterIssueLedger.reverse();
  const passing = await verifyCouncilIndependently("website", report, originals, {}, async (_, options) => {
    const ids = JSON.parse(options.messages[1].content).proposedRepairs.map(row => row.findingId);
    assert.deepEqual(ids, ["W1","W2","W3","W4","W5","W6","W7","W8"]);
    return JSON.stringify({ verdict: "pass", reason: reasons.pass, approvedFindingIds: [] });
  });
  assert.equal(passing.status, "verified");
  for (const mutate of [rows => { rows[0].findingId = rows[1].findingId; },
    rows => { rows[0].exactRemediation = "x".repeat(401); },
    rows => { rows[0].verificationMethod = "x".repeat(401); },
    rows => { rows[0].affectedPaths = Array.from({ length: 13 }, (_, n) => "fixture/" + n); },
    rows => { rows[0].sourceFindingIds = Array.from({ length: 13 }, (_, n) => "S" + n); },
    rows => { rows[0].findingId = ""; }]) {
    const invalid = fixture(); mutate(invalid.report.masterIssueLedger);
    let calls = 0;
    const denied = await verifyCouncilIndependently("website", invalid.report, invalid.originals, {}, async () => { calls++; });
    assert.equal(calls, 0);
    assert.equal(denied.status, "unverified");
    assert.deepEqual(denied.approvedFindingIds, []);
  }
});

test("overflow cannot be approved and reviewer hold remains incomplete; content still rejects overflow", async () => {
  for (const [council, verdict, approvals] of [["website", "pass", ["W9"]], ["website", "hold", []], ["content", "pass", []]]) {
    const { report, originals } = fixture();
    let calls = 0;
    const decision = await verifyCouncilIndependently(council, report, originals, {}, async () => {
      calls++; return JSON.stringify({ verdict, reason: reasons[verdict], approvedFindingIds: approvals });
    });
    assert.equal(calls, council === "website" ? 1 : 0);
    assert.equal(applyCouncilVerification(report, decision).synthesisState, "Incomplete");
    assert.deepEqual(decision.approvedFindingIds, []);
    assert.ok(applyCouncilVerification(report, decision).masterIssueLedger.every(row => row.classification === "manual_review"));
  }
});

test("oversized combined evidence still fails closed without extra reviewer requests", async () => {
  const { report, originals } = fixture();
  const observations = Object.fromEntries(Array.from({ length: 20 }, (_, n) => ["fact" + n, "x".repeat(1800)]));
  let calls = 0;
  const verification = await verifyCouncilIndependently("website", report, originals, observations, async () => { calls++; });
  assert.equal(calls, 0);
  assert.equal(verification.status, "unverified");
  assert.match(verification.reason, /input bound/);
  assert.equal(applyCouncilVerification(report, verification).synthesisState, "Incomplete");
});


test("overflow mirror cannot reuse an approved ID for a different change, and invalid cohort holds every mirror", async () => {
  const { report, originals } = fixture();
  report.implementationProgramme = { days0to14: [{ ...report.masterIssueLedger[0], affectedPaths: ["different.html"] }, report.masterIssueLedger[8]] };
  const allowed = await verifyCouncilIndependently("website", report, originals, {}, async () =>
    JSON.stringify({ verdict: "pass", reason: reasons.pass, approvedFindingIds: ["W1"] }));
  const accepted = applyCouncilVerification(report, allowed);
  assert.equal(accepted.masterIssueLedger[0].classification, "code_fix");
  assert.ok(accepted.implementationProgramme.days0to14.every(row => row.classification === "manual_review"));
  report.masterIssueLedger[8].findingId = report.masterIssueLedger[0].findingId;
  const denied = await verifyCouncilIndependently("website", report, originals, {}, async () => assert.fail("reviewer must not run"));
  assert.equal(denied.status, "unverified");
  assert.ok(applyCouncilVerification(report, denied).implementationProgramme.days0to14.every(row => row.classification === "manual_review"));
});
