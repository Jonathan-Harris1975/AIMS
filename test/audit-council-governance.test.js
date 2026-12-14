import assert from "node:assert/strict";
import test from "node:test";
import {
  AUDIT_COUNCILS, applyCouncilVerification, hasCanonicalCouncilSeats, isExactCouncilPath, verifyCouncilIndependently,
} from "../audits/utils/auditCouncilGovernance.js";
import { loadPublishingEvidence, reconcilePublishingEvidence } from "../audits/utils/brandSocialPublishingEvidence.js";

test("all production councils use canonical governed identities and explicit evidence states", () => {
  const { website, content, brandSocial } = AUDIT_COUNCILS.councils;
  assert.deepEqual([website.members.length, content.members.length, brandSocial.members.length], [27, 42, 13]);
  for (const council of [website, content, brandSocial]) {
    assert.deepEqual(council.members.map(member => member.seat), council.members.map((_, index) => index + 1));
    assert.equal(new Set(council.members.map(member => member.role)).size, council.members.length);
    assert.ok(council.members.every(member => member.requiredEvidence && member.authority && member.remediationPermission && member.escalation));
  }
  const valid = website.members.map(({ seat, role }) => ({
    seat, role, evidenceStatus: "unverified", evidenceRefs: [], reviewNote: `Coverage check ${seat} requires an original rendered observation.`,
  }));
  assert.ok(hasCanonicalCouncilSeats("website", valid, ["mobileUx"]));
  for (const edit of [
    list => { list[0].seat = "1"; },
    list => { [list[0].role, list[1].role] = [list[1].role, list[0].role]; },
    list => { list[1].seat = list[0].seat; },
    list => { list[1].reviewNote = list[0].reviewNote.toUpperCase() + "!"; },
    list => { list[0].reviewNote = "Not reviewed: missing relevant supporting data"; },
    list => { list[0].evidenceStatus = "verified"; list[0].evidenceRefs = ["invented"]; },
    list => { list[0].evidenceStatus = "verified"; },
    list => { list[0].evidenceStatus = "not_applicable"; list[0].evidenceRefs = ["mobileUx"]; },
  ]) {
    const invalid = structuredClone(valid);
    edit(invalid);
    assert.equal(hasCanonicalCouncilSeats("website", invalid, ["mobileUx"]), false);
  }
  valid[24].evidenceStatus = "not_applicable";
  valid[24].evidenceRefs = ["mobileUx"];
  assert.ok(hasCanonicalCouncilSeats("website", valid, ["mobileUx"]));
});

test("a bounded independent reviewer can withhold exact repairs and veto an unsupported synthesis", async () => {
  const repair = { findingId: "C1", sourceFindingIds: ["S1"], affectedPaths: ["services/example.js"],
    classification: "code_fix", exactRemediation: "Correct the observed flag on the fixture", verificationMethod: "Run the exact regression test" };
  const report = { synthesisState: "Complete", masterIssueLedger: [repair] };
  const originals = new Map([["S1", { affectedPaths: repair.affectedPaths, evidence: ["Observed fixture mismatch"] }]]);
  let calls = 0;
  const withheld = await verifyCouncilIndependently("content", report, originals, {}, async (route, options) => {
    calls++;
    assert.equal(route, "auditEvidenceReview");
    assert.equal(options.maxRetries, 0);
    const docket = JSON.parse(options.messages[1].content);
    assert.deepEqual(docket.proposedRepairs[0].sourceFindings[0].paths, repair.affectedPaths);
    return JSON.stringify({ verdict: "pass", reason: "The report can pass with the proposed edit held for human review.", approvedFindingIds: [] });
  });
  assert.equal(calls, 1);
  assert.equal(applyCouncilVerification(report, withheld).synthesisState, "Complete");
  assert.deepEqual(applyCouncilVerification(report, withheld).masterIssueLedger[0].affectedPaths, []);

  for (const response of [
    { verdict: "hold", reason: "The available evidence does not support the material claim.", approvedFindingIds: [] },
    { verdict: "pass", reason: "The available evidence does not support the material claim.", approvedFindingIds: ["fabricated-id"] },
    null,
  ]) {
    const decision = await verifyCouncilIndependently("content", report, originals, {}, async () => {
      if (response === null) throw new Error("No capacity");
      return JSON.stringify(response);
    });
    const held = applyCouncilVerification(report, decision);
    assert.equal(held.synthesisState, "Incomplete");
    assert.equal(held.masterIssueLedger[0].classification, "manual_review");
  }
  const approved = await verifyCouncilIndependently("content", report, originals, {}, async () =>
    JSON.stringify({ verdict: "pass", reason: "The original finding supports this exact fix with regression coverage.", approvedFindingIds: ["C1"] }));
  assert.equal(applyCouncilVerification(report, approved).masterIssueLedger[0].classification, "code_fix");
  assert.ok(isExactCouncilPath("services/example.js"));
  for (const invalid of ["../services/test.js", "services/./test.js", "/root/file", "C:\\file", "https://test/file", "foo/**"]) {
    assert.equal(isExactCouncilPath(invalid), false);
  }
});

