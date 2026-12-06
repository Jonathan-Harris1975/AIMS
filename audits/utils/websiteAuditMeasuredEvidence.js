const providers = {
  searchConsole: ["google-search-console", { clicks: "count", impressions: "count" }],
  analytics: ["site-analytics", { sessions: "count", conversionEvents: "count" }],
  sales: ["sales-export", { orders: "count" }],
  fieldCoreWebVitals: ["crux-field-export", { lcpMsP75: "ms", inpMsP75: "ms", clsP75: "cls" }],
};
const noDataStatuses = ["missing", "invalid", "unavailable", "not_configured"];
const origin = "https://jonathan-harris.online";

function validPeriod(value) {
  const { month, start, end } = value || {};
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month || "") || start !== `${month}-01`) return null;
  const last = new Date(`${start}T12:00:00Z`);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  return Number.isFinite(last.getTime()) && end === last.toISOString().slice(0, 10) ? { month, start, end } : null;
}

function metric(value, unit) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  if (unit === "count" && (!Number.isSafeInteger(value) || value > 1e12)) return null;
  if (unit === "ms" && (value <= 0 || value > 60 * 60 * 1000)) return null;
  if (unit === "cls" && value > 1000) return null;
  return value;
}

export function compactWebsiteMeasurement(raw) {
  const period = validPeriod(raw?.period);
  const envelopeValid = raw?.origin === origin && raw?.schemaVersion === "website-measurement-evidence/v1" && period;
  const sources = Object.fromEntries(Object.entries(providers).map(([name, [provider, rules]]) => {
    if (!envelopeValid) return [name, { status: raw ? "invalid" : "missing" }];
    const row = raw.sources?.[name];
    if (!row) return [name, { status: "missing" }];
    if (noDataStatuses.includes(row.status)) return [name, { status: row.status }];
    if (!["available", "partial"].includes(row.status) || row.provider !== provider) return [name, { status: "invalid" }];
    const metrics = Object.fromEntries(Object.entries(rules).flatMap(([key, kind]) => {
      const value = metric(row.metrics?.[key], kind);
      return value === null ? [] : [[key, value]];
    }));
    const observed = Object.keys(metrics).length;
    if (!observed) return [name, { status: "invalid" }];
    return [name, { status: observed === Object.keys(rules).length && row.status === "available" ? "available" : "partial", provider, metrics }];
  }));
  return {
    schemaVersion: "website-measurement-evidence/v1", origin,
    period: envelopeValid ? period : null, sources,
    generativeCitations: { status: "not_measured", assessment: "citation_readiness_only" },
    provenance: "validated operator-supplied aggregate; not independent provider verification",
  };
}

const unscored = basis => ({ score: null, status: "Not Scored - Measurement Not Verified", basis });

export function applyWebsiteMeasurementLimits(scorecard, evidence) {
  // A single aggregate period cannot support change or attribution. Generic
  // conversion event totals are not newsletter or playback event breakdowns.
  scorecard.trafficGrowth = unscored("A matched comparison period is not supplied. Search and analytics observations do not establish growth.");
  scorecard.newsletterSignUp = unscored("Generic conversion event totals do not verify newsletter signups or signup rate.");
  scorecard.podcastClickThrough = unscored("No podcast-specific click-through event measurement is supplied.");
  scorecard.llmDiscoverability = unscored("Generative citations are not measured. AEO and GEO describe citation readiness, not observed citations.");
  const field = evidence?.sources?.fieldCoreWebVitals || { status: "missing" };
  if (field.status !== "available" || !evidence?.period?.month ||
      !["lcpMsP75", "inpMsP75", "clsP75"].every(key => Number.isFinite(field?.metrics?.[key]))) {
    scorecard.coreWebVitalsPerformance = unscored("Complete field Core Web Vitals p75 measurements are not supplied. Lab tests cannot substitute.");
  } else if (scorecard.coreWebVitalsPerformance?.score != null) {
    const { lcpMsP75, inpMsP75, clsP75 } = field.metrics;
    scorecard.coreWebVitalsPerformance = {
      ...scorecard.coreWebVitalsPerformance, status: "Scored - Supplied Field Aggregate",
      basis: `Period ${evidence.period.month}: p75 LCP ${lcpMsP75} ms, INP ${inpMsP75} ms, CLS ${clsP75}. ${evidence.provenance}.`,
    };
  }
  return scorecard;
}
