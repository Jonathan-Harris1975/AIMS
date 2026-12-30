import { flushStateWrites, readJsonState, readJsonStateFresh, waitForRemoteStateHydration, writeJsonState } from "./stateFile.js";
import { warn } from "../../../logger.js";

const STATE_FILE = "professional-excellence.json";
const FAILURE_ALERT_THRESHOLD = Math.max(1, Number(process.env.AIMS_FAILURE_ALERT_THRESHOLD || 3));
const WEBHOOK_TIMEOUT_MS = Math.max(1000, Number(process.env.OPS_ALERT_TIMEOUT_MS || 8000));
const OUTBOX_MAX_ATTEMPTS = 10;
let outboxFlush;
const SAGE_OPS_URL = "https://sage.jonathan-harris.online/v1/ops/events";
const AIMS_SERVICE = "Jonathan-Harris1975/AIMS";
const MONITOR_TYPES = new Set(["koyeb_service_unhealthy", "koyeb_service_recovered", "koyeb_service_inventory_mismatch"]);

function sageOpsEnabled() {
  return process.env.AIMS_SAGE_OPS_EVENTS_ENABLED === "true";
}

function sageOpsToken() {
  const token = cleanEnv("OPS_EVENT_AIMS_TOKEN");
  return /^[A-Za-z0-9_-]{43,128}$/.test(token) && token !== cleanEnv("OPS_ALERT_WEBHOOK_TOKEN") ? token : "";
}

// Retain the original observation identity, not a new delivery-attempt identity.
function sageEvent(event) {
  if (typeof event?.event_id !== "string" || !/^[A-Za-z0-9._:/+=-]{1,160}$/.test(event.event_id)
      || typeof event.occurred_at !== "string" || !Number.isFinite(Date.parse(event.occurred_at))) return null;
  const source = event.source || "aims_runtime";
  const service = event.service || AIMS_SERVICE;
  if (source === "aims_runtime" && [AIMS_SERVICE, "AIMS"].includes(service)) {
    return { ...event, source: "aims_runtime", service: AIMS_SERVICE };
  }
  // The runtime producer may report only its own monitoring observations.
  // It must not impersonate another repository or the GitHub/Koyeb publisher.
  if (source !== "koyeb" || ![AIMS_SERVICE, "Koyeb"].includes(service)
      || !MONITOR_TYPES.has(event.event_type) || !event.event_id.startsWith("koyeb:")) return null;
  const details = event.details || {};
  const bounded = {};
  for (const key of ["service_id", "service_name", "service_status", "active_deployment_id", "repository_mapping"]) {
    if (typeof details[key] === "string") bounded[key] = details[key].slice(0, 120);
  }
  if (typeof details.configured_service_present === "boolean") bounded.configured_service_present = details.configured_service_present;
  if (Number.isSafeInteger(details.service_count) && details.service_count >= 0) bounded.service_count = details.service_count;
  return {
    event_id: event.event_id, occurred_at: event.occurred_at, source: "aims_runtime", service: AIMS_SERVICE,
    environment: "production", severity: event.severity, event_type: event.event_type, status: "observed",
    title: event.title, summary: event.summary, release_id: service === AIMS_SERVICE ? event.release_id : null,
    details: { ...bounded, observation_only: true, monitored_source: "koyeb" },
  };
}

function cleanEnv(name) {
  const value = String(process.env[name] || "").trim();
  return /^\{\{\s*secret\.[^}]+\}\}$/i.test(value) ? "" : value;
}

function emptyState() {
  return {
    version: 1,
    updatedAt: null,
    jobs: {
      queued: 0,
      started: 0,
      completed: 0,
      failed: 0,
      recoveredAfterRetry: 0,
      repeatedFailures: 0,
      failureStreakByType: {},
      lastFailure: null,
      lastSuccess: null,
      pendingOperationalEvents: [],
    },
    providers: {},
  };
}

function loadState() {
  const saved = readJsonState(STATE_FILE, emptyState());
  return {
    ...emptyState(),
    ...saved,
    jobs: { ...emptyState().jobs, ...(saved?.jobs || {}) },
    providers: saved?.providers || {},
  };
}

function saveState(state) {
  state.updatedAt = new Date().toISOString();
  writeJsonState(STATE_FILE, state);
}

