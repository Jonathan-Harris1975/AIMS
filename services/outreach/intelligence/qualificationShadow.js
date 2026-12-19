import { createHash } from "node:crypto";
import { OUTREACH_QUALIFICATION_POLICY_VERSION, OUTREACH_QUALIFICATION_THRESHOLD, scoreOpportunity } from "../utils/qualification.js";

const V2 = "outreach-qualification-v2";
const COMPONENTS = Object.freeze({
  evidence: 30, relevance: 25, contact: 20, recentActivity: 10, credibility: 10, historicalEngagement: 5,
});
const OUTCOMES = ["reply", "acceptance", "publication"];
const GATES = ["editorialEvidence", "recipientEligible", "validated", "notPaidOnly"];
const CONSTRAINT = 2;
const MAX_ROWS = 400;
const HORIZON = 30;
const PLAN = Object.freeze({ id: "subject-style-fixture-v1", dimension: "subject_style", arms: ["baseline", "descriptive"] });
const COHORT_VERSION = "outreach-shadow-synthetic/v1";
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const rounded = n => Math.round(n * 1e6) / 1e6;
const weightsV1 = Object.values(COMPONENTS);
const names = Object.keys(COMPONENTS);
const historyIndex = names.indexOf("historicalEngagement");
const answer = (state, extra = {}) => ({ state, promotionEligible: false, ...extra });

// Consult only an already-qualified baseline result with its exact score and named
// hard gates intact. The shadow score is never used to evaluate eligibility.
function vector(baseline) {
  if (baseline?.policyVersion !== OUTREACH_QUALIFICATION_POLICY_VERSION || baseline.qualified !== true ||
      !GATES.every(gate => baseline.mandatoryGates?.[gate] === true) ||
      Object.values(baseline.mandatoryGates).some(status => status !== true)) return null;
  const values = names.map(name => baseline.components?.[name]);
  if (values[historyIndex] !== 0) return null; // No verified historical signals enter fixture replay.
  if (values.some((value, i) => !Number.isInteger(value) || value < 0 || value > weightsV1[i]) ||
      values.reduce((sum, value) => sum + value, 0) !== baseline.total || baseline.total < OUTREACH_QUALIFICATION_THRESHOLD) return null;
  return values.map((value, i) => value / weightsV1[i]);
}

function weightsAtBound(candidate) {
  // Project onto the box around the baseline intersected with a fixed 100-point total.
  // All weights stay positive: adding any feature point can never lower rank.
  const bound = (weight, i) => i === historyIndex ? weightsV1[i] : clamp(weight, weightsV1[i] - CONSTRAINT, weightsV1[i] + CONSTRAINT);
  let low = -100;
  let high = 100;
  for (let i = 0; i < 42; i++) {
    const shift = (low + high) / 2;
    const total = candidate.reduce((sum, weight, j) => sum + bound(weight - shift, j), 0);
    if (total > 100) low = shift;
    else high = shift;
  }
  return candidate.map((weight, i) => bound(weight - (low + high) / 2, i));
}

const score = (weights, features) => weights.reduce((total, weight, i) => total + weight * features[i], 0);
const probability = (rankScore, intercept) => 1 / (1 + Math.exp(-(rankScore - 85) / 10 - intercept));
const mean = (items, fn) => items.reduce((total, item, index) => total + fn(item, index), 0) / items.length;

function fit(training) {
  let weights = weightsV1;
  let intercept = 0;
  for (let step = 0; step < 120; step++) {
    const residuals = training.map(({ features, label }) => probability(score(weights, features), intercept) - label);
    weights = weightsAtBound(weights.map((weight, i) => weight - 2 * (mean(training, ({ features }, row) => features[i] *
      residuals[row]) / 10 + 0.01 * (weight - weightsV1[i]))));
    intercept = clamp(intercept - 0.2 * mean(residuals, r => r), -4, 4);
  }
  return { weights, intercept };
}

