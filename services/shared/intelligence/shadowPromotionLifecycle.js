import { PARAMETER_SET_VERSION, validateShadowParameter } from "./parameterRegistry.js";

const DAY = 86_400_000;
const STAGES = Object.freeze(["offline", "shadow", "canary", "rollout", "watch"]);
const TERMINAL = new Set(["rolled_back", "expired"]);
const record = (data) => Object.freeze({ ...data, mode: "shadow_only", promotionEligible: false, changesApplied: 0 });
const candidateRef = ({ key, current, proposed, policyVersion }) => `${policyVersion}:${PARAMETER_SET_VERSION}:${key}:${current}:${proposed}`;

export function createShadowPromotionLifecycle(candidate, at) {
  if (!Number.isSafeInteger(at) || at < 0 || !candidate || !/^[a-zA-Z0-9._/-]{1,80}$/.test(candidate.policyVersion ?? "")
    || !validateShadowParameter(candidate.key, candidate.proposed, candidate.current)) return null;
  const previous = Object.freeze({ key: candidate.key, value: candidate.current, version: PARAMETER_SET_VERSION });
  const proposed = Object.freeze({ key: candidate.key, value: candidate.proposed, version: PARAMETER_SET_VERSION });
  return record({ version: 1, candidateRef: candidateRef(candidate), policyVersion: candidate.policyVersion,
    previous, proposed, stage: STAGES[0], advancedAt: at, expiresAt: at + 7 * DAY, audit: Object.freeze([]) });
}

function update(state, at, action, stage, reason = null) {
  const entry = Object.freeze({ action, stage: state.stage, reason, at });
  return record({ ...state, stage, advancedAt: at, reason, audit: Object.freeze([...state.audit, entry]),
    ...(stage === "rolled_back" || stage === "expired" ? { simulatedRollback: state.previous } : {}) });
}

function validCount(value) { return Number.isSafeInteger(value) && value >= 0; }

function validEvidence(evidence, state, at) {
  return evidence?.source === "isolated_synthetic" && evidence.candidateRef === state.candidateRef
    && Number.isSafeInteger(evidence.observedAt) && evidence.observedAt >= state.advancedAt
    && evidence.observedAt <= at && evidence.observedAt >= at - DAY
    && validCount(evidence.criticalFailures) && validCount(evidence.guardrailRegressions);
}

function passesStage(evidence, stage) {
  if (evidence.stage !== stage || evidence.guardrailRegressions !== 0) return false;
  if (stage === "offline") return evidence.completeCorpus === true && validCount(evidence.total) && evidence.total > 0
    && evidence.passed === evidence.total;
  return evidence.independentOutcomes === true && validCount(evidence.samples) && evidence.samples >= 50
    && Number.isFinite(evidence.calibrationError) && evidence.calibrationError >= 0 && evidence.calibrationError <= 0.1
    && Number.isFinite(evidence.overrideRate) && evidence.overrideRate >= 0 && evidence.overrideRate <= 0.05
    && (stage === "shadow" || evidence.abortAndRollbackTested === true);
}

// Offline rehearsal only. No production endpoint accepts this evidence or applies the returned settings.
export function advanceShadowPromotionLifecycle(state, event, at) {
  if (!state || !Number.isSafeInteger(at) || at < state.advancedAt || TERMINAL.has(state.stage)) return state;
  if (at >= state.expiresAt) return update(state, at, "expire", "expired", "proposal_expired");
  if (event?.kind === "rollback" && event.candidateRef === state.candidateRef) {
    return update(state, at, "rollback", "rolled_back", "requested_rehearsal_rollback");
  }
  const evidence = event?.evidence;
  if (!validEvidence(evidence, state, at)) return state;
  if (evidence.criticalFailures > 0) return update(state, at, "abort", "rolled_back", "critical_guardrail");
  if (!STAGES.includes(state.stage) || !passesStage(evidence, state.stage)) return state;
  const next = STAGES[STAGES.indexOf(state.stage) + 1] ?? "simulation_complete";
  return update(state, at, "stage_checked", next);
}
