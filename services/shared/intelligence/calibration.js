// Numeric calibration is deliberately separate from ordinal confidence bands.
// Only independent, trusted outcome labels may be supplied by the ledger adapter.
function valid(samples) {
  return Array.isArray(samples) && samples.every(s => Number.isFinite(s.score) && s.score >= 0 && s.score <= 1 && [0, 1].includes(s.label));
}

export function fitMonotoneCalibration(samples) {
  if (!valid(samples) || samples.length === 0) throw new TypeError("Exact labelled observations required.");
  const ties = [];
  for (const { score, label } of [...samples].sort((a,b) => a.score - b.score)) {
    const last = ties.at(-1);
    if (last && last.upper === score) {
      last.count += 1;
      last.sum += label;
    } else ties.push({ lower: score, upper: score, count: 1, sum: label });
  }
  const blocks = [];
  for (const group of ties) {
    blocks.push(group);
    while (blocks.length > 1) {
      const a = blocks.at(-2), b = blocks.at(-1);
      if (a.sum / a.count <= b.sum / b.count) break;
      blocks.splice(-2, 2, { lower: a.lower, upper: b.upper, count: a.count + b.count, sum: a.sum + b.sum });
    }
  }
  return blocks.map(b => Object.freeze({ lower: b.lower, upper: b.upper, probability: b.sum / b.count, count: b.count }));
}

export function calibrationScore(samples, { bins = 10 } = {}) {
  if (!valid(samples) || !Number.isInteger(bins) || bins < 2 || bins > 100) throw new TypeError("Invalid calibration observations.");
  if (!samples.length) return { count: 0, brier: null, expectedCalibrationError: null };
  const buckets = Array.from({ length: bins }, () => ({ count: 0, prediction: 0, actual: 0 }));
  let loss = 0;
  for (const {score, label} of samples) {
    const bucket = buckets[Math.min(bins - 1, Math.floor(score * bins))];
    bucket.count += 1; bucket.prediction += score; bucket.actual += label;
    loss += (score - label) ** 2;
  }
  return {
    count: samples.length, brier: loss / samples.length,
    expectedCalibrationError: buckets.reduce((sum,b) => sum + Math.abs(b.prediction - b.actual), 0) / samples.length,
  };
}
