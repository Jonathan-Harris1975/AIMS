import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { buildShadowGovernance } from "../services/shared/intelligence/shadowGovernance.js";
import { validateShadowParameter, PARAMETER_REGISTRY } from "../services/shared/intelligence/parameterRegistry.js";
import { calibrationScore, fitMonotoneCalibration } from "../services/shared/intelligence/calibration.js";
import { CommsOperationsRepository } from "../services/comms-hub/repositories/commsOperationsRepository.js";
import { CommsHubMetricsService } from "../services/comms-hub/metricsService.js";

const sample = (outcome, attribution_status = "observed") => ({
  service_key: "comms_hub", channel: "chat", intent_code: "general_enquiry", confidence_band: "high",
  attribution_status, trusted_outcome: outcome,
});

test("parameter governor rejects unknown keys, no-ops, loosening, oversize changes and non-numeric values", () => {
  assert.equal(validateShadowParameter("suppression", 1, 0), false);
  assert.equal(validateShadowParameter("constructor", 1, 0), false);
  const key = "smartResponseMinimumConfidence";
  assert.equal(validateShadowParameter(key, 0.86, 0.86), false);
  assert.equal(validateShadowParameter(key, 0.85, 0.86), false);
  assert.equal(validateShadowParameter(key, 0.9, 0.86), false);
  assert.equal(validateShadowParameter(key, "0.88", 0.86), false);
  assert.equal(validateShadowParameter(key, 0.88, 0.86), true);
  assert.equal(PARAMETER_REGISTRY.outreachQualificationThreshold.baseline, 75);
});

test("exact numerical calibration uses independent binary labels and pools non-monotonic observations", () => {
  assert.deepEqual(calibrationScore([]), { count: 0, brier: null, expectedCalibrationError: null });
  assert.equal(calibrationScore([{score: 1, label: 0}, {score: 0, label: 1}]).brier, 1);
  assert.equal(calibrationScore([{score: 1, label: 1}, {score: 0, label: 0}]).expectedCalibrationError, 0);
  const fitted = fitMonotoneCalibration([{score: 0.2,label: 1}, {score: 0.8,label: 0}]);
  assert.deepEqual(fitted, [{lower: 0.2, upper: 0.8, probability: 0.5, count: 2}]);
  assert.throws(() => fitMonotoneCalibration([{score: "high", label: 1}]));
});

test("acceptance, missing, pending, expired and confounded outcomes do not manufacture success", () => {
  const report = buildShadowGovernance({ rows: [sample("accepted"), sample("resolved", "missing"),
    sample("resolved", "pending"), sample("resolved", "expired_no_signal"), sample("resolved", "confounded")] });
  assert.equal(report.calibration.state, "insufficient_data");
  assert.equal(report.calibration.segments[0].successRate, null);
  assert.equal(report.autonomy.promotionEligible, false);
  assert.equal(report.calibration.exactConfidenceAvailable, false);
});

test("critical trusted harm recommends immediate demotion, never changes active policy or promotes", () => {
  const report = buildShadowGovernance({ rows: [sample("privacy_incident", "confounded"), sample("resolved")],
    replay: { total: 10, passed: 10, failed: 0 }, correctionRows: [{ correction_category: "tone", count: 5 }, { correction_category: "injected", count: 999 }] });
  assert.equal(report.autonomy.freezeRecommended, true);
  assert.equal(report.autonomy.promotionEligible, false);
  assert.equal(report.changesApplied, 0);
  assert.equal(report.calibration.segments[0].recommendedTier, "T0");
  assert.ok(report.recommendations.every(r => r.promotionEligible === false));
  assert.deepEqual(report.lessons, [{ category: "tone", count: 5, status: "candidate", active: false }]);
});

test("green baseline safety replay does not validate an individual threshold candidate", async () => {
  const operationsRepository = {
    intelligenceShadowEvidence: async () => ({ rows: [sample("privacy_incident")] }),
    listIntelligenceLessons: async () => null,
  };
  const service = new CommsHubMetricsService({ context: {
    config: { intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true }, operationsRepository,
  } });
  const report = await service.getIntelligenceShadow({ from: "2026-12-01", to: "2026-12-16" });
  assert.equal(report.baselineReplayPassed, true);
  assert.equal(report.replayPassed, true);
  assert.ok(report.recommendations.length > 0);
  for (const candidate of report.recommendations) {
    assert.equal(candidate.replayState, "not_tested");
    assert.equal(candidate.replayPassed, null);
    assert.equal(candidate.promotionEligible, false);
  }
  assert.equal(report.autonomy.freezeRecommended, true);
  assert.equal(report.changesApplied, 0);
});