const unique = (items, field) => new Set(items.map(item => item[field])).size === items.length;
const exactFixture = item => item?.provenance === COHORT_VERSION && /^fixture-[a-z0-9-]{1,50}$/.test(item.subjectKey || "");
const enough = items => items.length >= 18 && [0, 1].every(label => items.filter(item => item.label === label).length >= 5);

export function evaluateQualificationFixture(rows, outcome) {
  if (!OUTCOMES.includes(outcome) || !Array.isArray(rows) || rows.length > MAX_ROWS ||
      rows.some(item => !exactFixture(item)) || !unique(rows, "subjectKey")) return answer("invalid_fixture");
  const points = rows.map(item => ({
    features: vector(item.baseline), label: item.labels?.[outcome], at: item.at, partition: item.partition,
  }));
  if (points.some(item => !item.features || ![0, 1].includes(item.label) || !["train", "holdout"].includes(item.partition)
      || !Number.isSafeInteger(item.at) || item.at < 0)) return answer("invalid_fixture");
  const training = points.filter(item => item.partition === "train");
  const holdout = points.filter(item => item.partition === "holdout");
  if (!enough(training) || !enough(holdout)) return answer("insufficient_fixture");
  if (Math.max(...training.map(item => item.at)) >= Math.min(...holdout.map(item => item.at))) return answer("invalid_fixture");
  const { weights, intercept } = fit(training);
  // Same training-only intercept budget for the comparator; neither is tuned on holdout.
  let v1Intercept = 0;
  for (let step = 0; step < 120; step++) {
    v1Intercept = clamp(v1Intercept - 0.2 * mean(training, item =>
      probability(score(weightsV1, item.features), v1Intercept) - item.label), -4, 4);
  }
  const v2 = item => probability(score(weights, item.features), intercept);
  const candidateBrier = mean(holdout, item => (v2(item) - item.label) ** 2);
  const importance = names.map((_, i) => rounded(mean(holdout, (item, index) => {
    const features = [...item.features];
    features[i] = holdout[(index + 1) % holdout.length].features[i];
    return (v2({ features }) - item.label) ** 2;
  }) - candidateBrier));
  const baselineRank = holdout.map((item, index) => ({ index, points: score(weightsV1, item.features) }))
    .sort((a, b) => b.points - a.points);
  const shadowRank = baselineRank.map(item => ({ ...item, shadowPoints: score(weights, holdout[item.index].features) }))
    .sort((a, b) => b.shadowPoints - a.shadowPoints);
  const first = shadowRank[0];
  const featurePoints = holdout[first.index].features;
  return answer("synthetic_evaluated", {
    outcome, train: training.length, holdout: holdout.length,
    componentWeights: Object.fromEntries(names.map((name, i) => [name, rounded(weights[i])])),
    featureImportance: Object.fromEntries(names.map((name, i) => [name, importance[i]])),
    ranking: { changedPositions: shadowRank.filter(({ index }, position) => index !== baselineRank[position].index).length,
      exampleExplanation: { baseline: rounded(first.points), shadow: rounded(first.shadowPoints),
        scoreComponents: Object.fromEntries(names.map((name, i) => [name, rounded(weights[i] * featurePoints[i])])) } },
    calibration: {
      baselineBrier: rounded(mean(holdout, item => (probability(score(weightsV1, item.features), v1Intercept) - item.label) ** 2)),
      candidateBrier: rounded(candidateBrier),
      candidateMeanPrediction: rounded(mean(holdout, v2)),
      observedRate: rounded(mean(holdout, item => item.label)),
    },
  });
}

// A version-bound allocation is stable across restarts and assignment order.
// This accepts only fixture identities and is not wired to any sender.
export function assignVariantFixture(item) {
  if (!exactFixture(item) || item.risk !== "low" || item.compliancePassed !== true || !vector(item.baseline)) return null;
  const byte = createHash("sha256").update(PLAN.id).update("\0").update(item.subjectKey).digest()[0];
  return PLAN.arms[byte & 1];
}