export async function flushOperationalEventOutbox({ now = new Date() } = {}) {
  if (outboxFlush) return outboxFlush;
  outboxFlush = (async () => {
    const sage = sageOpsEnabled();
    // SAGE sends from the existing sole runtime writer's hydrated snapshot.
    // Capture before flushing its queued durable writes. A fresh remote read
    // here could overwrite a newer in-process cache while another job records.
    if (sage) await waitForRemoteStateHydration();
    const ownedSnapshot = sage ? loadState() : null;
    await flushStateWrites({ throwOnError: true });
    const state = ownedSnapshot || await readJsonStateFresh(STATE_FILE, emptyState());
    const pending = Array.isArray(state?.jobs?.pendingOperationalEvents)
      ? state.jobs.pendingOperationalEvents
      : [];
    if (!pending.length) return { attempted: 0, pending: 0 };
    const retained = [];
    const outcomes = new Map();
    let attempted = 0;
    for (const item of pending) {
      if (item.attempts >= OUTBOX_MAX_ATTEMPTS || new Date(item.nextAttemptAt || 0) > now) {
        retained.push(item);
        continue;
      }
      attempted += 1;
      const result = await sendOperationalEvent(item.event);
      if (result.ok) {
        if (sage) outcomes.set(JSON.stringify(item), null);
        continue;
      }
      const attempts = item.attempts + 1;
      const delayMs = Math.min(60 * 60 * 1000, 30_000 * (2 ** Math.min(attempts - 1, 7)));
      const failed = { ...item, attempts, nextAttemptAt: new Date(now.getTime() + delayMs).toISOString() };
      if (sage) outcomes.set(JSON.stringify(item), failed);
      retained.push(failed);
    }
    // Merge only exact attempted items into the CURRENT writer's state,
    // without an await between the synchronous read and write. Preserve new
    // failures and provider/job counters recorded while the HTTP call awaited.
    const latest = sage ? loadState() : state;
    const nextPending = sage ? latest.jobs.pendingOperationalEvents.flatMap(item => {
      const identity = JSON.stringify(item);
      if (!outcomes.has(identity)) return [item];
      const outcome = outcomes.get(identity);
      return outcome ? [outcome] : [];
    }) : retained;
    latest.jobs.pendingOperationalEvents = nextPending;
    const queued = writeJsonState(STATE_FILE, latest);
    if (sage && !queued) throw new Error("SAGE operational event custody write failed");
    await flushStateWrites({ throwOnError: true });
    return { attempted, pending: nextPending.length };
  })().finally(() => { outboxFlush = undefined; });
  return outboxFlush;
}

export async function sendOperationalEvent(event, { verifyPersistence = false } = {}) {
  const sage = sageOpsEnabled();
  const url = sage ? SAGE_OPS_URL : cleanEnv("OPS_ALERT_WEBHOOK_URL");
  const token = sage ? sageOpsToken() : cleanEnv("OPS_ALERT_WEBHOOK_TOKEN");
  if (sage) {
    event = sageEvent(event);
    if (!event) return { ok: false, skipped: true, reason: "sage-event-identity-unverified" };
    verifyPersistence = true;
  }
  if (!url || !token) return { ok: false, skipped: true };
  if (verifyPersistence) {
    try {
      const target = new URL(url);
      if (target.protocol !== "https:" || target.pathname !== "/v1/ops/events"
          || target.username || target.password || target.search || target.hash) return { ok: false, skipped: true };
    } catch { return { ok: false, skipped: true }; }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        source: "aims_runtime",
        service: "Jonathan-Harris1975/AIMS",
        environment: process.env.NODE_ENV || "unknown",
        occurred_at: new Date().toISOString(),
        ...event,
      }),
      ...(verifyPersistence ? { redirect: "error" } : {}),
      signal: controller.signal,
    });
    if (!verifyPersistence) return { ok: response.ok, status: response.status };
    if (response.status !== 202 || !response.body) return { ok: false, status: response.status };
    // HIVE's bounded event response may contain the redacted payload. Accept
    // only the exact durable acknowledgement; HTTP 202 by itself is not proof.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0, body = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 24_576) {
        await reader.cancel();
        return { ok: false, status: response.status };
      }
      body += decoder.decode(value, { stream: true });
    }
    const ack = JSON.parse(body + decoder.decode());
    const persisted = ack?.ok === true && ack.accepted === true && ack.persisted === true
      && ack.event?.event_id === event.event_id;
    return { ok: persisted, persisted, status: response.status };
  } catch (error) {
    warn("ops.alert.delivery.fail", { errorName: error?.name || "Error" });
    return { ok: false, error: error?.name || "Error" };
  } finally {
    clearTimeout(timer);
  }
}

