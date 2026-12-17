import { booleanValue } from "../../services/comms-hub/config.js";

const AGE_MS = 7 * 86_400_000;
const RUN_ID = /^hkr_[0-9a-hjkmnp-tv-z]{26}$/;
const VERSION = "comms-ops-advisory/v1";
const SIGNALS = Object.freeze({
  delivery_reconciliation: [
    "Comms Hub delivery reconciliation needs review",
    "Review the exact existing provider receipt before any operator decision. Do not resend from this finding.",
  ],
  exhausted_delay: [
    "Comms Hub delayed work exhausted its existing attempts",
    "Inspect the retained lease and receipt via the existing operations runbook. Do not replay from this finding.",
  ],
  provider_degradation: [
    "Comms Hub observed a degraded or rate-limited provider",
    "Compare the authorised passive provider status to the approved privacy route before any routing review.",
  ],
  cost_coverage_gap: [
    "Outreach recorded incomplete cost coverage",
    "Check attribution and receipt coverage before comparing cost. Unknown usage is not zero.",
  ],
});

const countPositive = value => Number.isSafeInteger(value) && value > 0;

function exactDate(value) {
  return typeof value === "string" && ISO.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function validateCommsAdvisory(input, capturedAt) {
  if (input === null) return null;
  if (!input || Object.keys(input).length !== 4 || input.schemaVersion !== VERSION ||
      !RUN_ID.test(input.runId) || !exactDate(input.observedAt) || !exactDate(capturedAt) ||
      Date.parse(input.observedAt) > Date.parse(capturedAt) ||
      Date.parse(capturedAt) - Date.parse(input.observedAt) > AGE_MS ||
      !Array.isArray(input.signals) || !input.signals.length ||
      input.signals.some((id, i) => !Object.hasOwn(SIGNALS, id) || (i > 0 && id <= input.signals[i - 1]))) {
    throw new Error("Invalid retained Comms Hub advisory evidence");
  }
  return { schemaVersion: VERSION, runId: input.runId, observedAt: input.observedAt, signals: [...input.signals] };
}

export async function readContentCommsAdvisory({ env = process.env, capturedAt, getRepository = async () => {
  const { getCommsHubContext } = await import("../../services/comms-hub/runtime.js");
  return getCommsHubContext().housekeepingRepository;
} } = {}) {
  if (!booleanValue(env.COMMS_HUB_INTELLIGENCE_RAMS_ADVISORY_ENABLED) ||
      !booleanValue(env.COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED)) return undefined;
  if (!exactDate(capturedAt)) return null;
  try {
    const repository = await getRepository();
    const row = await repository.readOperationsAdvisory({
      before: capturedAt, after: new Date(Date.parse(capturedAt) - AGE_MS).toISOString(),
    });
    if (!row) return null;
    const signals = [
      (countPositive(row.ambiguous) || countPositive(row.aged_sending)) && "delivery_reconciliation",
      countPositive(row.exhausted) && "exhausted_delay",
      (countPositive(row.degraded) || countPositive(row.rate_limited) || countPositive(row.unavailable)) && "provider_degradation",
      row.cost_gap === 1 && "cost_coverage_gap",
    ].filter(Boolean).sort();
    return signals.length ? validateCommsAdvisory({ schemaVersion: VERSION, runId: row.run_id,
      observedAt: row.completed_at, signals }, capturedAt) : null;
  } catch {
    // Optional evidence is not a dispatch instruction or a clean bill of health.
    return null;
  }
}

export function contentCommsAdvisoryEntries(advisory, capturedAt) {
  if (!advisory) return [];
  const exact = validateCommsAdvisory(advisory, capturedAt);
  return exact.signals.map(signal => {
    const [title, exactRemediation] = SIGNALS[signal];
    return {
      findingId: `comms-ops-${exact.runId}-${signal}`,
      title, exactRemediation, owner: "AIMS operations", severity: "Low",
      confidence: "Confirmed", classification: "future_guidance", allowedFixClass: "",
      affectedPaths: [], sourceFindingIds: [exact.runId],
      evidence: [`Retained Comms Hub telemetry stage: ${exact.runId} at ${exact.observedAt}.`],
      verificationMethod: "Compare the advisory with the same retained AIMS telemetry stage.",
      acceptanceCriterion: "Retain as advisory only; it does not create a repair or change authority.",
    };
  });
}
