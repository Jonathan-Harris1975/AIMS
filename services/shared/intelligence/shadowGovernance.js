import { evaluateIndependentCalibration } from "./calibrationEvaluation.js";
import { describeParameters, validateShadowParameter } from "./parameterRegistry.js";

const POSITIVE = new Set(["resolved", "published", "converted"]);
const NEGATIVE = new Set(["wrong_autonomous_action", "complaint", "opt_out", "bounce", "privacy_incident", "policy_breach"]);
const CRITICAL = new Set(["wrong_autonomous_action", "privacy_incident", "policy_breach"]);
const BANDS = ["low", "medium", "high", "unknown"];
const CORRECTIONS = ["factual", "tone", "policy", "timing", "overreach", "underreach"];
const MINIMUM_SAMPLES = 100;

function interval(successes, total) {
  if (!total) return null;
  const p = successes / total, z = 1.96, d = 1 + z * z / total;
  const width = z * Math.sqrt((p * (1 - p) + z * z / (4 * total)) / total);
  return [Math.max(0, (p + z * z / (2 * total) - width) / d), Math.min(1, (p + z * z / (2 * total) + width) / d)];
}

// No inference from acceptance, silence, recipient praise or self-review.
// Rows are produced by an internal bounded query, never an operator payload.
export function buildShadowGovernance({ rows = [], correctionRows = [], calibrationRows = [], calibrationTruncated = false,
  criticalChannels = [], config = {}, truncated = false, replay = null, governedLessons = null } = {}) {
  const cells = new Map();
  for (const row of rows) {
    const band = BANDS.includes(row.confidence_band) ? row.confidence_band : "unknown";
    const key = [row.service_key, row.channel, row.intent_code, band].join("/");
    const cell = cells.get(key) || { service: row.service_key, channel: row.channel, intent: row.intent_code, band, decisions: 0, labelled: 0, successes: 0, harms: 0, critical: 0 };
    cell.decisions += 1;
    // The query excludes recipient/proxy labels and uses the worst credible
    // outcome, so a later favourable event cannot conceal harm.
    if (NEGATIVE.has(row.trusted_outcome)) {
      cell.harms += 1;
      if (CRITICAL.has(row.trusted_outcome)) cell.critical += 1;
    }
    if (row.attribution_status === "observed" && (POSITIVE.has(row.trusted_outcome) || NEGATIVE.has(row.trusted_outcome))) {
      cell.labelled += 1;
      if (POSITIVE.has(row.trusted_outcome)) cell.successes += 1;
    }
    cells.set(key, cell);
  }
  const segments = [...cells.values()].map(cell => ({
    ...cell,
    successRate: cell.labelled ? cell.successes / cell.labelled : null,
    confidenceInterval: interval(cell.successes, cell.labelled),
    // Confidence is currently an ordinal band, not an exact prediction.
    brier: null, expectedCalibrationError: null,
    status: cell.harms ? "degraded" : (truncated || cell.labelled < MINIMUM_SAMPLES ? "insufficient_data" : "probationary"),
    recommendedTier: cell.harms ? "T0" : "T1",
    freezeRecommended: cell.critical > 0,
  }));
  // This corpus evaluates the current safety baseline, not the proposed parameter values.
  const baselineReplayPassed = Number.isSafeInteger(replay?.total)
    && replay.total > 0 && replay.failed === 0 && replay.passed === replay.total;
  const exact = evaluateIndependentCalibration(calibrationRows, { truncated: truncated || calibrationTruncated });
  const parameters = describeParameters(config);
  const recommendations = [];
  for (const parameter of parameters) {
    const affected = segments.filter(segment => segment.service === parameter.service && segment.harms > 0);
    if (!affected.length) continue;
    const value = Math.min(parameter.ceiling, Number((parameter.effective + parameter.step).toFixed(4)));
    if (validateShadowParameter(parameter.key, value, parameter.effective)) {
      recommendations.push({ key: parameter.key, current: parameter.effective, proposed: value,
        reason: "trusted_harm_detected", state: "shadow_only", replayState: "not_tested", replayPassed: null, promotionEligible: false });
    }
  }
  // Correction categories are gold evidence of a requested change, NOT proof
  // of an outcome. Aggregate candidates contain neither text nor subject IDs.
  const lessons = CORRECTIONS.flatMap(category => {
    const count = Number(correctionRows.find(row => row.correction_category === category)?.count || 0);
    return count >= 5 ? [{ category, count, status: "candidate", active: false }] : [];
  });
  return {
    version: 1, mode: "shadow_only", dataTruncated: truncated === true,
    calibration: { state: exact.exactLabelledCount ? "exact_score_evaluation" : segments.some(s => s.labelled) ? "band_reliability_only" : "insufficient_data",
      exactConfidenceAvailable: exact.exactLabelledCount > 0, minimumSamples: MINIMUM_SAMPLES, segments, exact },
    parameters, recommendations, lessons: governedLessons ? governedLessons.lessons : lessons,
    governedLessons,
    autonomy: { effective: config.intelligenceCircuitBreakerEnabled === true ? "existing_policy_with_breaker" : "existing_policy",
      promotionEligible: false,
      circuitBreaker: { enabled: config.intelligenceCircuitBreakerEnabled === true, historicalCriticalChannels: criticalChannels },
      freezeRecommended: criticalChannels.length > 0 || segments.some(segment => segment.freezeRecommended),
      demotionRecommended: segments.some(segment => segment.harms > 0) },
    baselineReplayPassed, replayPassed: baselineReplayPassed, changesApplied: 0,
  };
}
