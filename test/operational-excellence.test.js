import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

process.env.APP_TMP_DIR = `/tmp/aims-excellence-${process.pid}-${randomUUID()}`;
process.env.ALLOW_EPHEMERAL_STATE = "true";
process.env.STATE_BACKEND = "local";
process.env.OPS_ALERT_WEBHOOK_URL = "https://hive.example.test/ops/events";
process.env.OPS_ALERT_WEBHOOK_TOKEN = "test-only-token";
process.env.NODE_ENV = "production";
process.env.KOYEB_GIT_SHA = "a".repeat(40);

const { recordJobTransition, recordProviderOutcome, getOperationalExcellenceSnapshot, flushOperationalEventOutbox } = await import("../services/shared/utils/operationalExcellence.js");

test("professional excellence metrics record recovery and provider outcomes", () => {
  const base = { type: "audit", sessionId: "session-1", attempt: 2, updatedAt: new Date().toISOString() };
  recordJobTransition({ ...base, status: "running" }, { ...base, status: "completed", finishedAt: new Date().toISOString() });
  recordProviderOutcome({ routeKey: "audit", provider: "primary", ok: true, durationMs: 125 });
  recordProviderOutcome({ routeKey: "audit", provider: "primary", ok: false, durationMs: 75, status: 503 });
  const snapshot = getOperationalExcellenceSnapshot();
  assert.equal(snapshot.jobs.recoveredAfterRetry >= 1, true);
  assert.equal(snapshot.providers["audit:primary"].calls, 2);
  assert.equal(snapshot.providers["audit:primary"].failureRate, 0.5);
  assert.equal(snapshot.providers["audit:primary"].averageLatencyMs, 100);
});

test("failed AIMS scheduled operations emit a canonical, exact-revision HIVE signal", async () => {
  const originalFetch = globalThis.fetch;
  let resolveRequest;
  const request = new Promise((resolve) => { resolveRequest = resolve; });
  globalThis.fetch = async (url, options) => {
    resolveRequest({ url, options, payload: JSON.parse(options.body) });
    return { ok: true, status: 202 };
  };
  try {
    recordJobTransition(null, {
      type: "daily_blog_artwork",
      sessionId: "failed-session-1",
      attempt: 1,
      status: "failed",
      finishedAt: new Date().toISOString(),
      error: { message: "provider detail should not be forwarded" },
    });
    const sent = await request;
    assert.equal(sent.url, "https://hive.example.test/ops/events");
    assert.equal(sent.payload.source, "aims_runtime");
    assert.equal(sent.payload.service, "Jonathan-Harris1975/AIMS");
    assert.equal(sent.payload.environment, "production");
    assert.equal(sent.payload.status, "failure");
    assert.equal(sent.payload.release_id, "a".repeat(40));
    assert.equal(sent.payload.event_type, "scheduled_workflow_failed");
    assert.equal(JSON.stringify(sent.payload).includes("provider detail should not be forwarded"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("failed HIVE delivery stays in the durable outbox and is retried with the same event identity", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return { ok: requests.length > 1, status: requests.length > 1 ? 202 : 503 };
  };
  try {
    recordJobTransition(null, {
      type: "daily_blog_artwork_retry",
      sessionId: "failed-session-retry",
      attempt: 1,
      status: "failed",
      finishedAt: new Date().toISOString(),
    });
    for (let attempt = 0; attempt < 20 && requests.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(requests.length, 1);
    await flushOperationalEventOutbox({ now: new Date(Date.now() + 120_000) });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].event_id, requests[1].event_id);
    assert.equal(getOperationalExcellenceSnapshot().jobs.pendingOperationalEvents.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("SAGE generic outbox retains an unverified 202 until exact durable persistence", async t => {
  const oldFetch = globalThis.fetch;
  const keys = ["AIMS_SAGE_OPS_EVENTS_ENABLED", "OPS_EVENT_AIMS_TOKEN"];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    globalThis.fetch = oldFetch;
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
  });
  process.env.AIMS_SAGE_OPS_EVENTS_ENABLED = "true";
  process.env.OPS_EVENT_AIMS_TOKEN = "a".repeat(43);
  const sent = [];
  globalThis.fetch = async (_url, options) => {
    const event = JSON.parse(options.body);
    sent.push(event);
    return Response.json({ ok: true, accepted: true, persisted: sent.length > 1,
      event: { event_id: event.event_id } }, { status: 202 });
  };
  const occurred = new Date().toISOString();
  recordJobTransition(null, {
    type: "sage_fixture", sessionId: "synthetic", status: "failed", finishedAt: occurred,
  });
  for (let attempt = 0; attempt < 20 && sent.length === 0; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(sent.length, 1);
  await flushOperationalEventOutbox();
  assert.equal(getOperationalExcellenceSnapshot().jobs.pendingOperationalEvents.length, 1);
  await flushOperationalEventOutbox({ now: new Date(Date.now() + 120_000) });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(sent[0].occurred_at, occurred);
  assert.equal(getOperationalExcellenceSnapshot().jobs.pendingOperationalEvents.length, 0);
});

test("SAGE exact acknowledgement cannot overwrite concurrent new job and provider records", async t => {
  const oldFetch = globalThis.fetch;
  const keys = ["AIMS_SAGE_OPS_EVENTS_ENABLED", "OPS_EVENT_AIMS_TOKEN"];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    globalThis.fetch = oldFetch;
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
  });
  process.env.AIMS_SAGE_OPS_EVENTS_ENABLED = "true";
  process.env.OPS_EVENT_AIMS_TOKEN = "a".repeat(43);
  let received, release;
  const serverEntered = new Promise(resolve => { received = resolve; });
  const pendingAck = new Promise(resolve => { release = resolve; });
  const sent = [];
  globalThis.fetch = async (_url, options) => {
    const event = JSON.parse(options.body);
    sent.push(event);
    if (sent.length === 1) { received(); await pendingAck; }
    return Response.json({ ok: true, accepted: true, persisted: true,
      event: { event_id: event.event_id } }, { status: 202 });
  };
  const job = { type: "sage_race", status: "failed", finishedAt: new Date().toISOString() };
  recordJobTransition(null, { ...job, sessionId: "concurrent-first" });
  await serverEntered;
  const before = getOperationalExcellenceSnapshot();
  recordJobTransition(null, { ...job, sessionId: "concurrent-second" });
  recordProviderOutcome({ routeKey: "sage-race", provider: "synthetic", ok: true });
  const inFlight = flushOperationalEventOutbox();
  release();
  await inFlight;
  const after = getOperationalExcellenceSnapshot();
  assert.equal(after.jobs.failed, before.jobs.failed + 1);
  assert.equal(after.providers["sage-race:synthetic"].calls, 1);
  assert.equal(after.jobs.pendingOperationalEvents.length, 1);
  assert.match(after.jobs.pendingOperationalEvents[0].event.event_id, /concurrent-second/);
  await flushOperationalEventOutbox();
  assert.equal(sent.length, 2);
  assert.match(sent[0].event_id, /concurrent-first/);
  assert.match(sent[1].event_id, /concurrent-second/);
  assert.equal(getOperationalExcellenceSnapshot().jobs.pendingOperationalEvents.length, 0);
});
