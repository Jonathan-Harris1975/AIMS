import test from "node:test";
import assert from "node:assert/strict";
import { coordinateMonthlyAudit, isVerifiedMonthlyCompletion, monthlyAuditTrigger } from "../audits/utils/monthlyAuditRecovery.js";
import { retainJob } from "../services/shared/utils/jobStatePersistence.js";

function trigger(kind, date, recovery = false, time = recovery ? "21:30" : "19:30") {
  return monthlyAuditTrigger(kind, { recovery, auditMonth: date.slice(0, 7),
    key: `${kind}-audit-${recovery ? "recovery-" : ""}pipeline:Europe/London:${date}:${time}`,
    now: new Date(`${date}T${time}:00Z`) });
}

function fixtures() {
  let state = null;
  let etag = 0;
  let legacy = null;
  const started = [];
  const resumed = [];
  const jobs = new Map();
  const store = {
    async read() { return state ? { etag, state: structuredClone(state) } : null; },
    async compareAndSet(_kind, _month, expected, next) {
      if ((state ? etag : undefined) !== expected) return false;
      etag += 1;
      state = structuredClone(next);
      return true;
    },
  };
  const deps = {
    store, findLegacy: async () => legacy, getJob: async key => jobs.get(key),
    async start(key) { started.push(key); const job = { status: "running", sessionId: key }; jobs.set(key, job); return job; },
    recoverPublished: {
      async inspect(_id, _month, job) { return job?.exactReport ? "resume-remediation" : null; },
      async run(action, key, _month, job) { resumed.push([key, action, job.ramsDispatch?.runId]); return { ...job, status: "running" }; },
    },
  };
  return { deps, jobs, started, resumed, setLegacy(job) { legacy = job; jobs.set(job.sessionId, job); } };
}

test("MAST identities bind the correct London month and approved recovery slot", () => {
  assert.ok(trigger("website", "2026-12-04"));
  assert.ok(trigger("aims", "2026-12-11"));
  for (const [kind, date] of [["website", "2026-12-05"], ["website", "2026-12-17"], ["aims", "2026-12-24"]]) {
    assert.ok(trigger(kind, date, true));
  }
  assert.equal(trigger("aims", "2026-12-05", true), null);
  assert.equal(trigger("website", "2026-12-11", true), null);
  assert.equal(trigger("website", "2026-12-05", true, "20:30"), null);
  const options = { recovery: true, key: "website-audit-recovery-pipeline:Europe/London:2027-06-05:21:30",
    auditMonth: "2027-06", now: new Date("2027-06-05T20:45:00Z") };
  assert.ok(monthlyAuditTrigger("website", options), "BST uses the local slot");
  assert.equal(monthlyAuditTrigger("website", { ...options, auditMonth: "2027-05" }), null);
  assert.equal(monthlyAuditTrigger("website", { ...options, now: new Date("2027-06-06T00:00:00Z") }), null);
});

test("concurrent primaries and a shifted configured time launch only one exact session", async () => {
  const f = fixtures();
  const t = trigger("website", "2026-12-04");
  const out = await Promise.all([coordinateMonthlyAudit(t, f.deps), coordinateMonthlyAudit(t, f.deps)]);
  assert.equal(f.started.length, 1);
  assert.ok(out.every(x => x.sessionId === f.started[0] && x.statusUrl.endsWith(f.started[0])));
  const replay = await coordinateMonthlyAudit(trigger("website", "2026-12-04", false, "20:30"), f.deps);
  assert.equal(replay.sessionId, out[0].sessionId);
  assert.equal(f.started.length, 1);
});

