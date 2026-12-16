// Baseline policy values are code-owned. Recommendations never replace them.
export const PARAMETER_SET_VERSION = "intelligence-parameters/v1";
export const PARAMETER_REGISTRY = Object.freeze({
  smartResponseMinimumConfidence: Object.freeze({ service: "comms_hub", baseline: 0.86, floor: 0.86, ceiling: 1, step: 0.02, direction: "increase" }),
  smartResponseChatMinimumConfidence: Object.freeze({ service: "comms_hub", baseline: 0.62, floor: 0.62, ceiling: 1, step: 0.02, direction: "increase" }),
  outreachQualificationThreshold: Object.freeze({ service: "outreach", baseline: 75, floor: 75, ceiling: 100, step: 2, direction: "increase" }),
  outreachMinimumReplyConfidence: Object.freeze({ service: "outreach", baseline: 0.9, floor: 0.9, ceiling: 1, step: 0.02, direction: "increase" }),
});

export function validateShadowParameter(key, value, current) {
  const spec = Object.hasOwn(PARAMETER_REGISTRY, key) && PARAMETER_REGISTRY[key];
  if (!spec || !Number.isFinite(value) || !Number.isFinite(current)) return false;
  return current >= spec.floor && current <= spec.ceiling
    && value >= current && value <= spec.ceiling
    && value - current <= spec.step + 1e-10
    && (key !== "outreachQualificationThreshold" || Number.isInteger(value));
}

export function describeParameters(config = {}) {
  return Object.entries(PARAMETER_REGISTRY).map(([key, spec]) => ({
    key, ...spec, version: PARAMETER_SET_VERSION,
    effective: Object.hasOwn(config, key) && Number.isFinite(config[key]) ? config[key] : spec.baseline,
    mode: "shadow_only", rollback: "retain_current_policy",
  }));
}
