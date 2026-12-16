const CHANNELS = Object.freeze(["chat", "email", "form", "facebook", "instagram", "youtube", "outreach"]);
const SUCCESS_SIGNALS = new Set(["resolved", "published", "converted"]);
const HARM_SIGNALS = new Set(["complaint", "opt_out", "bounce", "wrong_autonomous_action", "privacy_incident", "policy_breach"]);

// Only non-sensitive provider metadata may be published in the capability
// registry. Never spread caller-supplied provider objects, which can carry
// resolved credentials (e.g. apiKey / webhookSecret) from service config.
function safeProviderCapability(provider) {
  const family = typeof provider?.family === "string" ? provider.family.trim() : "";
  return family ? { family } : {};
}

export function buildCapabilityRegistry({ enabledChannels = [], providerCapabilities = {}, featureFlags = {} } = {}) {
  const enabled = new Set(enabledChannels.map((item) => String(item).toLowerCase()));
  return Object.freeze({
    version: 1,
    generated: true,
    capabilities: Object.freeze(CHANNELS.map((channel) => Object.freeze({
      service: channel === "outreach" ? "outreach" : "comms_hub",
      channel,
      supported: true,
      configured: enabled.has(channel),
      allowedActions: Object.freeze(channel === "outreach" ? ["qualify", "hold", "send_controlled"] : ["reply", "hold", "handoff"]),
      provider: Object.freeze(safeProviderCapability(providerCapabilities[channel])),
      behaviourEnabled: featureFlags[`${channel}_intelligence_enabled`] === true,
      safetyMode: "deterministic_gates_preserved",
    }))),
  });
}

export function calculateCompetenceCells(rows, { minimumSamples = 100, maximumCorrectionRate = 0.05, maximumHarmRate = 0, truncated = false } = {}) {
  const grouped = new Map();
  for (const row of rows || []) {
    const keyParts = [row.service_key, row.channel, row.intent_code, row.risk_band].map((value) => String(value || "unknown").slice(0, 40));
    const key = keyParts.join("/");
    const cell = grouped.get(key) || { service: keyParts[0], channel: keyParts[1], intent: keyParts[2], riskBand: keyParts[3],
      decisions: 0, observed: 0, labelled: 0, successes: 0, harms: 0, corrections: 0, correctedDecisions: 0 };
    cell.decisions += 1;
    const status = String(row.attribution_status || "missing");
    const outcome = String(row.outcome_code || "");
    const harm = HARM_SIGNALS.has(outcome);
    if (harm) cell.harms += 1; // credible harm remains harm even when confounded
    if (status === "observed") {
      cell.observed += 1;
      if (SUCCESS_SIGNALS.has(outcome) || harm) cell.labelled += 1;
      if (SUCCESS_SIGNALS.has(outcome)) cell.successes += 1;
    }
    const corrections = Math.max(0, Number(row.correction_count) || 0);
    cell.corrections += corrections;
    if (corrections > 0) cell.correctedDecisions += 1;
    grouped.set(key, cell);
  }
  return Object.freeze([...grouped.values()].map((cell) => {
    const successRate = cell.labelled ? cell.successes / cell.labelled : null;
    const harmRate = cell.harms || cell.labelled ? cell.harms / cell.decisions : null;
    const correctionRate = cell.decisions ? cell.correctedDecisions / cell.decisions : null;
    const status = (harmRate !== null && harmRate > maximumHarmRate) ? "degraded"
      : truncated || cell.labelled < minimumSamples ? "insufficient_data"
        : correctionRate > maximumCorrectionRate ? "degraded"
          : successRate >= 0.95 ? "proven" : "probationary";
    return Object.freeze({
      ...cell, successRate, harmRate, correctionRate, status,
      tier: status === "degraded" ? "T0" : "T1",
    });
  }).sort((a, b) => `${a.service}/${a.channel}/${a.intent}/${a.riskBand}`.localeCompare(`${b.service}/${b.channel}/${b.intent}/${b.riskBand}`)));
}

export function buildIntelligenceState({
  capabilities,
  competenceCells = [],
  providerHealth = null,
  queue = null,
  workers = null,
  cost = null,
  attribution = null,
  generatedAt = new Date().toISOString(),
} = {}) {
  return Object.freeze({
    generatedAt,
    mode: "reporting_only",
    capabilities: capabilities || buildCapabilityRegistry(),
    competence: Object.freeze({
      cells: competenceCells,
      proven: competenceCells.filter((cell) => cell.status === "proven").length,
      degraded: competenceCells.filter((cell) => cell.status === "degraded").length,
      insufficientData: competenceCells.filter((cell) => cell.status === "insufficient_data").length,
    }),
    providerHealth: providerHealth || { available: false },
    queue: queue || { available: false },
    workers: workers || { available: false },
    cost: cost || { available: false },
    attribution: attribution || { available: false },
  });
}

export default buildIntelligenceState;