test("one full retry only after terminal failure; later slots cannot replay either attempt", async () => {
  const f = fixtures();
  const first = await coordinateMonthlyAudit(trigger("aims", "2026-12-11"), f.deps);
  const stillRunning = await coordinateMonthlyAudit(trigger("aims", "2026-12-12", true), f.deps);
  assert.equal(stillRunning.sessionId, first.sessionId);
  f.jobs.set(first.sessionId, { status: "failed" });
  const t = trigger("aims", "2026-12-14", true);
  const second = await Promise.all([coordinateMonthlyAudit(t, f.deps), coordinateMonthlyAudit(t, f.deps)]);
  assert.notEqual(second[0].sessionId, first.sessionId);
  assert.equal(second[0].sessionId, "content-master-monthly-2026-12-2");
  assert.ok(second.every(x => x.sessionId === second[0].sessionId));
  f.jobs.set(second[0].sessionId, { status: "failed" });
  const stopped = await coordinateMonthlyAudit(trigger("aims", "2026-12-19", true), f.deps);
  assert.equal(stopped.recoveryExhausted, true);
  assert.equal(stopped.status, "failed");
  assert.equal(f.started.length, 2);
});

test("adopt existing monthly run and recover retained exact report without paid generation", async () => {
  const f = fixtures();
  const id = "AUD-WEBSITE-operator-existing";
  f.setLegacy({ sessionId: id, status: "failed", exactReport: true, ramsDispatch: { runId: "exact-rams-receipt" } });
  const t = trigger("website", "2026-12-05", true);
  const receipts = await Promise.all([coordinateMonthlyAudit(t, f.deps), coordinateMonthlyAudit(t, f.deps)]);
  assert.ok(receipts.every(x => x.sessionId === id));
  assert.deepEqual(f.resumed, [[id, "resume-remediation", "exact-rams-receipt"]]);
  assert.equal(f.started.length, 0);
});

test("a missed primary is backfilled once, but an ambiguous old accepted handoff is never replayed", async () => {
  const f = fixtures();
  const result = await coordinateMonthlyAudit(trigger("website", "2026-12-05", true), f.deps);
  assert.equal(result.started, true);
  f.jobs.set(result.sessionId, { status: "failed", ramsDispatch: { runId: "unresolved-existing" } });
  const stopped = await coordinateMonthlyAudit(trigger("website", "2026-12-07", true), f.deps);
  assert.equal(stopped.recoveryExhausted, true);
  assert.equal(f.started.length, 1);
});

test("retained monthly terminal evidence outlives ordinary job status TTL", () => {
  const completed = { type: "audit:website", status: "completed", updatedAt: "2026-12-04T22:30:00Z" };
  assert.equal(retainJob(completed, Date.parse("2026-12-17T21:30:00Z")), false);
  assert.equal(retainJob({ ...completed, auditMonth: "2026-12" }, Date.parse("2026-12-17T21:30:00Z")), true);
});


test("a completed label is not proof; verify actual output and same-run RAMS deployment or no-work", () => {
  const base = { status: "completed", synthesisState: "Complete", sourceStageHealth: { ok: true },
    finalReportPdfUrl: "pdf", finalReportHtmlUrl: "html", finalReportJsonUrl: "json", finalReportKeys: { json: "exact.json" } };
  assert.equal(isVerifiedMonthlyCompletion("website", base), false);
  const complete = { ...base, ramsDispatch: { status: "completed", runId: "run-123",
    completion: { status: "completed", runId: "run-123", pipeline: "website", batches: [], manualReview: [],
      auditJsonKey: "exact.json", completionBasis: "no actionable findings" } } };
  assert.equal(isVerifiedMonthlyCompletion("website", complete), true);
  assert.equal(isVerifiedMonthlyCompletion("website", { ...complete, synthesisState: "Incomplete" }), false);
  assert.equal(isVerifiedMonthlyCompletion("website", { ...complete, ramsDispatch: { ...complete.ramsDispatch, runId: "another" } }), false);
});

test("an archived manual report is resumed in its first recovery slot without a new audit", async () => {
  const f = fixtures();
  const id = "AUD-WEBSITE-website-1796510450591";
  f.deps.findLegacy = async () => ({ sessionId: id });
  f.deps.recoverPublished.inspect = async () => "resume-remediation";
  f.deps.recoverPublished.run = async (_action, key) => ({ sessionId: key, status: "running" });
  const r = await coordinateMonthlyAudit(trigger("website", "2026-12-07", true), f.deps);
  assert.equal(r.sessionId, id);
  assert.equal(r.recovery, "resume-remediation");
  assert.equal(f.started.length, 0);
});

