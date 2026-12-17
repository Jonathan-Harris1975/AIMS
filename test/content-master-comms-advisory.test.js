import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { stableId } from "../services/comms-hub/domain/ids.js";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { CommsHousekeepingRepository } from "../services/comms-hub/repositories/commsHousekeepingRepository.js";
import { contentCommsAdvisoryEntries, readContentCommsAdvisory } from "../audits/utils/contentMasterCommsAdvisory.js";

const capturedAt = "2026-12-17T13:00:00.000Z";
const before = "2026-12-17T11:00:00.000Z";
const env = { COMMS_HUB_INTELLIGENCE_RAMS_ADVISORY_ENABLED: "true", COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED: "true" };
const validId = stableId("hkr", "advisory-fixture");
const row = { run_id: validId, completed_at: before, ambiguous: 3, exhausted: 1,
  rate_limited: 1, cost_gap: 1, secret: "never-exported", destination: "someone@example.test", raw_body: "private" };

test("advisory is default-off behind both environment gates", async () => {
  const getRepository = () => assert.fail("disabled option read a database");
  assert.equal(await readContentCommsAdvisory({ env: {}, capturedAt, getRepository }), undefined);
  assert.equal(await readContentCommsAdvisory({ env: { ...env, COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED: "false" },
    capturedAt, getRepository }), undefined);
  assert.equal(await readContentCommsAdvisory({ env: { ...env, COMMS_HUB_INTELLIGENCE_RAMS_ADVISORY_ENABLED: "false" },
    capturedAt, getRepository }), undefined);
});

test("advisories are bounded and retain neither private rows nor repair authority", async () => {
  const getRepository = async () => ({ readOperationsAdvisory: async () => row });
  const result = await readContentCommsAdvisory({ env, capturedAt, getRepository });
  const entries = contentCommsAdvisoryEntries(result, capturedAt);
  assert.deepEqual(result.signals, ["cost_coverage_gap", "delivery_reconciliation", "exhausted_delay", "provider_degradation"]);
  assert.equal(entries.length, 4);
  for (const item of entries) {
    assert.equal(item.classification, "future_guidance");
    assert.equal(item.allowedFixClass, "");
    assert.deepEqual(item.affectedPaths, []);
    assert.deepEqual(item.sourceFindingIds, [validId]);
  }
  assert.doesNotMatch(JSON.stringify({ result, entries }), /someone@example|never-exported|private/);
  for (const invalid of [{ ...row, completed_at: "2026-12-18T00:00:00.000Z" },
    { ...row, completed_at: "2026-11-20T00:00:00.000Z" }, { ...row, run_id: "not-a-run" }]) {
    assert.equal(await readContentCommsAdvisory({ env, capturedAt,
      getRepository: async () => ({ readOperationsAdvisory: async () => invalid }) }), null);
  }
  assert.equal(await readContentCommsAdvisory({ env, capturedAt, getRepository: async () => { throw new Error("offline"); } }), null);
});

test("real housekeeping schema uses only the latest complete daily non-dry telemetry receipt", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const name of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${name}.sql`, import.meta.url), "utf8"));
  }
  const repository = new CommsHousekeepingRepository({
    query: async (sql, params) => ({ success: true, results: db.prepare(sql).all(...params) }),
  });
  const put = (id, kind, dry, complete, state, stages) => db.prepare(`INSERT INTO comms_hub_housekeeping_runs
    (id, window_key, run_type, status, dry_run, actor, started_at, completed_at, stages_json)
    VALUES (?, ?, ?, ?, ?, 'fixture', ?, ?, ?)`).run(id, id, kind, state, dry, complete, complete, JSON.stringify(stages));
  const telemetry = { name: "telemetry", ok: true, dryRun: false, operations: {
    state: "observed", dryRun: false, backlog: { ambiguous_deliveries: 1, exhausted_leases: 0 },
    providerCounts: { degraded: 1 }, outreachCost: { byCampaign: [{ unknown: 1, measuredUsd: 987.54 }] },
    receiver: "private-recipient",
  } };
  put(validId, "daily", 0, before, "complete", [telemetry]);
  put("dry", "daily", 1, "2026-12-17T12:00:00.000Z", "complete", [telemetry]);
  put("manual", "manual", 0, "2026-12-17T12:00:00.000Z", "complete", [telemetry]);
  put("incomplete", "daily", 0, "2026-12-17T12:00:00.000Z", "partial", [telemetry]);
  const actual = await readContentCommsAdvisory({ env, capturedAt, getRepository: async () => repository });
  assert.deepEqual(actual.signals, ["cost_coverage_gap", "delivery_reconciliation", "provider_degradation"]);
  assert.doesNotMatch(JSON.stringify(actual), /987|private-recipient/);
  put("ambiguous-source", "daily", 0, "2026-12-17T12:59:00.000Z", "complete", [telemetry, telemetry]);
  assert.equal(await readContentCommsAdvisory({ env, capturedAt, getRepository: async () => repository }), null);
});
