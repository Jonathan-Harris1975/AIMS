import test from "node:test";
import assert from "node:assert/strict";
import { operationWindowPollStatus, evaluateOperationWindowClaim, operationTaskSucceeded, reusableOperationTaskResults, sameDayBackstopAllowance,
  NEWSLETTER_RECOVERY_REVISION } from "../services/ops/operationWindowState.js";

test("RSS rewrite publishes verified source material even when its result lacks an ok flag", () => {
  const confirmed = { name: "rss-rewrite", ok: true, asyncJob: {
    status: "completed", result: { totalItems: 1, rewrittenItems: 4,
      phase3Quality: { status: "ALL_PASSED_AUTO_PUBLISH", failed: 0 } },
  } };
  assert.equal(operationTaskSucceeded(confirmed), true);
  assert.equal(operationTaskSucceeded({ ...confirmed, asyncJob: { ...confirmed.asyncJob, status: "running" } }), false);
  assert.equal(operationTaskSucceeded({ ...confirmed, asyncJob: { status: "completed",
    result: { rewrittenItems: 4, phase3Quality: { status: "HAS_QUARANTINED_ITEMS", failed: 1 } } } }), false);
  assert.equal(operationTaskSucceeded({ ...confirmed, asyncJob: { status: "completed",
    result: { rewrittenItems: 0, phase3Quality: { status: "ALL_PASSED_AUTO_PUBLISH", failed: 0 } } } }), false);
});

const nowMs = Date.parse("2026-10-30T11:58:00Z");
const staleAfterMs = 30 * 60_000;
const options = { nowMs, staleAfterMs };
function interrupted() {
  return { id: "2026-10-30:friday-am", executionId: "old-process", status: "running", attempt: 3,
    updatedAt: "2026-10-30T11:00:00Z", startedAt: "2026-10-30T10:34:00Z", failures: 1,
    recoveryRevision: "newsletter-structured-recovery-2026-10-30-v1",
    results: [{ name: "blotato-am", ok: true, result: { ok: true, confirmedChannels: 4 } },
      { name: "newsletter-generate", ok: false, result: { ok: false } }] };
}

test("polling an interrupted run releases MAST's eight-hour wait without changing durable state", () => {
  const receipt = interrupted(); const before = structuredClone(receipt);
  const status = operationWindowPollStatus(receipt, options);
  assert.equal(status.status, "failed");
  assert.equal(status.terminal, true);
  assert.equal(status.retryable, true);
  assert.equal(status.interrupted, true);
  assert.equal(status.previousStatus, "running");
  assert.equal(status.updatedAt, receipt.updatedAt);
  assert.deepEqual(receipt, before);
  const claim = evaluateOperationWindowClaim(receipt, { ...options, allowRecovery: true,
    recoveryRevision: NEWSLETTER_RECOVERY_REVISION });
  assert.equal(claim.claimable, true);
  assert.equal(claim.revisionRecovery, true);
  assert.deepEqual(reusableOperationTaskResults(receipt).map(r => r.name), ["blotato-am"]);
});

test("fresh heartbeats, terminal runs and disabled timeout detection remain untouched", () => {
  for (const receipt of [
    { ...interrupted(), updatedAt: "2026-10-30T11:57:30Z" },
    { ...interrupted(), status: "completed", failures: 0 },

    { ...interrupted(), updatedAt: "invalid", startedAt: "invalid" },
  ]) assert.equal(operationWindowPollStatus(receipt, options), receipt);
  const receipt = interrupted();
  assert.equal(operationWindowPollStatus(receipt, { ...options, staleAfterMs: 0 }), receipt);
  assert.equal(operationWindowPollStatus(null, options), null);
});

test("accepted work with no heartbeat uses start time; disabled recovery is explicitly terminal", () => {
  const status = operationWindowPollStatus({ ...interrupted(), status: "accepted", updatedAt: null },
    { ...options, allowRecovery: false });
  assert.equal(status.status, "failed");
  assert.equal(status.terminal, true);
  assert.equal(status.retryable, false);
});