export function recordJobTransition(previous, next) {
  if (!next || previous?.status === next.status && previous?.attempt === next.attempt) return;
  const state = loadState();
  const type = String(next.type || "unknown");
  if (next.status === "queued") state.jobs.queued += 1;
  if (next.status === "running") state.jobs.started += 1;
  if (next.status === "completed") {
    state.jobs.completed += 1;
    if (Number(next.attempt || 0) > 1) state.jobs.recoveredAfterRetry += 1;
    state.jobs.failureStreakByType[type] = 0;
    state.jobs.lastSuccess = { type, sessionId: next.sessionId, at: next.finishedAt || next.updatedAt };
  }
  if (next.status === "failed") {
    state.jobs.failed += 1;
    const streak = Number(state.jobs.failureStreakByType[type] || 0) + 1;
    state.jobs.failureStreakByType[type] = streak;
    state.jobs.lastFailure = {
      type,
      sessionId: next.sessionId,
      at: next.finishedAt || next.updatedAt,
      error: String(next.error?.message || "job failed").slice(0, 300),
      failureStreak: streak,
    };
    const failureEvent = {
      event_id: `aims:${type}:${next.sessionId || next.updatedAt || next.finishedAt || "unknown"}:failed`,
      occurred_at: next.finishedAt || next.updatedAt || new Date().toISOString(),
      severity: "critical",
      event_type: "scheduled_workflow_failed",
      status: "failure",
      title: `AIMS workflow ${type} failed`,
      summary: "An AIMS workflow reported a failed operation. No publishing retry is initiated by the monitor.",
      release_id: process.env.KOYEB_GIT_SHA || null,
      details: { type, sessionId: next.sessionId, attempt: next.attempt, failureStreak: streak },
    };
    state.jobs.pendingOperationalEvents = Array.isArray(state.jobs.pendingOperationalEvents)
      ? state.jobs.pendingOperationalEvents
      : [];
    if (!state.jobs.pendingOperationalEvents.some((item) => item.event?.event_id === failureEvent.event_id)) {
      state.jobs.pendingOperationalEvents.push({ event: failureEvent, attempts: 0, nextAttemptAt: new Date().toISOString() });
      state.jobs.pendingOperationalEvents = state.jobs.pendingOperationalEvents.slice(-500);
    }
    if (streak === FAILURE_ALERT_THRESHOLD) {
      state.jobs.repeatedFailures += 1;
    }
  }
  saveState(state);
  if (next.status === "failed") {
    void flushOperationalEventOutbox().catch((err) => warn("ops.alert.outbox.fail", { errorName: err?.name || "Error" }));
  }
}

export function recordProviderOutcome({ routeKey, provider, ok, durationMs, status }) {
  const state = loadState();
  const key = `${routeKey || "unknown"}:${provider || "unknown"}`;
  const current = state.providers[key] || {
    routeKey: routeKey || "unknown",
    provider: provider || "unknown",
    calls: 0,
    successes: 0,
    failures: 0,
    totalLatencyMs: 0,
    maxLatencyMs: 0,
    lastStatus: null,
    lastAt: null,
  };
  current.calls += 1;
  current.successes += ok ? 1 : 0;
  current.failures += ok ? 0 : 1;
  const latency = Math.max(0, Number(durationMs || 0));
  current.totalLatencyMs += latency;
  current.maxLatencyMs = Math.max(current.maxLatencyMs, latency);
  current.lastStatus = status || (ok ? "success" : "failed");
  current.lastOk = Boolean(ok);
  current.lastAt = new Date().toISOString();
  current.averageLatencyMs = current.calls ? Math.round(current.totalLatencyMs / current.calls) : 0;
  current.failureRate = current.calls ? Number((current.failures / current.calls).toFixed(4)) : 0;
  state.providers[key] = current;
  saveState(state);
}

export function getOperationalExcellenceSnapshot() {
  const state = loadState();
  return {
    ...state,
    service: "AIMS",
    releaseId: process.env.APP_VERSION || process.env.npm_package_version || null,
    failureAlertThreshold: FAILURE_ALERT_THRESHOLD,
    alertsConfigured: sageOpsEnabled() ? Boolean(sageOpsToken()) : Boolean(cleanEnv("OPS_ALERT_WEBHOOK_URL") && cleanEnv("OPS_ALERT_WEBHOOK_TOKEN")),
  };
}
