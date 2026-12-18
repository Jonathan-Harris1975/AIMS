// Private, pre-authorised analytics imports and manually observed Apple chart evidence.
// This module does not establish source authorisation or provider authenticity.
const DAY = 86_400_000;
const VERSION = 1;
const METRICS = new Set(["downloads", "listeners", "engaged_listeners", "plays", "followers", "completion_rate"]);
const PROVIDERS = new Set(["apple_podcasts", "spotify", "youtube", "host"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const APPLE_ID = /^[1-9]\d{0,14}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const valid = (rule, value) => typeof value === "string" && rule.test(value);
const invalid = (reason) => ({ version: VERSION, status: "invalid", reason });
const absent = () => ({ version: VERSION, status: "unavailable", reason: "not_imported" });
const compareText = (a, b) => a === b ? 0 : a < b ? -1 : 1;

function time(value, kind) {
  if (!valid(kind === "day" ? DATE : STAMP, value)) return NaN;
  const n = Date.parse(value);
  if (!Number.isFinite(n)) return NaN;
  const normalized = new Date(n).toISOString();
  if (kind === "day") return normalized.slice(0, 10) === value ? n : NaN;
  return normalized === (value.length === 20 ? value.replace("Z", ".000Z") : value) ? n : NaN;
}

function nowTime(now) {
  return now instanceof Date ? now.getTime() : time(now, "stamp");
}

export function summarisePodcastPerformance(payload, { now, showId } = {}) {
  if (payload == null) return absent();
  const observedNow = nowTime(now);
  if (!Number.isFinite(observedNow) || !valid(ID, showId)) return invalid("invalid_options");
  if (!isObject(payload) || payload.version !== VERSION || !Array.isArray(payload.rows) || payload.rows.length > 200) return invalid("invalid_envelope");
  const buckets = new Map();
  const keys = new Set();
  for (const row of payload.rows) {
    if (!isObject(row) || row.showId !== showId || !PROVIDERS.has(row.provider) || !METRICS.has(row.metric)
      || row.scope !== "show" || !valid(ID, row.definition) || !valid(ID, row.reference) || !isObject(row.period)) return invalid("invalid_identity_or_metric");
    const start = time(row.period.start, "day");
    const end = time(row.period.end, "day");
    const observed = time(row.observedAt, "stamp");
    if (![start, end, observed].every(Number.isFinite) || start > end || end + DAY > observed
      || observed > observedNow || end - start >= 366 * DAY) return invalid("invalid_period_or_observation");
    if (!Number.isFinite(row.value) || row.value < 0 || (row.metric === "completion_rate" ? row.value > 1 : !Number.isSafeInteger(row.value))) {
      return invalid("invalid_value");
    }
    const seriesKey = JSON.stringify([row.provider, row.metric, row.definition]);
    const key = JSON.stringify([seriesKey, start, end]);
    if (keys.has(key)) return invalid("duplicate_period");
    keys.add(key);
    const items = buckets.get(seriesKey) ?? [];
    items.push({ start, end, observed, provider: row.provider, metric: row.metric, definition: row.definition,
      scope: "show", showId, value: row.value, unit: row.metric === "completion_rate" ? "fraction" : "count",
      period: { start: row.period.start, end: row.period.end }, observedAt: new Date(observed).toISOString(), reference: row.reference });
    buckets.set(seriesKey, items);
  }
  const series = [...buckets.entries()].sort(([a], [b]) => compareText(a, b)).map(([, rows]) => {
    rows.sort((a, b) => b.end - a.end || b.start - a.start);
    const [{ start, end, observed, ...current }, earlier] = rows;
    const stale = observedNow - (end + DAY) > 45 * DAY || observedNow - observed > 45 * DAY;
    const comparable = !stale && earlier && earlier.end + DAY === start && earlier.end - earlier.start === end - start;
    const comparison = comparable ? { previousPeriod: earlier.period, previousValue: earlier.value,
      previousObservedAt: earlier.observedAt, previousReference: earlier.reference,
      delta: current.value - earlier.value, unit: current.unit } : null;
    return { ...current, status: stale ? "stale" : "available", comparison };
  });
  return { version: VERSION, status: series.some((s) => s.status === "available") ? "available" : series.length ? "stale" : "unavailable",
    provenance: "operator_imported_first_party_aggregates", series };
}

export function summarisePodcastCharts(payload, { now, showIds } = {}) {
  if (payload == null) return absent();
  const observedNow = nowTime(now);
  if (!Number.isFinite(observedNow) || !Array.isArray(showIds) || showIds.length === 0 || showIds.length > 20
    || showIds.some((id) => !valid(APPLE_ID, id)) || new Set(showIds).size !== showIds.length) return invalid("invalid_options");
  if (!isObject(payload) || payload.version !== VERSION || !Array.isArray(payload.snapshots) || payload.snapshots.length > 40) {
    return invalid("invalid_envelope");
  }
  const byScope = new Map();
  const keys = new Set();
  for (const row of payload.snapshots) {
    if (!isObject(row) || row.provider !== "apple_podcasts" || !valid(/^[A-Z]{2}$/, row.market)
      || !valid(/^(?:all|[1-9]\d{0,5})$/, row.category) || row.surface !== "top_shows"
      || !["complete", "partial", "unavailable"].includes(row.status)) return invalid("invalid_scope");
    const observed = time(row.observedAt, "stamp");
    if (!Number.isFinite(observed) || observed > observedNow) return invalid("invalid_observation");
    if (!Array.isArray(row.positions) || !Number.isSafeInteger(row.depth) || row.depth < 0 || row.depth > 200
      || row.positions.length > row.depth || (row.status === "complete" && (row.depth < 1 || row.positions.length !== row.depth))
      || (row.status === "unavailable" && (row.depth !== 0 || row.positions.length !== 0))) return invalid("invalid_coverage");
    const positions = new Map();
    const ranks = new Set();
    for (const item of row.positions) {
      if (!isObject(item) || !valid(APPLE_ID, item.showId) || !Number.isSafeInteger(item.rank) || item.rank < 1 || item.rank > row.depth
        || positions.has(item.showId) || ranks.has(item.rank)) return invalid("invalid_positions");
      positions.set(item.showId, item.rank);
      ranks.add(item.rank);
    }
    const scope = { provider: row.provider, market: row.market, category: row.category, surface: row.surface };
    const sourceUrl = "https://podcasts.apple.com/" + row.market.toLowerCase() + "/charts"
      + (row.category === "all" ? "" : "/" + row.category);
    if (row.sourceUrl !== sourceUrl) return invalid("invalid_source_url");
    const scopeKey = JSON.stringify(scope);
    const key = JSON.stringify([scopeKey, observed]);
    if (keys.has(key)) return invalid("duplicate_observation");
    keys.add(key);
    const items = byScope.get(scopeKey) ?? [];
    items.push({ observed, positions, scope, sourceUrl, status: row.status, depth: row.depth });
    byScope.set(scopeKey, items);
  }
  const charts = [...byScope.entries()].sort(([a], [b]) => compareText(a, b)).map(([, items]) => {
    items.sort((a, b) => b.observed - a.observed);
    const [latest, previous] = items;
    const stale = observedNow - latest.observed > 7 * DAY;
    const scope = latest.scope;
    return { scope, sourceUrl: latest.sourceUrl, status: stale ? "stale" : latest.status, coverage: latest.status,
      observedAt: new Date(latest.observed).toISOString(), depth: latest.depth,
      shows: showIds.map((showId) => {
        const rank = !stale && latest.status !== "unavailable" ? latest.positions.get(showId) ?? null : null;
        const previousRank = !stale && latest.status === "complete" && previous?.status === "complete"
          && previous.depth === latest.depth && latest.observed - previous.observed <= 7 * DAY && rank !== null
          ? previous.positions.get(showId) ?? null : null;
        return { showId, rank,
          status: stale ? "stale" : rank !== null ? "ranked" : latest.status === "complete" ? "not_listed_in_observed_chart" : "unknown",
          comparison: previousRank === null ? null : { previousRank, previousObservedAt: new Date(previous.observed).toISOString(), positionsUp: previousRank - rank } };
      }) };
  });
  const status = charts.some((c) => c.status === "complete") ? "available" : charts.some((c) => c.status === "partial")
    ? "partial" : charts.some((c) => c.status === "stale") ? "stale" : "unavailable";
  return { version: VERSION, status, provenance: "operator_imported_apple_chart_observation", charts };
}