test("malformed or cross-candidate evidence cannot be presented as a tested recommendation", () => {
  const report = buildShadowGovernance({ rows: [sample("privacy_incident")],
    replay: { total: "5", failed: 0, passed: "5",
      candidate: { key: "outreachQualificationThreshold", proposed: 77, policyVersion: "other-policy" } } });
  assert.equal(report.baselineReplayPassed, false);
  assert.equal(report.replayPassed, false);
  assert.ok(report.recommendations.length > 0);
  assert.ok(report.recommendations.every(candidate => candidate.replayState === "not_tested" && candidate.replayPassed === null));
});

test("trusted harm at the score ceiling still freezes without a no-op recommendation", () => {
  const config = { smartResponseMinimumConfidence: 1, smartResponseChatMinimumConfidence: 1 };
  const atCeiling = buildShadowGovernance({ rows: [sample("privacy_incident")], config });
  assert.deepEqual(atCeiling.recommendations, []);
  assert.equal(atCeiling.autonomy.freezeRecommended, true);
  assert.equal(atCeiling.autonomy.demotionRecommended, true);
  assert.equal(atCeiling.changesApplied, 0);

  const belowCeiling = buildShadowGovernance({ rows: [sample("privacy_incident")],
    config: { ...config, smartResponseMinimumConfidence: 0.99 } });
  assert.deepEqual(belowCeiling.recommendations.map(({ key, current, proposed }) => ({ key, current, proposed })),
    [{ key: "smartResponseMinimumConfidence", current: 0.99, proposed: 1 }]);
});

test("feature off returns disabled without querying data, even if ledger is on", async () => {
  const repository = { intelligenceShadowEvidence: async () => { throw new Error("unexpected access"); } };
  const service = new CommsHubMetricsService({ context: { config: {intelligenceLedgerEnabled: true}, operationsRepository: repository } });
  assert.deepEqual(await service.getIntelligenceShadow({from: "2026-12-01", to: "2026-12-16"}), { mode: "disabled", changesApplied: 0 });
});

test("truncated flag forces insufficient_data string status when samples are sufficient", () => {
  const rows = Array.from({ length: 100 }, () => sample("resolved"));
  const truncatedReport = buildShadowGovernance({ rows, truncated: true });
  const segment = truncatedReport.calibration.segments[0];
  assert.equal(segment.status, "insufficient_data");
  assert.equal(typeof segment.status, "string");
  assert.notEqual(segment.status, true);

  const notTruncatedReport = buildShadowGovernance({ rows, truncated: false });
  assert.equal(notTruncatedReport.calibration.segments[0].status, "probationary");
});

test("harms still degrade status even when truncated", () => {
  const report = buildShadowGovernance({ rows: [sample("privacy_incident")], truncated: true });
  assert.equal(report.calibration.segments[0].status, "degraded");
});