test("Friday preparation and weekly series receipts are attributed to the original London target day", () => {
  const scheduled = { scheduledDateTime: "2026-07-11 10:30", post: { content: "Saturday editorial copy" },
    targeting: { targetedAccounts: [{ id: "account-1", platform: "facebook" }] },
    zernioResponse: { post: { id: "post-1", status: "scheduled", scheduledFor: "2026-07-11T09:30:00Z",
      platforms: [{ platform: "facebook", accountId: "account-1", status: "scheduled" }] } } };
  const operations = { receipts: [
    { id: "2026-07-10:friday-am", results: [
      { name: "blotato-saturday-am", path: "/blotato/weekend/saturday/am/schedule", status: 202, result: { duplicatePrevented: true } },
      { name: "zernio-saturday", path: "/zernio/daily/saturday", result: scheduled },
    ] },
  ] };
  const mast = { recentResults: [{ job: "zernio-weekly-mini-series", runKey: "series:Europe/London:2026-07-06:14:30", asyncId: "series-id" }] };
  const jobs = { jobs: [{ sessionId: "series-id", result: { posts: [
    { ...scheduled, index: 5, day: "saturday", publishDate: "2026-07-11",
      scheduledDateTime: "2026-07-12 10:30", failed: true, rolledBack: true },
  ] } }] };
  const publication = { platform: "facebook", accountId: "account-1", status: "published", postId: "post-1",
    platformPostId: "live-1", observedPublishedAt: "2026-07-11T10:00:00Z", observedAt: "2026-07-12T12:00:00Z" };
  const report = reconcilePublishingEvidence({ period: { fromDate: "2026-07-11", toDate: "2026-07-11" }, mast, operations, jobs,
    analytics: [publication], now: new Date("2026-07-12T12:00:00Z") });
  const slots = Object.fromEntries(report.slots.map(slot => [slot.slot, slot]));
  assert.equal(slots["zernio-saturday"].preparationDate, "2026-07-10");
  // The configured Instagram destination cannot disappear because only a
  // Facebook receipt survived. Its individual Facebook proof is retained.
  assert.equal(slots["zernio-saturday"].status, "unverified");
  assert.equal(slots["zernio-saturday"].destinations.includes("instagram:unverified-account"), true);
  assert.equal(slots["zernio-saturday"].platforms[0].published, "confirmed");
  assert.equal(slots["blotato-saturday-am"].status, "unverified");
  assert.equal(slots["blotato-saturday-am"].creation, "unverified");
  assert.equal(slots["ebook-saturday"].preparationDate, "2026-07-06");
  assert.equal(slots["mini-series-5"].targetDate, "2026-07-11");
  assert.equal(slots["mini-series-5"].status, "failed");
  assert.equal(slots["mini-series-5"].platforms[0].published, "unverified");
  assert.ok(!slots["zernio-sunday"] && !slots["zernio-blog-social"]);
});

test("publishing audit admits the live-size operations ledger within a dedicated read limit", async () => {
  const observedBytes = 35587283;
  const limits = {};
  const report = await loadPublishingEvidence({}, async (key, options) => {
    limits[key] = options.maxBytes;
    if (key.endsWith("/operation-window-state.json") && observedBytes > options.maxBytes) throw new Error("R2 read limit");
    return {};
  });
  assert.equal(report.sources.operations, "available");
  assert.equal(limits["state/operation-window-state.json"], 64 * 1024 * 1024);
  assert.equal(limits["state/mast/scheduler-state.json"], 16 * 1024 * 1024);
});