test("the live status route exposes interruption and leaves the receipt available for normal reclaim", async () => {
  const [{ default: express }, { default: request }, { default: router }, state] = await Promise.all([
    import("express"), import("supertest"), import("../services/ops/index.js"),
    import("../services/shared/utils/stateFile.js"),
  ]);
  const previous = await state.readJsonStateFresh("operation-window-state.json", { receipts: [] });
  const receipt = { ...interrupted(), updatedAt: new Date(Date.now() - 60 * 60_000).toISOString() };
  const app = express(); app.use("/ops", router);
  try {
    state.writeJsonState("operation-window-state.json", { receipts: [receipt] });
    await state.flushStateWrites({ throwOnError: true });
    const response = await request(app).get(`/ops/jobs/${encodeURIComponent(receipt.id)}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.body.job.status, "failed");
    assert.equal(response.body.job.retryable, true);
    const saved = await state.readJsonStateFresh("operation-window-state.json", { receipts: [] });
    assert.deepEqual(saved.receipts, [receipt], "GET never claims, completes or restarts provider work");
  } finally {
    state.writeJsonState("operation-window-state.json", previous);
    await state.flushStateWrites({ throwOnError: true });
  }
});


test("a settled failure advertises a deployment recovery only when the durable claim permits it", () => {
  // Isolate the revision allowance before the first scheduled recovery opens.
  const preBackstop = { ...options, nowMs: Date.parse("2026-10-30T06:20:00Z") };
  const receipt = { ...interrupted(), status: "completed-with-failures", terminal: true,
    finishedAt: "2026-10-30T05:00:00Z" };
  const available = operationWindowPollStatus(receipt, { ...preBackstop, recoveryRevision: NEWSLETTER_RECOVERY_REVISION });
  assert.equal(available.status, "completed-with-failures");
  assert.equal(available.recoveryAvailable, true);
  assert.equal(available.retryable, true);
  assert.equal(operationWindowPollStatus({ ...receipt, recoveryRevision: NEWSLETTER_RECOVERY_REVISION },
    { ...preBackstop, recoveryRevision: NEWSLETTER_RECOVERY_REVISION }).recoveryAvailable, undefined);
  assert.equal(operationWindowPollStatus(receipt, { ...preBackstop, allowRecovery: false,
    recoveryRevision: NEWSLETTER_RECOVERY_REVISION }).recoveryAvailable, undefined);
  assert.equal(operationWindowPollStatus({ ...receipt, finishedAt: "2026-10-30T06:19:45Z" },
    { ...preBackstop, recoveryRevision: NEWSLETTER_RECOVERY_REVISION }).recoveryAvailable, undefined);
});

test("an incomplete or ambiguous skip cannot count as finished content", () => {
  const confirmed = { name: "blog-social", ok: true,
    result: { ok: true, skipped: true, existing: { sessionId: "previous-complete" } } };
  const missingSource = { name: "blog-social", ok: true,
    result: { ok: true, skipped: true, reason: "source_not_ready" } };
  const skippedPublish = { name: "zernio-tuesday", ok: true,
    result: { ok: true, skipped: true, reason: "still_owned_by_another_job" } };
  const acceptedOnly = { name: "newsletter-send", ok: true,
    result: { ok: true, status: "accepted" } };
  const confirmedDelivery = { name: "newsletter-send", ok: true,
    result: { ok: true, skipped: true, status: "already_dispatched" } };
  const intentionalDisable = { name: "newsletter-generate", ok: true,
    skipped: true, reason: "newsletter-disabled-by-configuration" };

  assert.equal(operationTaskSucceeded({ name: "newsletter-send", ok: true }), false,
    "bare transport success must not be reused as published content");
  assert.equal(operationTaskSucceeded({ name: "newsletter-send", ok: true, result: null }), false);
  assert.equal(operationTaskSucceeded({ name: "zernio-tuesday", ok: true,
    result: { ok: true, skipped: true, scheduled: true } }), false,
    "scheduled but unconfirmed is not already published");
  const partialPodcast = { name: "podcast", ok: true, warning: true,
    nonRetryablePartialPublication: true, result: { ok: true, status: "running" },
    asyncJob: { result: { ok: false, partialFailure: true } } };
  assert.equal(operationTaskSucceeded(partialPodcast), true,
    "previously submitted podcast must be preserved for reconciliation rather than replayed");
  assert.equal(operationTaskSucceeded({ ...partialPodcast, name: "zernio-tuesday" }), false,
    "the podcast partial-publication exception must not apply to other services");
  assert.equal(operationTaskSucceeded(confirmed), true);
  assert.equal(operationTaskSucceeded(missingSource), false);
  assert.equal(operationTaskSucceeded(skippedPublish), false);
  assert.equal(operationTaskSucceeded(acceptedOnly), false);
  assert.equal(operationTaskSucceeded(confirmedDelivery), true);
  assert.equal(operationTaskSucceeded(intentionalDisable), true);
  assert.equal(operationTaskSucceeded({ name: "zernio-friday", ok: true,
    result: { ok: true, status: "partial", partialFailure: true } }), false);
  const prior = { results: [confirmed, missingSource, skippedPublish,
    acceptedOnly, confirmedDelivery, intentionalDisable] };
  assert.deepEqual(reusableOperationTaskResults(prior).map((entry) => entry.name),
    ["blog-social", "newsletter-send", "newsletter-generate"]);
});

test("operation orchestration fails uncertain successful HTTP skips rather than caching them", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../services/ops/index.js", import.meta.url), "utf8");
  assert.match(source, /reason: "content-task-completion-unverified", retryable: true/);
  assert.match(source, /operationDependencyReady = \(dependency\) => operationTaskSucceeded\(dependency\)/);
  assert.match(source, /if \(taskResult\.ok && !operationTaskSucceeded\(taskResult\)\)/);
});

test("completion requires positive evidence and never mistakes future scheduling for completed work", () => {
  assert.equal(operationTaskSucceeded({ name: "sync", ok: true }), false);
  assert.equal(operationTaskSucceeded({ name: "sync", ok: true, result: { ok: true } }), true);
  assert.equal(operationTaskSucceeded({ name: "sync", ok: true, result: { ready: true } }), true);
  assert.equal(operationTaskSucceeded({ name: "social", ok: true,
    result: { skipped: true, scheduled: true } }), false);
  assert.equal(operationTaskSucceeded({ name: "social", ok: true,
    result: { skipped: true, alreadyScheduled: true } }), true);
});

test("a partially published podcast is retained only with its warning marker", () => {
  assert.equal(operationTaskSucceeded({ name: "podcast", ok: true,
    nonRetryablePartialPublication: true, warning: true }), true);
  assert.equal(operationTaskSucceeded({ name: "podcast", ok: true,
    nonRetryablePartialPublication: true, warning: false }), false);
});

test("late recovery returns no allowance when London date parts are incomplete", () => {
  const DateTimeFormat = Intl.DateTimeFormat;
  Intl.DateTimeFormat = class {
    formatToParts() { return [{ type: "year", value: "2026" }, { type: "day", value: "13" }]; }
  };
  try {
    const receipt = { id: "2026-11-13:friday-am", window: "friday-am" };
    assert.equal(sameDayBackstopAllowance(receipt, Date.parse("2026-11-13T15:45:00Z")), 0);
  } finally {
    Intl.DateTimeFormat = DateTimeFormat;
  }
});

test("RSS terminal phase-three evidence unblocks downstream content and pending acknowledgements do not", () => {
  const finished = { name: "rss-rewrite", ok: true, asyncStatus: "completed",
    result: { ok: true, status: "running" }, asyncJob: { job: { result: {
      rewrittenItems: 4, phase3Quality: { status: "ALL_PASSED_AUTO_PUBLISH", passed: 1, failed: 0 },
    } } } };
  assert.equal(operationTaskSucceeded(finished), true);
  assert.equal(operationTaskSucceeded({ ...finished, asyncStatus: "running" }), false);
  assert.equal(operationTaskSucceeded({ ...finished, asyncJob: { job: { result: {
    rewrittenItems: 4, phase3Quality: { status: "HAS_FAILURES", passed: 0, failed: 1 },
  } } } }), false);
});

test("early content recovery slots each reserve exactly one bounded extra attempt", () => {
  const id = "2026-11-13:friday-am";
  const failed = { id, window: "friday-am", status: "completed-with-failures",
    attempt: 3, recoveryRevision: NEWSLETTER_RECOVERY_REVISION,
    finishedAt: "2026-11-13T05:55:00Z",
    results: [{ name: "newsletter-generate", ok: false, retryable: true }] };
  const check = (receipt, time) => evaluateOperationWindowClaim(receipt, {
    nowMs: Date.parse(`2026-11-13T${time}:00Z`),
    allowRecovery: true, maxAttempts: 3, recoveryCooldownMs: 60_000,
    recoveryRevision: NEWSLETTER_RECOVERY_REVISION,
  });

  assert.equal(sameDayBackstopAllowance(failed, Date.parse("2026-11-13T06:29:00Z")), 0);
  assert.equal(check(failed, "06:29").claimable, false);
  assert.equal(sameDayBackstopAllowance(failed, Date.parse("2026-11-13T06:30:00Z")), 1);
  assert.deepEqual({ allowed: check(failed, "06:30").claimable,
    attempt: check(failed, "06:30").attempt }, { allowed: true, attempt: 4 });
  const fourthAttempt = { ...failed, attempt: 4, finishedAt: "2026-11-13T06:40:00Z" };
  assert.equal(check(fourthAttempt, "07:30").claimable, false);
  assert.equal(check(fourthAttempt, "08:24").claimable, false);
  assert.equal(sameDayBackstopAllowance(fourthAttempt, Date.parse("2026-11-13T08:25:00Z")), 2);
  assert.equal(check(fourthAttempt, "08:25").attempt, 5);
  const fifthAttempt = { ...failed, attempt: 5, finishedAt: "2026-11-13T21:30:00Z" };
  assert.equal(check(fifthAttempt, "22:00").claimable, false);
  assert.equal(sameDayBackstopAllowance(failed, Date.parse("2026-11-14T06:30:00Z")), 0);

  const podcast = { ...failed, id: "2026-11-13:friday-pm", window: "friday-pm" };
  assert.equal(sameDayBackstopAllowance(podcast, Date.parse("2026-11-13T10:29:00Z")), 0);
  assert.equal(sameDayBackstopAllowance(podcast, Date.parse("2026-11-13T10:30:00Z")), 1);
  assert.equal(check(podcast, "10:30").attempt, 4);
  assert.equal(check({ ...podcast, attempt: 4, finishedAt: "2026-11-13T10:40:00Z" }, "13:00").attempt, 5);
  assert.equal(sameDayBackstopAllowance(podcast, Date.parse("2026-11-13T13:00:00Z")), 2);
  const monday = { ...failed, id: "2026-07-06:monday-am", window: "monday-am" };
  assert.equal(sameDayBackstopAllowance(monday, Date.parse("2026-07-06T07:24:00Z")), 1);
  assert.equal(sameDayBackstopAllowance(monday, Date.parse("2026-07-06T07:25:00Z")), 2);
  assert.equal(sameDayBackstopAllowance({ ...failed, window: "unrecognised" },
    Date.parse("2026-11-13T22:00:00Z")), 0);
  assert.equal(sameDayBackstopAllowance({ ...failed, id: "2026-11-12:thursday-am" },
    Date.parse("2026-11-13T21:20:00Z")), 0);
});
