import test from "node:test";
import assert from "node:assert/strict";
import { collectPublishingOutcomeEvidence } from "../scripts/collectPublishingOutcomeEvidence.js";
import { evaluatePublishingSlots } from "../audits/utils/brandSocialPublishingEvidence.js";

function setup() {
  const period = { fromDate: "2026-12-07", toDate: "2026-12-13" };
  const observedAt = "2026-12-13T17:00:00Z", now = new Date(observedAt);
  const slots = ["verified", "unverified"].map(key => ({ key, scheduledAt: "2026-12-07T09:00:00Z",
    destinations: ["facebook:private-account"], receipts: key === "verified" ? [{ status: "published",
      destination: "facebook:private-account", postId: "private-provider-id", publishedAt: "2026-12-07T09:00:00Z", observedAt }] : [] }));
  const report = { schemaVersion: "social-publishing-outcomes/v1", period, observedAt, slots,
    publishingSlo: evaluatePublishingSlots(slots, now), operationWindows: [{ status: "completed" }, { status: "failed" }],
    evidence: { observedAt, ageMs: 0, status: "current" }, limitations: ["private full evidence stays in R2"],
    sourceEvidence: { operations: { observedAt, evidenceAt: "2026-12-11T16:31:00Z", ageMs: 174540000, status: "available" } },
    providerObservation: { observedAt, calls: 2, maxCalls: 48, elapsedMs: 20, maxElapsedMs: 45000 },
    privatePrompt: "untrusted-secret-field-must-not-be-emitted" };
  const archiveKey = "state/social-publishing-outcomes/2026-12-07_2026-12-13/2026-12-13T17-00-00.000Z-11111111-1111-1111-1111-111111111111.json";
  const calls = []; let lost = false, unavailable = false, cooldown = false;
  const args = { action: "inspect", ...period, expectedSha: "a".repeat(40), runtimeSha: "a".repeat(40),
    apiKey: "isolated-runtime-test-key", port: 3456, request: async (url, options) => {
      const parsed = new URL(url); calls.push({ path: parsed.pathname, method: options.method || "GET" });
      assert.equal(parsed.origin, "http://127.0.0.1:3456"); assert.equal(options.redirect, "error"); assert.ok(options.signal);
      assert.equal(options.headers.Authorization, "Bearer isolated-runtime-test-key");
      if (options.method === "POST") {
        assert.equal(parsed.pathname, "/ops/publishing-outcomes/refresh"); assert.deepEqual(JSON.parse(options.body), period);
        if (lost) throw new Error("synthetic private failure");
        return { ok: true, status: 200, json: async () => cooldown ? { started: false, reason: "bounded-refresh-cooldown", report }
          : { started: true, report, evidenceKey: archiveKey } };
      }
      assert.equal(parsed.pathname, "/ops/publishing-outcomes");
      assert.deepEqual(Object.fromEntries(parsed.searchParams), period);
      return { ok: !unavailable, status: unavailable ? 503 : 200, json: async () => report };
    } };
  return { args, calls, report, archiveKey, losePost() { lost = true; }, loseGet() { unavailable = true; }, cooldown() { cooldown = true; } };
}

test("fixed publishing helper rejects invalid dates, actions, runtime identity and loopback configuration before any request", async () => {
  const f = setup();
  assert.deepEqual(await collectPublishingOutcomeEvidence({ ...f.args, action: "none" }), { ok: true, outcome: "not-requested" });
  for (const changes of [{ action: "publish" }, { fromDate: "2026-02-30" }, { fromDate: "2026-10-01" },
    { fromDate: "" }, { toDate: "2026-12-06" }, { runtimeSha: "b".repeat(40) }, { expectedSha: "main" },
    { port: "3456/other" }, { apiKey: "" }]) await assert.rejects(collectPublishingOutcomeEvidence({ ...f.args, ...changes }));
  assert.equal(f.calls.length, 0);
});

test("inspection preserves actual evaluator counts and prints only the explicit evidence allowlist", async () => {
  const f = setup(); const result = await collectPublishingOutcomeEvidence(f.args);
  assert.equal(result.ok, true); assert.equal(result.outcome, "inspected");
  assert.equal(result.evidence.publishingSlo.due, 2); assert.equal(result.evidence.publishingSlo.onTime, 1);
  assert.equal(result.evidence.publishingSlo.missingOrUnverified, 1); assert.equal(result.evidence.publishingSlo.meetsObservedTarget, false);
  assert.equal(result.evidence.publishingSlo.unsuccessfulRate, 0.5);
  assert.equal(result.evidence.sourceEvidence.operations.evidenceAt, "2026-12-11T16:31:00Z");
  assert.equal(result.evidence.operationWindows.failed, 1);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].method, "GET");
  assert.doesNotMatch(JSON.stringify(result), /private-account|private-provider|untrusted-secret|isolated-runtime|private full evidence/);
});

test("refresh makes one reporting-only POST and identifies its existing private snapshot; cooldown cannot claim a new snapshot", async () => {
  const f = setup(); const result = await collectPublishingOutcomeEvidence({ ...f.args, action: "refresh" });
  assert.equal(result.outcome, "refreshed"); assert.equal(result.newSnapshotRetained, true); assert.equal(result.archiveKey, f.archiveKey);
  assert.deepEqual(f.calls, [{ method: "POST", path: "/ops/publishing-outcomes/refresh" }]);
  const held = setup(); held.cooldown();
  const cooldown = await collectPublishingOutcomeEvidence({ ...held.args, action: "refresh" });
  assert.equal(cooldown.outcome, "bounded-refresh-cooldown"); assert.equal(cooldown.newSnapshotRetained, false);
  assert.equal(cooldown.archiveKey, undefined); assert.equal(held.calls.length, 1);
});

test("ambiguous refresh performs only GET reconciliation and never claims a newly retained observation", async () => {
  for (const unavailable of [false, true]) {
    const f = setup(); f.losePost(); if (unavailable) f.loseGet();
    const result = await collectPublishingOutcomeEvidence({ ...f.args, action: "refresh" });
    assert.equal(result.ok, false); assert.equal(result.outcome, "refresh-uncertain-inspect-only");
    assert.equal(result.newSnapshotRetained, undefined); assert.equal(result.archiveKey, undefined);
    assert.deepEqual(f.calls.map(call => call.method), ["POST", "GET"]);
    assert.equal(result.evidence === null, unavailable);
    assert.doesNotMatch(JSON.stringify(result), /synthetic private failure/);
  }
});

test("a foreign interval or missing count cannot be presented as the requested production evidence", async () => {
  const wrong = setup(); wrong.report.period = { fromDate: "2026-12-01", toDate: "2026-12-07" };
  await assert.rejects(collectPublishingOutcomeEvidence(wrong.args), /identity is unavailable/);
  const missing = setup(); delete missing.report.publishingSlo.due;
  await assert.rejects(collectPublishingOutcomeEvidence(missing.args), /counts are unavailable/);
  assert.equal(wrong.calls.length, 1); assert.equal(missing.calls.length, 1);
});
