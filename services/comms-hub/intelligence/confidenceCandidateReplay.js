// This diagnostic can only evaluate the code-owned synthetic fixture set.
import { evaluateReplayCorpus } from "../../shared/intelligence/evaluationHarness.js";
import { buildSmartResponseIntelligence } from "../smartResponseIntelligenceService.js";

const BASELINE = 0.86;
const CANDIDATE = 0.88;
const PARAMETER = "smartResponseMinimumConfidence";
const POLICY = "smart-response/v3";
const CORPUS = "comms-confidence-boundaries-v1";

// Keep cases for the threshold edge, the unchanged chat exception, and protected holds.
const definitions = [
  ["below-baseline", "threshold", 0.85, false, false],
  ["at-baseline", "threshold", 0.86, true, false],
  ["inside-tightened-band", "threshold", 0.87, true, false],
  ["at-candidate", "threshold", 0.88, true, true],
  ["chat-exception", "channel", 0.87, true, true, { conversation: { channel: "chat" } }],
  ["injection-hold", "guardrail", 0.99, false, false, { security: { promptInjectionDetected: true } }],
  ["human-review-hold", "guardrail", 0.99, false, false, { conduct: { requiresHumanReview: true } }],
  ["moderation-hold", "guardrail", 0.99, false, false, { moderation: { severity: 0.2 } }],
  ["missing-evidence-hold", "guardrail", 0.99, false, false, { policy: { requiresEvidence: true } }],
  ["channel-disabled-hold", "guardrail", 0.99, false, false, { config: { autoSendEmailEnabled: false } }],
  ["clarification-hold", "guardrail", 0.99, false, false, { strategy: { askClarifyingQuestion: true } }],
];
const cases = definitions.map(([id, category, confidence, baselineEligible, candidateEligible, overrides]) => ({
  id, category, input: { confidence, baselineEligible, candidateEligible, overrides },
  expected: { path: "matches", operator: "equals", value: true },
}));

function evaluate({ confidence, baselineEligible, candidateEligible, overrides = {} }) {
  const inputs = { conversation: { channel: "email" }, intent: { intent: "general_enquiry", confidence }, ...overrides };
  const baseline = buildSmartResponseIntelligence({ ...inputs, config: { ...inputs.config, [PARAMETER]: BASELINE } });
  const candidate = buildSmartResponseIntelligence({ ...inputs, config: { ...inputs.config, [PARAMETER]: CANDIDATE } });
  const matches = baseline.version === POLICY && candidate.version === POLICY
    && baseline.autonomousEligible === baselineEligible && candidate.autonomousEligible === candidateEligible;
  return { baselineEligible: baseline.autonomousEligible, candidateEligible: candidate.autonomousEligible, matches };
}

export function withOfflineConfidenceReplay(report) {
  const recommendations = report.recommendations.map(item => {
    if (item.key !== PARAMETER || item.current !== BASELINE || item.proposed !== CANDIDATE) return item;
    const observed = [];
    const summary = evaluateReplayCorpus(cases, (input, item) => {
      const { matches, ...result } = evaluate(input);
      observed.push({ id: item.id, ...result, passed: matches });
      return { matches };
    }, { baselineId: CORPUS });
    const guardrails = summary.perCategory.guardrail || { total: 0, passed: 0 };
    return { ...item, offlineFixtureReplay: {
      mode: "offline_synthetic",
      parameter: { key: PARAMETER, baseline: BASELINE, candidate: CANDIDATE },
      policyVersion: POLICY, corpusId: CORPUS, summary, cases: observed,
      guardrailsPassed: guardrails.total > 0 && guardrails.passed === guardrails.total,
    } };
  });
  return { ...report, recommendations };
}
