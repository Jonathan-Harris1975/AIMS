import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { CommsHubHousekeepingService } from "../services/comms-hub/housekeepingService.js";
import { CommsOperationsRepository } from "../services/comms-hub/repositories/commsOperationsRepository.js";
import { calculateCompetenceCells } from "../services/shared/intelligence/selfModel.js";

test("daily housekeeping includes the weekly idempotent reflection stage", () => {
  const service = new CommsHubHousekeepingService({ context: { config: {} } });
  assert.ok(service.stagesFor("daily").includes("weekly_intelligence_reflection"));
});

test("weekly reflection stores a reporting-only replay and reuses the same week", async () => {
  let saved = null;
  let current = null;
  const repository = {
    latestIntelligenceReflection: async () => current,
    intelligenceCompetenceRows: async () => ({ rows: [], total: 0, truncated: false }),
    intelligenceCorrectionCount: async () => 0,
    saveIntelligenceReflection: async ({ weekKey, report }) => {
      saved = { weekKey, report };
      current = { week_key: weekKey, report };
      return { week_key: weekKey, report };
    },
  };
  const service = new CommsHubHousekeepingService({ context: { config: { intelligenceLedgerEnabled: true }, operationsRepository: repository } });
  const at = new Date("2026-12-15T06:00:00.000Z");
  const result = await service.runIntelligenceReflection({ at });
  assert.equal(result.generated, true);
  assert.equal(saved.report.mode, "reporting_only");
  assert.equal(saved.report.scorecard.score, 1);
  assert.equal(saved.report.period.to, '2026-12-14T00:00:00.000Z');
  assert.deepEqual(saved.report.changesMade, []);
  const repeated = await service.runIntelligenceReflection({ at: new Date("2026-12-16T06:00:00.000Z") });
  assert.equal(repeated.reused, true);
  assert.equal(saved.weekKey, result.weekKey);
});

test("ledger capture off skips the self-audit without querying outcome storage", async () => {
  const service = new CommsHubHousekeepingService({ context: { config: { intelligenceLedgerEnabled: false }, operationsRepository: {
    latestIntelligenceReflection: async () => { throw new Error("must not query"); },
  } } });
  assert.deepEqual(await service.runIntelligenceReflection({ at: new Date("2026-12-15T06:00:00.000Z") }), { generated: false, reason: "ledger_disabled" });
});

