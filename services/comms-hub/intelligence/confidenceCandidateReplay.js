// This diagnostic can only evaluate the code-owned synthetic fixture set.
import { evaluateReplayCorpus } from "../../shared/intelligence/evaluationHarness.js";
import { advanceShadowPromotionLifecycle, createShadowPromotionLifecycle } from "../../shared/intelligence/shadowPromotionLifecycle.js";
import { buildSmartResponseIntelligence } from "../smartResponseIntelligenceService.js";

const BASELINE = 0.86;
const CANDIDATE = 0.88;
const PARAMETER = "smartResponseMinimumConfidence";
const POLICY = "smart-response/v3";
const CORPUS = "comms-confidence-boundaries-v1";
const PARAMETER_VERSION = "intelligence-parameters/v1";
const HOLDOUT_MINIMUM = 50;

function governedHoldoutEvidence(rows, truncated) {
  const missing = (state) => ({ state, counts: null, promotionEligible: false });
  if (truncated) return missing("truncated");
  if (!Array.isArray(rows) || rows.length > 5000 || rows.some(row => !row || !["training","holdout"].includes(row.partition))) {
    return missing("malformed_evidence");
  }
  const heldout = rows.filter(row => row.partition === "holdout");
  if (!heldout.length) return missing("missing_holdout");
  const matching = heldout.filter(row => row.policy_version === POLICY && row.parameter_version === PARAMETER_VERSION);
  if (!matching.length) return missing("policy_or_parameter_version_mismatch");
  if (matching.some(row => row.service_key !== "comms_hub" || ![0,1].includes(row.label)
    || (row.confidence_candidate_decision != null && !["v1_keep","v1_hold"].includes(row.confidence_candidate_decision)))) {
    return missing("malformed_evidence");
  }
  if (matching.some(row => row.confidence_candidate_decision == null)) return missing("missing_exact_candidate_evidence");
  if (matching.length < HOLDOUT_MINIMUM || matching.filter(row => row.label === 0).length < 10
    || matching.filter(row => row.label === 1).length < 10) return missing("insufficient_holdout");
  const successful = matching.filter(row => row.label === 1).length;
  const held = matching.filter(row => row.confidence_candidate_decision === "v1_hold");
  const successfulHeld = held.filter(row => row.label === 1).length;
  return {
    state: "as_sent_label_comparison", promotionEligible: false,
    counts: {
      total: matching.length, asSentSuccesses: successful, asSentHarms: matching.length - successful,
      candidateWouldHold: held.length, asSentSuccessesAmongHolds: successfulHeld, asSentHarmsAmongHolds: held.length - successfulHeld,
    },
  };
}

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

export function withOfflineConfidenceReplay(report, { calibrationRows = [], calibrationTruncated = false, now = Date.now() } = {}) {
  const recommendations = report.recommendations.map(item => {
    if (item.key !== PARAMETER || item.current !== BASELINE || item.proposed !== CANDIDATE) return item;
    const observed = [];
    const summary = evaluateReplayCorpus(cases, (input, item) => {
      const { matches, ...result } = evaluate(input);
      observed.push({ id: item.id, ...result, passed: matches });
      return { matches };
    }, { baselineId: CORPUS });
    const guardrails = summary.perCategory.guardrail;
    const initialLifecycle = createShadowPromotionLifecycle({ ...item, policyVersion: POLICY }, now);
    const promotionLifecycle = { persisted: false, template: initialLifecycle };
    return { ...item, promotionLifecycle, governedHoldoutReplay: governedHoldoutEvidence(calibrationRows, calibrationTruncated), offlineFixtureReplay: {
      mode: "offline_synthetic",
      parameter: { key: PARAMETER, baseline: BASELINE, candidate: CANDIDATE },
      policyVersion: POLICY, corpusId: CORPUS, summary, cases: observed,
      guardrailsPassed: guardrails.total > 0 && guardrails.passed === guardrails.total,
    } };
  });
  return { ...report, recommendations };
}

// Weekly reports persist only the code-owned identity and restrictive checkpoint, never stage evidence.
export function weeklyConfidencePromotionCheckpoint(shadow, evidence, prior, at) {
  const candidate = { key: PARAMETER, current: BASELINE, proposed: CANDIDATE, policyVersion: POLICY };
  const now = at.getTime();
  const template = createShadowPromotionLifecycle(candidate, now);
  const current = withOfflineConfidenceReplay(shadow, { ...evidence, now }).recommendations
    .find(item => item.promotionLifecycle?.template?.candidateRef === template.candidateRef);
  const samePrior = prior?.candidateRef === template.candidateRef;
  if (!current && !samePrior) return null;
  const base = samePrior ? createShadowPromotionLifecycle(candidate, prior.openedAt) : template;
  const validPrior = !samePrior || (prior.version === 1 && base && prior.openedAt <= now && prior.expiresAt === base.expiresAt
    && ["offline","expired","withdrawn","frozen"].includes(prior.stage));
  const proposal = validPrior ? advanceShadowPromotionLifecycle(base, null, now) : null;
  const stage = !proposal ? "unavailable" : samePrior && prior.stage !== "offline" ? prior.stage
    : proposal.stage === "expired" ? "expired" : shadow.autonomy.freezeRecommended ? "frozen" : current ? "offline" : "withdrawn";
  return {
    version: 1, mode: "shadow_only", candidateRef: template.candidateRef, policyVersion: POLICY,
    stage, previous: template.previous, proposed: template.proposed,
    openedAt: proposal ? base.advancedAt : null, expiresAt: proposal?.expiresAt ?? null,
    simulatedRollback: ["expired","withdrawn","frozen"].includes(stage) ? template.previous : null,
    diagnostic: current ? { offlineFixture: current.offlineFixtureReplay.summary.failed === 0
      && current.offlineFixtureReplay.guardrailsPassed ? "passed" : "failed", governedHoldout: current.governedHoldoutReplay.state } : null,
    promotionEligible: false, changesApplied: 0,
  };
}
