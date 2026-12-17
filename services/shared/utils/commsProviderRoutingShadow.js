const ROUTES = new Set(["commsHubTriage", "commsHubSummary"]);
const PROVIDERS = new Set(["commsFreePrimary", "commsFreeBackup", "commsFreeFallback"]);
const WINDOW_MS = 15 * 60_000;
const SAMPLE_CAP = 24;
const MINIMUM_SAMPLE = 8;
const FRESH_MS = 5 * 60_000;

export function commsProviderRoutingShadowEnabled(env = process.env) {
  return String(env.COMMS_HUB_PROVIDER_ROUTING_SHADOW_ENABLED ?? "").trim().toLowerCase() === "true";
}

function eligible(routeKey, provider, model) {
  return ROUTES.has(routeKey) && PROVIDERS.has(provider) && typeof model === "string"
    && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*:free$/i.test(model);
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

// Replica-local and bounded; never stores content, errors, credentials or correlation IDs.
export function createCommsProviderRoutingShadow({ now = Date.now } = {}) {
  const cells = new Map();
  function record({ routeKey, provider, model, outcome, durationMs, responseCostUsd }) {
    if (!eligible(routeKey, provider, model) || !["accepted", "capacity_failure", "other_failure"].includes(outcome)) return;
    const at = now();
    const key = `${routeKey}:${provider}`;
    const previous = cells.get(key);
    const history = previous?.model === model ? previous.history.filter(row => at - row.at <= WINDOW_MS && at >= row.at) : [];
    history.push({ at, outcome,
      durationMs: Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null,
      cost: Number.isFinite(responseCostUsd) && responseCostUsd >= 0 ? responseCostUsd : null });
    cells.set(key, { model, history: history.slice(-SAMPLE_CAP) });
  }

  function summarize(routeKey, { provider, model }) {
    const cell = cells.get(`${routeKey}:${provider}`);
    const at = now();
    const rows = cell?.model === model ? cell.history.filter(row => at - row.at <= WINDOW_MS && at >= row.at) : [];
    const accepted = rows.filter(row => row.outcome === "accepted");
    const tail = rows.slice(-2);
    return {
      provider, samples: rows.length, accepted: accepted.length,
      capacityFailures: rows.filter(row => row.outcome === "capacity_failure").length,
      otherFailures: rows.filter(row => row.outcome === "other_failure").length,
      unknownResponseCosts: accepted.filter(row => row.cost === null).length,
      zeroResponseCosts: accepted.filter(row => row.cost === 0).length,
      medianAcceptedLatencyMs: median(accepted.map(row => row.durationMs).filter(Number.isFinite)),
      recent: rows.length > 0 && at - rows.at(-1).at <= FRESH_MS,
      recentAcceptance: rows.at(-1)?.outcome === "accepted" && at - rows.at(-1).at <= FRESH_MS,
      recentCapacityStreak: tail.length === 2 && tail.every(row => row.outcome === "capacity_failure" && at - row.at <= FRESH_MS),
    };
  }

  function assess(routeKey, chain, { strictPrivacy = false, sticky = false } = {}) {
    const base = { routeKey, action: "observe_only", changesRouting: false };
    const [primary, fallback] = chain || [];
    if (sticky || !strictPrivacy || !primary || !fallback ||
        !eligible(routeKey, primary.provider, primary.model) || !eligible(routeKey, fallback.provider, fallback.model) ||
        primary.model === fallback.model || primary.provider === fallback.provider) return { ...base, state: "policy_hold" };
    const p = summarize(routeKey, primary), f = summarize(routeKey, fallback);
    const evidence = [p, f];
    if (!p.recent || !f.recent || p.samples < MINIMUM_SAMPLE || f.samples < MINIMUM_SAMPLE) {
      return { ...base, state: "insufficient_fresh_evidence", evidence };
    }
    if (p.accepted < 2 || f.accepted < MINIMUM_SAMPLE || p.unknownResponseCosts || f.unknownResponseCosts ||
        p.zeroResponseCosts !== p.accepted || f.zeroResponseCosts !== f.accepted ||
        p.medianAcceptedLatencyMs === null || f.medianAcceptedLatencyMs === null) {
      return { ...base, state: "cost_or_acceptance_unproven", evidence };
    }
    if (p.otherFailures || f.otherFailures || f.capacityFailures || !f.recentAcceptance || !p.recentCapacityStreak ||
        p.capacityFailures / p.samples < 0.5) return { ...base, state: "keep_configured_order", evidence };
    return { ...base, state: "candidate_for_controlled_review", candidate: f.provider, evidence };
  }
  return Object.freeze({ record, assess });
}

export function commsProviderAttemptOutcome(error) {
  return (error?.name === "AIProviderRequestError" && [429, 502, 503, 504].includes(Number(error?.status)))
    || error?.code === "OPENROUTER_TIMEOUT" ? "capacity_failure" : "other_failure";
}

export const commsProviderRoutingShadow = createCommsProviderRoutingShadow();
export const commsProviderRoutingShadowRoutes = Object.freeze([...ROUTES]);
