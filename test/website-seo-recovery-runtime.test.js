import test from "node:test";
import assert from "node:assert/strict";
import { recoverWebsiteSeo } from "../scripts/recoverWebsiteSeo.js";
import { websiteRecoveryDigest, websiteSeoRecoveryIds } from "../audits/utils/websiteSeoRecovery.js";

function setup() {
  const sessionId = "AUD-WEBSITE-acceptance-cea52942ed8f4a12-website";
  const ids = websiteSeoRecoveryIds(sessionId);
  const report = { sessionId, reportStatus: "incomplete" };
  const parent = { sessionId, websiteUrl: "https://jonathan-harris.online", status: "failed",
    finalReportKeys: { json: `audits/website/2026-12/${sessionId}/website-audit.json` } };
  const calls = []; let receipt = null, failPost = false;
  const response = (status, value) => ({ status, ok: status >= 200 && status < 300, async json() { return structuredClone(value); } });
  const args = { action: "start", sessionId, originalReportDigest: websiteRecoveryDigest(report),
    expectedSha: "a".repeat(40), runtimeSha: "a".repeat(40), apiKey: "isolated-fixture-only", port: 3456,
    read: async ({ key }) => { assert.equal(key, parent.finalReportKeys.json); return structuredClone(report); },
    request: async (url, options) => {
      calls.push({ url, method: options.method || "GET" });
      assert.equal(new URL(url).origin, "http://127.0.0.1:3456");
      assert.equal(options.redirect, "error"); assert.ok(options.signal);
      assert.equal(options.headers.Authorization, "Bearer isolated-fixture-only");
      if (options.method === "POST") {
        assert.deepEqual(JSON.parse(options.body), { reason: "exact-analysis-inputs-unavailable", originalReportDigest: websiteRecoveryDigest(report) });
        assert.equal(options.headers["X-Idempotency-Key"], `website-seo-recovery:${sessionId}`);
        receipt = { originalSessionId: sessionId, sessionId: ids.sessionId, outcome: "in-progress-or-dispatch-uncertain",
          dispatch: { status: "uncertain" }, analysis: { status: "pending" }, finalisation: { status: "pending" }, source: { status: "pending" } };
        if (failPost) throw new Error("response lost after claim");
        return response(202, { accepted: true, originalSessionId: sessionId, sessionId: ids.sessionId, sourceDispatchStatus: "uncertain" });
      }
      if (url.endsWith("/seo-recovery")) return receipt ? response(200, receipt) : response(404, {});
      return response(200, { job: parent });
    } };
  return { args, calls, parent, report, setReceipt(value) { receipt = value; }, loseResponse() { failPost = true; } };
}

test("none is a no-op and unknown actions, unverified runtime revisions and wrong report digests cannot spend", async () => {
  let calls = 0;
  assert.equal((await recoverWebsiteSeo({ action: "none", request: async () => { calls++; } })).outcome, "not-requested");
  assert.equal(calls, 0);
  for (const patch of [{ action: "arbitrary" }, { expectedSha: "b".repeat(40) }, { runtimeSha: undefined },
    { sessionId: "../other" }, { originalReportDigest: "bad" }, { port: "3456/elsewhere" }]) {
    const f = setup(); await assert.rejects(recoverWebsiteSeo({ ...f.args, ...patch })); assert.equal(f.calls.length, 0);
  }
  const f = setup();
  await assert.rejects(recoverWebsiteSeo({ ...f.args, originalReportDigest: "0".repeat(64) }), /digest mismatch/);
  assert.equal(f.calls.filter(call => call.method === "POST").length, 0);
});

test("runtime start uses one fixed loopback POST for the actual original failure and reports only bounded evidence", async () => {
  const f = setup(); const result = await recoverWebsiteSeo(f.args);
  assert.equal(result.outcome, "accepted-not-yet-complete"); assert.equal(result.originalSessionId, f.parent.sessionId);
  assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
  assert.ok(f.calls.every(call => call.url.startsWith("http://127.0.0.1:3456/audits/website/jobs/")));
  assert.equal(JSON.stringify(result).includes(f.args.apiKey), false);
  await recoverWebsiteSeo(f.args);
  assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
});

test("a lost start response performs read-only reconciliation; workflow retry cannot dispatch another source", async () => {
  const f = setup(); f.loseResponse();
  const result = await recoverWebsiteSeo(f.args);
  assert.equal(result.ok, false); assert.equal(result.outcome, "start-uncertain-inspect-only");
  assert.equal(f.calls.at(-1).method, "GET");
  assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
  const retry = await recoverWebsiteSeo(f.args);
  assert.equal(retry.admitted, true); assert.equal(retry.sourceDispatchStatus, "uncertain");
  assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
});

test("inspect never starts work and successful/accepted/foreign original parents cannot be relabelled", async () => {
  const f = setup(); const result = await recoverWebsiteSeo({ ...f.args, action: "inspect" });
  assert.equal(result.outcome, "not-admitted"); assert.equal(f.calls.filter(call => call.method === "POST").length, 0);
  for (const patch of [{ status: "completed" }, { ramsDispatch: { runId: "accepted" } }, { sessionId: "other" }, { linkedRecovery: {} }]) {
    const other = setup(); Object.assign(other.parent, patch);
    await assert.rejects(recoverWebsiteSeo(other.args), /real original Website failure/);
    assert.equal(other.calls.filter(call => call.method === "POST").length, 0);
  }
});
