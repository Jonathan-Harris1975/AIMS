import { calibrationScore, fitMonotoneCalibration } from "./calibration.js";

// Code-owned statistical floors, independent of proposed settings.
const MIN_TRAINING = 100;
const MIN_HOLDOUT = 50;
const MIN_PER_CLASS = 10;
const MAX_ECE = 0.1;

function usable(rows, minimum) {
  return rows.length >= minimum && rows.filter(s => s.label === 1).length >= MIN_PER_CLASS
    && rows.filter(s => s.label === 0).length >= MIN_PER_CLASS;
}

function weightedBrier(samples) {
  let weight = 0, loss = 0;
  for (const sample of samples) {
    const riskWeight = { low: 1, medium: 2, high: 5, unknown: 5 }[sample.risk] ?? 5;
    weight += riskWeight;
    loss += riskWeight * (sample.score - sample.label) ** 2;
  }
  return weight ? loss / weight : null;
}

function applyMap(map, score) {
  return (map.find(block => score <= block.upper) || map.at(-1)).probability;
}

function evaluate({ training, holdout, globalTraining, truncated }) {
  const raw = calibrationScore(holdout);
  const basis = usable(training, MIN_TRAINING) ? "segment" : usable(globalTraining, MIN_TRAINING) ? "global" : null;
  const result = { trainingCount: training.length, holdoutCount: holdout.length,
    raw: { ...raw, costWeightedBrier: weightedBrier(holdout) },
    fitted: null, basis, state: "insufficient_data", qualifiesForReplay: false };
  if (truncated || !basis || !usable(holdout, MIN_HOLDOUT)) return result;
  const map = fitMonotoneCalibration(basis === "segment" ? training : globalTraining);
  const calibrated = holdout.map(s => ({ ...s, score: applyMap(map, s.score) }));
  result.fitted = { ...calibrationScore(calibrated), costWeightedBrier: weightedBrier(calibrated) };
  const acceptable = result.fitted.brier <= raw.brier
    && result.fitted.costWeightedBrier <= result.raw.costWeightedBrier
    && result.fitted.expectedCalibrationError <= MAX_ECE;
  // Global fallback is deliberately not treated as proven segment competence.
  result.state = acceptable ? (basis === "segment" ? "heldout_pass" : "global_fallback") : "heldout_rejected";
  result.qualifiesForReplay = acceptable && basis === "segment";
  return result;
}

export function evaluateIndependentCalibration(rows = [], { truncated = false } = {}) {
  const samples = rows.filter(r => Number.isFinite(r.confidence_score) && r.confidence_score >= 0 && r.confidence_score <= 1
    && [0,1].includes(r.label) && ["training","holdout"].includes(r.partition))
    .map(r => ({ score: r.confidence_score, label: r.label, partition: r.partition, risk: r.risk_band,
      segment: [r.service_key,r.channel,r.intent_code,r.risk_band,r.policy_version || "unknown"].join("/") }));
  const training = samples.filter(s => s.partition === "training");
  const holdout = samples.filter(s => s.partition === "holdout");
  const global = evaluate({ training, holdout, globalTraining: training, truncated });
  const segments = [...new Set(samples.map(s => s.segment))].sort().map(segment => ({
    segment, ...evaluate({ training: training.filter(s => s.segment === segment),
      holdout: holdout.filter(s => s.segment === segment), globalTraining: training, truncated }),
  }));
  return { version: 1, rawScoreNotProbability: true, dataTruncated: truncated,
    exactLabelledCount: samples.length, global, segments, mode: "shadow_only" };
}