test("configured hold on retained report never becomes a second paid source attempt", async () => {
  const f = fixtures();
  const id = "AUD-WEBSITE-retained";
  f.setLegacy({ sessionId: id, status: "failed", phase: "remediation-disabled", exactReport: true });
  f.deps.recoverPublished.inspect = async () => "hold-remediation-disabled";
  const held = await coordinateMonthlyAudit(trigger("website", "2026-12-05", true), f.deps);
  assert.equal(held.recoveryHeld, "hold-remediation-disabled");
  assert.equal(held.sessionId, id);
  assert.equal(f.started.length, 0);
  // If the existing configuration later becomes ready, the same verified
  // report can resume in place without consuming another source attempt.
  f.deps.recoverPublished.inspect = async () => "resume-remediation";
  const r = await coordinateMonthlyAudit(trigger("website", "2026-12-07", true), f.deps);
  assert.equal(r.sessionId, id);
  assert.deepEqual(f.resumed.map(x => x.slice(0, 2)), [[id, "resume-remediation"]]);
});

test("Content Master adoption accepts dotted and longer pre-existing safe session IDs", async () => {
  const f = fixtures();
  const id = "operator.audit.2026-12." + "x".repeat(100);
  f.setLegacy({ sessionId: id, status: "running" });
  const r = await coordinateMonthlyAudit(trigger("aims", "2026-12-12", true), f.deps);
  assert.equal(r.sessionId, id);
  assert.equal(r.status, "running");
  assert.equal(f.started.length, 0);
});

test("uncertain archived report evidence blocks fresh paid source admission", async () => {
  const f = fixtures();
  f.deps.findLegacy = async () => { throw new Error("Saved monthly audit report identity mismatch"); };
  await assert.rejects(coordinateMonthlyAudit(trigger("website", "2026-12-05", true), f.deps), /report identity mismatch/);
  assert.equal(f.started.length, 0);
  assert.equal(await f.deps.store.read(), null);
});

test("an ambiguous recovery response consumes its slot without replaying work", async () => {
  const f = fixtures();
  const id = "AUD-WEBSITE-recovery-uncertain";
  f.setLegacy({ sessionId: id, status: "failed", exactReport: true, ramsDispatch: { runId: "original-run" } });
  const run = f.deps.recoverPublished.run;
  f.deps.recoverPublished.run = async (...args) => {
    assert.equal((await f.deps.store.read()).state.actions[0].sessionId, id);
    await run(...args);
    throw new Error("handoff response lost");
  };
  const t = trigger("website", "2026-12-05", true);
  await assert.rejects(coordinateMonthlyAudit(t, f.deps), /handoff response lost/);
  assert.equal((await coordinateMonthlyAudit(t, f.deps)).reused, true);
  f.deps.recoverPublished.run = run;
  const next = await coordinateMonthlyAudit(trigger("website", "2026-12-07", true), f.deps);
  assert.equal(next.sessionId, id);
  assert.deepEqual(f.resumed.map(row => row[2]), ["original-run", "original-run"]);
  assert.equal(f.started.length, 0);
});

test("two exhausted full attempts retain only one persistent Content finalisation action", async () => {
  const f = fixtures();
  const first = await coordinateMonthlyAudit(trigger("aims", "2026-12-11"), f.deps);
  f.jobs.set(first.sessionId, { status: "failed" });
  const second = await coordinateMonthlyAudit(trigger("aims", "2026-12-12", true), f.deps);
  f.jobs.set(second.sessionId, { status: "failed" });
  f.deps.recoverPublished.inspect = async () => "resume-content-finalisation";
  const recovery = trigger("aims", "2026-12-14", true);
  await Promise.all([coordinateMonthlyAudit(recovery, f.deps), coordinateMonthlyAudit(recovery, f.deps)]);
  assert.equal(f.resumed.length, 1);
  assert.equal(f.started.length, 2);
  const later = await coordinateMonthlyAudit(trigger("aims", "2026-12-19", true), f.deps);
  assert.equal(later.recoveryHeld, "hold-content-finalisation-allowance-exhausted");
  assert.equal(f.resumed.length, 1);
  assert.equal((await f.deps.store.read()).state.attempts.length, 2);
});