test("reflection migration stores idempotent aggregate reports with bounded retention", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE comms_hub_retention_policies (
    id TEXT PRIMARY KEY, policy_key TEXT UNIQUE, channel TEXT, retain_days INTEGER, action TEXT,
    legal_hold_tag TEXT, active INTEGER, created_by TEXT, created_at TEXT, updated_at TEXT
  );
  CREATE TABLE comms_hub_decision_records (
    decision_id TEXT PRIMARY KEY, service_key TEXT, channel TEXT, intent_code TEXT, risk_band TEXT, occurred_at TEXT
  );
  CREATE TABLE comms_hub_outcome_events (
    outcome_event_id TEXT PRIMARY KEY, decision_id TEXT, outcome_code TEXT, occurred_at TEXT, source_class TEXT, trust_level TEXT
  );
  CREATE TABLE comms_hub_decision_subject_links (decision_id TEXT,subject_type TEXT,subject_ref TEXT);
  CREATE TABLE comms_hub_attribution_projection (decision_id TEXT PRIMARY KEY, status TEXT, due_at TEXT, updated_at TEXT);
  CREATE TABLE comms_hub_operator_corrections (correction_id TEXT PRIMARY KEY, decision_id TEXT, occurred_at TEXT);
  `);
  database.exec(readFileSync(new URL("../services/comms-hub/migrations/0035_intelligence_reflection_reports.sql", import.meta.url), "utf8"));
  const d1 = { query(sql, params = []) { return { success: true, results: database.prepare(sql).all(...params) }; } };
  database.prepare(`INSERT INTO comms_hub_decision_records VALUES(?,?,?,?,?,?)`).run("dec_one", "comms_hub", "chat", "general_enquiry", "low", "2026-12-15T01:00:00.000Z");
  database.prepare(`INSERT INTO comms_hub_attribution_projection VALUES(?,?,?,?)`).run("dec_one", "observed", null, "2026-12-15T01:00:00.000Z");
  database.prepare(`INSERT INTO comms_hub_outcome_events VALUES(?,?,?,?,?,?)`).run("out_one", "dec_one", "resolved", "2026-12-15T01:10:00.000Z", "operator","authoritative");
  database.prepare("INSERT INTO comms_hub_decision_subject_links VALUES (?,?,?)").run("dec_one","comms_contact","contact_fixture");
  database.prepare(`INSERT INTO comms_hub_operator_corrections VALUES(?,?,?)`).run("cor_one", "dec_one", "2026-12-15T01:05:00.000Z");
  const repository = new CommsOperationsRepository(d1);
  const rows = await repository.intelligenceCompetenceRows({ from: "2026-12-01", to: "2027-01-01" });
  assert.equal(rows.total, 1);
  assert.equal(rows.truncated, false);
  const cell = calculateCompetenceCells(rows.rows)[0];
  assert.equal(cell.observed, 1);
  assert.equal(cell.successRate, 1);
  assert.equal(cell.status, "insufficient_data");
  assert.equal(await repository.intelligenceCorrectionCount({ from: "2026-12-01", to: "2027-01-01" }), 1);
  const report = { period: { from: "2026-12-14", to: "2026-12-21" }, mode: "reporting_only", changesMade: [] };
  assert.equal((await repository.saveIntelligenceReflection({ weekKey: "2026-W51", report, at: "2026-12-15T02:00:00.000Z" })).duplicate, false);
  const repeated = await repository.saveIntelligenceReflection({ weekKey: "2026-W51", report: { ...report, changesMade: ["must not replace"] }, at: "2026-12-16T02:00:00.000Z" });
  assert.equal(repeated.duplicate, true);
  assert.deepEqual(repeated.report.changesMade, []);
  assert.equal((await repository.latestIntelligenceReflection()).week_key, "2026-W51");
  assert.equal(database.prepare(`SELECT retain_days FROM comms_hub_retention_policies WHERE policy_key=?`).get("intelligence_reflection_365").retain_days, 365);
  database.close();
});

test("weekly shadow promotion checkpoints persist exact proposal identity without advancement or rearm", async () => {
  let current = null, hasCandidate = true, saves = 0;
  const repository = {
    latestIntelligenceReflection: async () => current,
    intelligenceCompetenceRows: async () => ({ rows: [], total: 0, truncated: false }),
    intelligenceCorrectionCount: async () => 0,
    syncIntelligenceLessons: async () => ({changed:0}),
    listIntelligenceLessons: async () => null,
    intelligenceShadowEvidence: async () => ({
      rows:hasCandidate ? [{service_key:"comms_hub",channel:"chat",intent_code:"general_enquiry",trusted_outcome:"complaint"}] : [],
      calibrationRows: [],
    }),
    saveIntelligenceReflection: async ({weekKey,report}) => {
      saves++;
      current = {week_key:weekKey,report:JSON.parse(JSON.stringify(report))};
      return current;
    },
  };
  const config = { intelligenceLedgerEnabled:true, intelligenceShadowEnabled:true };
  const service = new CommsHubHousekeepingService({context:{config,operationsRepository:repository}});
  const first = await service.runIntelligenceReflection({at:new Date("2026-12-15T06:00:00Z")});
  assert.equal(first.generated,true);
  const checkpoint = current.report.shadowPromotionCheckpoint;
  assert.equal(checkpoint.stage,"offline");
  assert.equal(checkpoint.mode,"shadow_only");
  assert.equal(checkpoint.diagnostic.offlineFixture,"passed");
  assert.equal(checkpoint.diagnostic.governedHoldout,"missing_holdout");
  assert.equal(checkpoint.promotionEligible,false);
  assert.equal(checkpoint.changesApplied,0);
  assert.deepEqual(current.report.changesMade,[]);
  await service.runIntelligenceReflection({at:new Date("2026-12-16T06:00:00Z")});
  assert.equal(saves,1);
  await service.runIntelligenceReflection({at:new Date("2026-12-22T06:00:00Z")});
  assert.equal(current.report.shadowPromotionCheckpoint.stage,"expired");
  assert.equal(current.report.shadowPromotionCheckpoint.candidateRef,checkpoint.candidateRef);
  assert.equal(current.report.shadowPromotionCheckpoint.openedAt,checkpoint.openedAt);
  assert.deepEqual(current.report.shadowPromotionCheckpoint.simulatedRollback,checkpoint.previous);
  hasCandidate=false;
  config.intelligenceShadowEnabled=false;
  repository.intelligenceShadowEvidence = async () => { throw new Error("capture must not run while switched off"); };
  await service.runIntelligenceReflection({at:new Date("2026-12-29T06:00:00Z")});
  assert.equal(current.report.shadowPromotionCheckpoint.diagnostic,null);
  assert.equal(current.report.shadowGovernance,undefined);
  config.intelligenceShadowEnabled=true;
  hasCandidate=true;
  repository.intelligenceShadowEvidence = async () => ({
    rows:[{service_key:"comms_hub",channel:"chat",intent_code:"general_enquiry",trusted_outcome:"complaint"}], calibrationRows:[],
  });
  await service.runIntelligenceReflection({at:new Date("2027-01-05T06:00:00Z")});
  assert.equal(current.report.shadowPromotionCheckpoint.stage,"expired");
  assert.equal(current.report.shadowPromotionCheckpoint.openedAt,checkpoint.openedAt);
});