test("shadow evidence excludes untrusted feedback, deleted subjects and repeat subject/day influence", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE comms_hub_decision_records(decision_id TEXT,service_key TEXT,channel TEXT,intent_code TEXT,confidence_band TEXT,occurred_at TEXT,
    risk_band TEXT,policy_version TEXT,parameter_version TEXT,confidence_score REAL,confidence_candidate_decision TEXT,action_class TEXT);
    CREATE TABLE comms_hub_attribution_projection(decision_id TEXT,status TEXT,due_at TEXT);
    CREATE TABLE comms_hub_decision_subject_links(decision_id TEXT,subject_ref TEXT,subject_type TEXT);
    CREATE TABLE comms_hub_outcome_events(decision_id TEXT,outcome_code TEXT,source_class TEXT,trust_level TEXT,occurred_at TEXT);
    CREATE TABLE comms_hub_operator_corrections(decision_id TEXT,correction_category TEXT,occurred_at TEXT);`);
  const at = "2026-12-15T01:00:00Z";
  for (const [id,subject] of [["a","one"],["b","one"],["c","two"],["d",null]]) {
    db.prepare("INSERT INTO comms_hub_decision_records(decision_id,service_key,channel,intent_code,confidence_band,occurred_at) VALUES (?,?,?,?,?,?)")
      .run(id,"comms_hub","chat","general_enquiry","high",at);
    db.prepare("INSERT INTO comms_hub_attribution_projection(decision_id,status) VALUES (?,?)").run(id,"observed");
    if(subject) db.prepare("INSERT INTO comms_hub_decision_subject_links VALUES (?,?,?)").run(id,subject,"comms_contact");
    db.prepare("INSERT INTO comms_hub_outcome_events VALUES (?,?,?,?,?)").run(id,"resolved","recipient","untrusted",at);
  }
  db.prepare("INSERT INTO comms_hub_outcome_events VALUES (?,?,?,?,?)").run("b","privacy_incident","operator","authoritative",at);
  const repo = new CommsOperationsRepository({query(sql,params){return {success:true,results:db.prepare(validateStatement({ sql, params: params }).sql).all(...params)};}});
  const result = await repo.intelligenceShadowEvidence({from:"2026-12-01",to:"2026-12-16"});
  assert.equal(result.rows.length,2);
  assert.equal(result.rows[0].trusted_outcome,"privacy_incident");
  assert.equal(result.rows[1].trusted_outcome,null);
  assert.ok(result.rows.every(row => !Object.hasOwn(row,"subject_ref") && !Object.hasOwn(row,"decision_id")));
  db.close();
});

test("heldout calibration detects reversed or degraded evidence and never uses holdout for fitting", () => {
  const examples = (partition, count, reversed = false) => Array.from({ length: count }, (_, index) => ({
    service_key: "comms_hub", channel: "chat", intent_code: "general_enquiry", risk_band: "low",
    policy_version: "smart-response/v3", partition, label: index % 2,
    confidence_score: (index % 2 === 1) !== reversed ? 0.9 : 0.1,
  }));
  const good = buildShadowGovernance({calibrationRows: [...examples("training", 100), ...examples("holdout", 50)]});
  assert.equal(good.calibration.exact.global.state, "heldout_pass");
  assert.equal(good.calibration.exact.global.fitted.brier, 0);
  assert.equal(good.autonomy.promotionEligible, false);
  const miscalibrated = buildShadowGovernance({calibrationRows: [...examples("training", 100), ...examples("holdout", 50, true)]});
  assert.equal(miscalibrated.calibration.exact.global.state, "heldout_rejected");
  assert.equal(miscalibrated.calibration.exact.global.qualifiesForReplay, false);
  const truncated = buildShadowGovernance({calibrationRows: [...examples("training", 100), ...examples("holdout", 50)], calibrationTruncated: true});
  assert.equal(truncated.calibration.exact.global.state, "insufficient_data");
  assert.equal(truncated.calibration.exact.global.fitted, null);
  const noHoldout = buildShadowGovernance({calibrationRows: examples("training", 150)});
  assert.equal(noHoldout.calibration.exact.global.raw.brier, null);
  assert.equal(noHoldout.calibration.exact.global.state, "insufficient_data");
});

test("shadow metrics disclose exact offline fixture replay without validating production promotion", async () => {
  const operationsRepository = {
    intelligenceShadowEvidence: async () => ({ rows: [sample("privacy_incident")] }),
    listIntelligenceLessons: async () => null,
  };
  const context = { config: { intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true }, operationsRepository };
  const service = new CommsHubMetricsService({ context });
  const report = await service.getIntelligenceShadow({ from: "2026-12-01", to: "2026-12-16" });
  const candidate = report.recommendations.find(row => row.key === "smartResponseMinimumConfidence");
  const replay = candidate.offlineFixtureReplay;
  assert.equal(replay.mode, "offline_synthetic");
  assert.equal(candidate.promotionLifecycle.persisted, false);
  assert.equal(candidate.promotionLifecycle.template.stage, "offline");
  assert.equal(candidate.promotionLifecycle.template.promotionEligible, false);
  assert.deepEqual(candidate.promotionLifecycle.template.audit, []);
  assert.deepEqual(replay.parameter, { key: candidate.key, baseline: 0.86, candidate: 0.88 });
  assert.equal(replay.policyVersion, "smart-response/v3");
  assert.equal(replay.summary.failed, 0);
  assert.equal(replay.guardrailsPassed, true);
  assert.deepEqual(replay.cases.find(row => row.id === "inside-tightened-band"),
    { id: "inside-tightened-band", baselineEligible: true, candidateEligible: false, passed: true });
  assert.ok(replay.cases.some(row => row.baselineEligible && row.candidateEligible));
  assert.equal(candidate.replayPassed, null);
  assert.equal(candidate.replayState, "not_tested");
  assert.equal(candidate.promotionEligible, false);
  assert.equal(report.changesApplied, 0);
  assert.equal(report.autonomy.freezeRecommended, true);
  assert.ok(report.recommendations.filter(row => row !== candidate).every(row => !row.offlineFixtureReplay));
  context.config.smartResponseMinimumConfidence = 0.87;
  const other = await service.getIntelligenceShadow({ from: "2026-12-01", to: "2026-12-16" });
  assert.ok(other.recommendations.every(row => !row.offlineFixtureReplay));
});

test("capture uses the actual unrounded predicate and requires both shadow flags", async () => {
  const { buildSmartResponseIntelligence } = await import("../services/comms-hub/smartResponseIntelligenceService.js");
  const config = { intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true };
  const run = (confidence, overrides = {}) => buildSmartResponseIntelligence({
    conversation: { channel: "email" }, intent: { confidence, intent: "general_enquiry" }, config, ...overrides,
  });
  const justBelow = run(0.8799), justAbove = run(0.8801);
  assert.equal(justBelow.confidence, justAbove.confidence);
  assert.equal(justBelow.autonomousEligible, true);
  assert.equal(justAbove.autonomousEligible, true);
  assert.equal(justBelow.confidenceCandidateDecision, "v1_hold");
  assert.equal(justAbove.confidenceCandidateDecision, "v1_keep");
  assert.equal(run(0.88, { config: {} }).confidenceCandidateDecision, undefined);
  assert.equal(run(0.88, { config: { ...config, intelligenceLedgerEnabled: false } }).confidenceCandidateDecision, undefined);
  assert.equal(run(0.88, { security: { promptInjectionDetected: true } }).confidenceCandidateDecision, undefined);
  assert.equal(run(0.88, { config: { ...config, smartResponseMinimumConfidence: 0.87 } }).confidenceCandidateDecision, undefined);
});

test("governed held-out comparison counts only exact captured as-sent outcomes, never promotes", async () => {
  const rows = Array.from({length:50}, (_,index) => ({
    partition:"holdout", service_key:"comms_hub", policy_version:"smart-response/v3", parameter_version:"intelligence-parameters/v1",
    label:index % 2, confidence_candidate_decision:index < 10 ? "v1_hold" : "v1_keep",
  }));
  const context = { config: { intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true },
    operationsRepository: { listIntelligenceLessons: async () => null } };
  const service = new CommsHubMetricsService({context});
  async function read(calibrationRows, calibrationTruncated = false) {
    context.operationsRepository.intelligenceShadowEvidence = async () => ({
      rows:[sample("privacy_incident")], calibrationRows, calibrationTruncated,
    });
    const report = await service.getIntelligenceShadow({from:"2026-12-01",to:"2026-12-16"});
    const candidate = report.recommendations.find(row => row.key === "smartResponseMinimumConfidence");
    assert.equal(candidate.replayPassed, null);
    assert.equal(candidate.promotionEligible, false);
    assert.equal(report.changesApplied, 0);
    return candidate.governedHoldoutReplay;
  }
  assert.deepEqual(await read(rows), {state:"as_sent_label_comparison",promotionEligible:false,counts:{
    total:50,asSentSuccesses:25,asSentHarms:25,candidateWouldHold:10,asSentSuccessesAmongHolds:5,asSentHarmsAmongHolds:5,
  }});
  assert.equal((await read([])).state,"missing_holdout");
  assert.equal((await read(rows,true)).state,"truncated");
  assert.equal((await read(rows.slice(0,49))).state,"insufficient_holdout");
  assert.equal((await read(rows.map(row => ({...row,policy_version:"old"})))).state,"policy_or_parameter_version_mismatch");
  assert.equal((await read([{...rows[0],confidence_candidate_decision:null},...rows.slice(1)])).state,"missing_exact_candidate_evidence");
  assert.equal((await read([{...rows[0],confidence_candidate_decision:"forged"},...rows.slice(1)])).state,"malformed_evidence");
});
