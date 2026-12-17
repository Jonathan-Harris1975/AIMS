import test from "node:test";
import assert from "node:assert/strict";
import { CommsHubHousekeepingService } from "../services/comms-hub/housekeepingService.js";
import { stableId } from "../services/comms-hub/domain/ids.js";

test("daily rehearsal skips intelligence mutations without consuming the live window", async () => {
  const at = new Date("2026-12-21T06:00:00.000Z");
  const writes = [];
  const runs = new Map();
  let due = 1;
  let reflection;
  const service = new CommsHubHousekeepingService({ context: {
    config: { housekeepingEnabled: true, intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true, businessTimeZone: "Europe/London" },
    operationsRepository: {
      expireIntelligenceAttributions: async () => {
        const expired = due;
        due = 0;
        if (expired) writes.push("attribution_expiry");
        return { expired };
      },
      syncIntelligenceLessons: async () => {
        if (!reflection) writes.push("lesson_reconciliation");
        return { changed: 0, scopeCount: 0 };
      },
      latestIntelligenceReflection: async () => reflection,
      intelligenceCompetenceRows: async () => ({ rows: [], truncated: false }),
      intelligenceCorrectionCount: async () => 0,
      intelligenceShadowEvidence: async () => ({}),
      listIntelligenceLessons: async () => [],
      saveIntelligenceReflection: async ({ weekKey }) => {
        writes.push("reflection_report");
        reflection = { week_key: weekKey, report_id: stableId("rfl", weekKey) };
        return { ...reflection, duplicate: false };
      },
    },
    housekeepingRepository: {
      beginRun: async ({ id, windowKey }) => {
        if (runs.has(id)) return { created: false, run: runs.get(id) };
        runs.set(id, { windowKey });
        return { created: true };
      },
      finishRun: async ({ id, status, stages }) => {
        Object.assign(runs.get(id), { status, stages_json: JSON.stringify(stages) });
      },
    },
    auditService: { record: async () => {} },
  } });
  for (const stage of ["retentionPolicyHealth", "databaseJanitor", "telemetry"]) {
    service[stage] = async () => ({});
  }

  const rehearsal = await service.run({ now: at, dryRun: true });
  assert.equal(rehearsal.ok, true);
  assert.equal(rehearsal.windowKey, "daily:2026-12-21:dry-run");
  assert.deepEqual(writes, []);
  assert.equal(due, 1);
  const stage = (run, name) => run.stages.find((entry) => entry.name === name);
  assert.deepEqual(stage(rehearsal, "intelligence_attribution_expiry"), {
    name: "intelligence_attribution_expiry", ok: true, dryRun: true, skipped: true, expired: 0, reason: "dry_run",
  });
  assert.deepEqual(stage(rehearsal, "weekly_intelligence_reflection"), {
    name: "weekly_intelligence_reflection", ok: true, dryRun: true, generated: false, reason: "dry_run",
  });

  const live = await service.run({ now: at });
  assert.equal(live.ok, true);
  assert.equal(live.windowKey, "daily:2026-12-21");
  assert.equal(stage(live, "intelligence_attribution_expiry").expired, 1);
  assert.equal(stage(live, "weekly_intelligence_reflection").generated, true);
  assert.deepEqual(writes, ["attribution_expiry", "lesson_reconciliation", "reflection_report"]);
  assert.equal((await service.run({ now: at })).reason, "window_complete");
  assert.equal(writes.length, 3);
});
