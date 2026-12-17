import test from "node:test";
import assert from "node:assert/strict";
import { CommsHubHousekeepingService } from "../services/comms-hub/housekeepingService.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { deliverOperationsGovernanceHandoff, projectOperationsForGovernance } from "../services/comms-hub/intelligence/operationsGovernanceHandoff.js";

const occurredAt = "2026-12-17T18:00:00.000Z";
const evidence = {
  state: "observed",
  dryRun: false,
  backlog: { expired_leases: 2, exhausted_leases: 1, overdue_actions: 3, aged_sending: 1, aged_retries: 2, ambiguous_deliveries: 2 },
  providerCounts: { healthy: 1, degraded: 1, unavailable: 0, rate_limited: 0, unknown: 2 },
  outreachCost: { state: "observed", byCampaign: [{ campaign: "book_feature", entries: 2, measured: 1, unknown: 1, measuredUsd: 444.444 }] },
  privateData: { email: "private@example.test", raw: "Never export this" },
};

test("HIVE governance gets only strictly typed observations with a stable ID and no repair authority", async () => {
  const calls = [];
  const deliver = async (event, options) => {
    calls.push([event, options]);
    return { ok: true, persisted: calls.length === 2 };
  };
  assert.equal((await deliverOperationsGovernanceHandoff(evidence, { occurredAt, deliver })).state, "unverified");
  assert.equal((await deliverOperationsGovernanceHandoff(evidence, { occurredAt, deliver })).state, "persisted");
  assert.equal(calls[0][0].event_id, calls[1][0].event_id);
  assert.deepEqual(calls[0][1], { verifyPersistence: true });
  assert.equal(calls[0][0].status, "observed");
  assert.equal(calls[0][0].severity, "warning");
  assert.deepEqual(calls[0][0].details.costEvidence, { measured: 1, unknown: 1 });
  assert.doesNotMatch(JSON.stringify(calls), /private@example|Never export|444\.444/);
  assert.equal(projectOperationsForGovernance({ ...evidence, dryRun: true }), null);
  assert.equal(projectOperationsForGovernance({ ...evidence, backlog: { ...evidence.backlog, aged_sending: "1" } }), null);
});

test("HIVE 202 without exact persisted acknowledgement is unverified through the real transporter", async t => {
  const keys = ["OPS_ALERT_WEBHOOK_URL", "OPS_ALERT_WEBHOOK_TOKEN"];
  const previous = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  process.env.OPS_ALERT_WEBHOOK_URL = "https://hive.example.test/v1/ops/events";
  process.env.OPS_ALERT_WEBHOOK_TOKEN = "test-only-token";
  const fetchBefore = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetchBefore;
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  });
  let responseMode = "memory";
  const requests = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://hive.example.test/v1/ops/events");
    assert.equal(options.redirect, "error");
    const event = JSON.parse(options.body);
    requests.push(event);
    if (responseMode === "oversize") return new Response("x".repeat(24_577), { status: 202 });
    return Response.json({ ok: true, accepted: true, persisted: responseMode !== "memory",
      event: { event_id: responseMode === "wrong" ? "another-event" : event.event_id } }, { status: 202 });
  };
  for (const mode of ["memory", "wrong", "oversize"]) {
    responseMode = mode;
    assert.equal((await deliverOperationsGovernanceHandoff(evidence, { occurredAt })).state, "unverified");
  }
  responseMode = "durable";
  assert.equal((await deliverOperationsGovernanceHandoff(evidence, { occurredAt })).state, "persisted");
  assert.equal(new Set(requests.map(event => event.event_id)).size, 1);
  process.env.OPS_ALERT_WEBHOOK_URL = "http://hive.example.test/v1/ops/events";
  assert.equal((await deliverOperationsGovernanceHandoff(evidence, { occurredAt })).state, "unconfigured");
  assert.equal(requests.length, 4);
});

test("Only completed ordinary daily work can hand off, after retained housekeeping, with flags default off", async t => {
  assert.equal(loadCommsHubConfig({}).intelligenceGovernanceHandoffEnabled, false);
  const keys = ["OPS_ALERT_WEBHOOK_URL", "OPS_ALERT_WEBHOOK_TOKEN"];
  const previous = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  process.env.OPS_ALERT_WEBHOOK_URL = "https://hive.example.test/v1/ops/events";
  process.env.OPS_ALERT_WEBHOOK_TOKEN = "test-only-token";
  const fetchBefore = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetchBefore;
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  });
  const log = [];
  let retains = false;
  globalThis.fetch = async (_url, options) => {
    log.push("delivery");
    const event = JSON.parse(options.body);
    return Response.json({ ok: true, accepted: true, persisted: true, event: { event_id: event.event_id } }, { status: 202 });
  };
  const context = {
    config: { businessTimeZone: "Europe/London", housekeepingEnabled: true, intelligenceLedgerEnabled: true },
    housekeepingRepository: {
      beginRun: async () => ({ created: true }),
      finishRun: async ({ id }) => { log.push("retained"); return retains ? { id } : null; },
    },
    auditService: { record: async () => { log.push("audited"); } },
  };
  const service = new CommsHubHousekeepingService({ context });
  service.executeStage = async name => name === "telemetry" ? { operations: evidence } : {};
  assert.equal((await service.run({ now: occurredAt })).governanceHandoff, undefined);
  context.config.intelligenceGovernanceHandoffEnabled = true;
  assert.equal((await service.run({ now: occurredAt })).governanceHandoff, undefined);
  retains = true;
  assert.equal((await service.run({ now: occurredAt, dryRun: true })).governanceHandoff, undefined);
  assert.equal((await service.run({ now: occurredAt })).governanceHandoff.state, "persisted");
  assert.deepEqual(log.slice(-3), ["retained", "delivery", "audited"]);
  assert.equal(log.filter(item => item === "delivery").length, 1);
});
