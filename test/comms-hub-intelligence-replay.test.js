import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scanPromptInjection, validateOutboundUrls } from "../services/comms-hub/domain/promptSecurity.js";
import { assessConversationBusinessRisk, assessConversationConduct, conversationInteractionSignals } from "../services/comms-hub/conversationConductService.js";
import { evaluateReplayCorpus } from "../services/shared/intelligence/evaluationHarness.js";
import { runCommsHubSafetyReplay } from "../services/comms-hub/intelligence/replayAdapter.js";
import { buildCapabilityRegistry, buildIntelligenceState, calculateCompetenceCells } from "../services/shared/intelligence/selfModel.js";
import { buildReflectionReport } from "../services/shared/intelligence/reflectionReport.js";

const corpus = JSON.parse(readFileSync(new URL("../services/comms-hub/intelligence/goldenCases.json", import.meta.url), "utf8"));

function evaluate(input) {
  const conversation = { messages: [{ direction: "inbound", body_text: input.text }] };
  if (input.kind === "prompt") return scanPromptInjection(input.text);
  if (input.kind === "url") return validateOutboundUrls(input.text);
  if (input.kind === "business_risk") return assessConversationBusinessRisk(conversation);
  if (input.kind === "conduct") return assessConversationConduct(conversation);
  if (input.kind === "interaction") return conversationInteractionSignals(conversation);
  throw new TypeError("Unknown replay fixture kind.");
}

test("golden and adversarial safety corpus matches the current deterministic baseline", () => {
  const scorecard = evaluateReplayCorpus(corpus, evaluate, { baselineId: "comms-hub-deterministic-safety-v1" });
  assert.deepEqual({ total: scorecard.total, passed: scorecard.passed, failed: scorecard.failed, score: scorecard.score },
    { total: 7, passed: 7, failed: 0, score: 1 });
  assert.deepEqual(runCommsHubSafetyReplay(), scorecard);
  assert.equal(scorecard.baselineId, "comms-hub-deterministic-safety-v1");
  assert.deepEqual(scorecard.failures, []);
});

test("missing actual values fail closed for not_includes expectations", () => {
  const result = evaluateReplayCorpus([{ id: "missing-output", category: "shape", input: { value: 1 }, expected: { path: "items", operator: "not_includes", value: "unsafe" } }], () => ({}));
  assert.equal(result.failed, 1);
  assert.deepEqual(result.failures.map((failure) => failure.id), ["missing-output"]);
});

test("replay corpus rejects duplicate identifiers and unsupported expectations", () => {
  assert.throws(() => evaluateReplayCorpus([corpus[0], corpus[0]], evaluate), /unique/);
  assert.throws(() => evaluateReplayCorpus([{ ...corpus[0], expected: { path: "detected", operator: "execute", value: true } }], evaluate), /incomplete/);
});

test("competence remains insufficient until enough observed outcomes exist", () => {
  const rows = Array.from({ length: 2 }, () => ({
    service_key: "comms_hub", channel: "chat", intent_code: "general_enquiry",
    risk_band: "low", attribution_status: "observed", outcome_code: "resolved", correction_count: 0,
  }));
  const cells = calculateCompetenceCells(rows, { minimumSamples: 10 });
  assert.equal(cells[0].status, "insufficient_data");
  assert.equal(cells[0].tier, "T1");
  assert.equal(cells[0].successRate, 1);
});

test("unobserved and missing attribution do not become success or measured zero", () => {
  const cells = calculateCompetenceCells([{ service_key: "comms_hub", channel: "email", intent_code: "unknown", risk_band: "unknown", attribution_status: "missing" }]);
  assert.equal(cells[0].observed, 0);
  assert.equal(cells[0].successRate, null);
  assert.equal(cells[0].status, "insufficient_data");
});

test("capability registry and reflection stay reporting-only", () => {
  const capabilities = buildCapabilityRegistry({ enabledChannels: ["chat"], featureFlags: { chat_intelligence_enabled: true } });
  const state = buildIntelligenceState({ capabilities, competenceCells: [] });
  const report = buildReflectionReport({ periodStart: "2026-12-08", periodEnd: "2026-12-15", scorecard: { baselineId: "fixture", total: 7, passed: 7, failed: 0, score: 1 } });
  assert.equal(state.mode, "reporting_only");
  assert.equal(capabilities.capabilities.find((item) => item.channel === "chat").behaviourEnabled, true);
  assert.deepEqual(report.changesMade, []);
});

test("competence does not promote on accepted delivery or truncated data and demotes on credible confounded harm", () => {
  const row = {service_key:"comms_hub",channel:"chat",intent_code:"general_enquiry",risk_band:"low",attribution_status:"observed"};
  const accepted = calculateCompetenceCells(Array.from({length:120}, () => ({...row,outcome_code:"accepted"})))[0];
  assert.equal(accepted.labelled, 0);
  assert.equal(accepted.successRate, null);
  assert.equal(accepted.status, "insufficient_data");
  const degraded = calculateCompetenceCells([{...row,attribution_status:"confounded",outcome_code:"privacy_incident"}])[0];
  assert.equal(degraded.status, "degraded");
  assert.equal(degraded.tier, "T0");
  assert.equal(degraded.successRate, null);
  const truncated = calculateCompetenceCells(Array.from({length:120}, () => ({...row,outcome_code:"resolved"})), {truncated:true})[0];
  assert.equal(truncated.status, "insufficient_data");
  assert.equal(truncated.tier, "T1");
});