function interval(events, n) {
  const p = events / n;
  const z = 2.576;
  const variance = (p * (1 - p) + z * z / (4 * n)) / n;
  const normaliser = 1 + z * z / n;
  const centre = (p + z * z / (2 * n)) / normaliser;
  const radius = z * Math.sqrt(variance) / normaliser;
  return [Math.max(0, centre - radius), Math.min(1, centre + radius)];
}

export function evaluateVariantFixture(rows) {
  if (!Array.isArray(rows) || rows.length > HORIZON * 2 || !unique(rows.filter(Boolean), "subjectKey") ||
      rows.some(item => !item || !assignVariantFixture(item) || item.arm !== assignVariantFixture(item) ||
        typeof item.guardrailBreach !== "boolean")) return answer("invalid_fixture");
  if (rows.some(item => item.guardrailBreach)) return answer("stopped_guardrail");
  if (rows.some(item => ![0, 1].includes(item.label))) return answer("invalid_fixture");
  const [baseline, candidate] = PLAN.arms.map(arm => rows.filter(item => item.arm === arm));
  if ([baseline, candidate].some(items => items.length > HORIZON)) return answer("invalid_fixture");
  if ([baseline, candidate].some(items => items.length < HORIZON)) return answer("awaiting_fixed_horizon");
  const successes = items => items.reduce((total, item) => total + item.label, 0);
  const [b, c] = [baseline, candidate].map(items => interval(successes(items), HORIZON));
  return answer(c[0] > b[1] ? "synthetic_candidate_signal" : c[1] < b[0] ? "synthetic_harm_signal" : "synthetic_inconclusive", {
    dimension: PLAN.dimension, baselineN: HORIZON, candidateN: HORIZON, baselineInterval: b.map(rounded), candidateInterval: c.map(rounded),
  });
}

// Fixtures intentionally vary two plausible baseline components while producing a
// qualifying result. Labels/plans are local known data, not real observations.
function fixture(index) {
  return {
    provenance: COHORT_VERSION, subjectKey: `fixture-${index}`, at: index, partition: index < 30 ? "train" : "holdout",
    risk: "low", compliancePassed: true,
    baseline: scoreOpportunity({
      keyword: "ai governance", evidence: { classification: index % 3 ? "strong_probable" : "confirmed", supportingExcerpt: "ai governance", recentActivity: Boolean(index % 2) },
      contact: { eligible: true, editorialContact: true }, validation: { status: "valid" },
    }),
    labels: { reply: index % 2, acceptance: Number(index % 3 === 0), publication: Number(index % 4 === 0) },
  };
}

function buildFixtureReport() {
  const rows = Array.from({ length: 60 }, (_, index) => fixture(index));
  const plan = Object.fromEntries(PLAN.arms.map(arm => [arm, []]));
  for (let i = 0; i < MAX_ROWS && PLAN.arms.some(arm => plan[arm].length < HORIZON); i++) {
    const row = fixture(i);
    const arm = assignVariantFixture(row);
    if (plan[arm].length < HORIZON) plan[arm].push({ ...row, arm, label: row.labels.reply, guardrailBreach: false });
  }
  return JSON.stringify({
    state: "shadow_only", versions: { baseline: OUTREACH_QUALIFICATION_POLICY_VERSION, candidate: V2 },
    real: { state: "unavailable_exact_join", ranking: null, variantLift: null, historicalEngagement: null },
    synthetic: { qualification: OUTCOMES.map(outcome => evaluateQualificationFixture(rows, outcome)),
      variants: evaluateVariantFixture(Object.values(plan).flat()) },
    promotionEligible: false,
  });
}

let fixtureReport;
export function readOutreachQualificationShadow(config) {
  if (config?.outreachIntelligenceLedgerEnabled !== true || config?.outreachIntelligenceQualificationShadowEnabled !== true) {
    return { state: "disabled" };
  }
  // Cache only fixed versioned fixture output, never caller data or authorisation.
  fixtureReport ??= buildFixtureReport();
  return JSON.parse(fixtureReport);
}
