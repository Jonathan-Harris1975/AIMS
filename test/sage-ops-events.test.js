import assert from "node:assert/strict";
import test from "node:test";
import { sendOperationalEvent } from "../services/shared/utils/operationalExcellence.js";

const observation = {
  event_id: "aims:fixture:failure",
  event_type: "scheduled_workflow_failed",
  occurred_at: "2026-12-29T05:00:00.000Z",
  status: "failure",
  severity: "critical",
};
const token = "a".repeat(43);
const envKeys = ["AIMS_SAGE_OPS_EVENTS_ENABLED", "OPS_EVENT_AIMS_TOKEN", "OPS_ALERT_WEBHOOK_URL", "OPS_ALERT_WEBHOOK_TOKEN"];

test("SAGE mode uses only its dedicated credential, exact route and durable acknowledgement", async t => {
  const old = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const oldFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = oldFetch;
    for (const key of envKeys) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
  });
  process.env.OPS_ALERT_WEBHOOK_URL = "https://legacy.example.test/v1/ops/events";
  process.env.OPS_ALERT_WEBHOOK_TOKEN = "legacy-only";
  process.env.OPS_EVENT_AIMS_TOKEN = token;
  process.env.AIMS_SAGE_OPS_EVENTS_ENABLED = "false";
  const sent = [];
  let mode = "legacy";
  globalThis.fetch = async (url, options) => {
    const event = JSON.parse(options.body);
    sent.push({ url, options, event });
    if (mode === "legacy") return new Response(null, { status: 200 });
    return Response.json({ ok: true, accepted: true, persisted: mode !== "unpersisted",
      event: { event_id: mode === "wrong" ? "wrong" : event.event_id } }, { status: mode === "ok200" ? 200 : 202 });
  };
  assert.equal((await sendOperationalEvent(observation)).ok, true);
  assert.equal(sent[0].url, process.env.OPS_ALERT_WEBHOOK_URL);
  process.env.AIMS_SAGE_OPS_EVENTS_ENABLED = "true";
  for (const m of ["ok200", "wrong", "unpersisted", "durable"]) {
    mode = m;
    assert.equal((await sendOperationalEvent(observation)).ok, m === "durable");
  }
  for (const request of sent.slice(1)) {
    assert.equal(request.url, "https://sage.jonathan-harris.online/v1/ops/events");
    assert.equal(request.options.headers.authorization, `Bearer ${token}`);
    assert.equal(request.options.redirect, "error");
    assert.equal(request.event.event_id, observation.event_id);
    assert.equal(request.event.occurred_at, observation.occurred_at);
  }
  const count = sent.length;
  const { occurred_at: _occurred, ...oldPending } = observation;
  assert.equal((await sendOperationalEvent(oldPending)).ok, false);
  assert.equal((await sendOperationalEvent({ ...observation, source: "github" })).ok, false);
  assert.equal((await sendOperationalEvent({ ...observation, service: "MAST" })).ok, false);
  assert.equal((await sendOperationalEvent({ ...observation, event_id: "a b" })).ok, false);
  process.env.OPS_EVENT_AIMS_TOKEN = "invalid";
  assert.equal((await sendOperationalEvent(observation)).ok, false);
  assert.equal(sent.length, count);
  process.env.OPS_EVENT_AIMS_TOKEN = token;
  const monitorEvent = {
    ...observation, source: "koyeb", service: "Koyeb", event_id: "koyeb:fixture:failure",
    event_type: "koyeb_service_unhealthy", release_id: "other-service-sha",
    details: { service_id: "fixture", service_status: "unhealthy", secret: "do not send", nested: { raw: "do not send" } },
  };
  assert.equal((await sendOperationalEvent(monitorEvent)).ok, true);
  const projected = sent.at(-1).event;
  assert.equal(projected.source, "aims_runtime");
  assert.equal(projected.service, "Jonathan-Harris1975/AIMS");
  assert.equal(projected.status, "observed");
  assert.equal(projected.release_id, null);
  assert.equal(projected.event_id, monitorEvent.event_id);
  assert.equal(projected.details.observation_only, true);
  assert.doesNotMatch(JSON.stringify(projected), /do not send|other-service-sha/);
  assert.equal((await sendOperationalEvent({ ...monitorEvent, event_type: "unapproved_event" })).ok, false);
});
