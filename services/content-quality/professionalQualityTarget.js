export const PROFESSIONAL_QUALITY_TARGET = 95;

export function summariseQualityTarget(scores = [], expected = scores.length) {
  const valid = scores.filter((score) => typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 100);
  const atTarget = valid.filter((score) => score >= PROFESSIONAL_QUALITY_TARGET).length;
  return { target: PROFESSIONAL_QUALITY_TARGET, scored: valid.length, expected, atTarget,
    belowTarget: valid.length - atTarget, missing: Math.max(0, expected - valid.length),
    status: !expected || valid.length !== expected ? "insufficient-evidence" : atTarget === expected ? "met" : "below-target" };
}
