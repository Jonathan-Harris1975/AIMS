// services/podcast-growth/monthlyEvidence.js
// Evidence-only monthly appendix. No external search, model or KDP writes.
import { readLatestPodcastGrowthSnapshot, TURINGS_TORCH_APPLE_ID } from "./organicDiscovery.js";
import { OWN_FEED } from "./intelligence.js";
import { getBookSalesEvidence } from "./bookSalesEvidence.js";

const esc = (v) => String(v == null ? "" : v)
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const clean = (v, max = 180) => String(v == null ? "" : v).trim().slice(0, max);

const SOURCE_STATUSES = new Set([
  "complete", "partial", "unavailable", "not-configured", "no-evidence", "observed", "not-observed",
  "available", "invalid", "stale", "ranked", "not_listed_in_observed_chart", "unknown", "verified", "reference-only",
  "not_configured", "invalid_import", "not_observed", "reference_only", "unverified",
]);
const sourceStatus = value => SOURCE_STATUSES.has(value) ? value : "unavailable";
const DAY_MS = 86400000;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const iso = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(value)
  && Number.isFinite(Date.parse(value)) ? value : null;

const rows = value => Array.isArray(value) ? value : [];
const arrayCount = value => Array.isArray(value) ? value.length : count(value);
const appleId = value => typeof value === "string" && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : count(value);

function normaliseFirstPartyPerformance(performance, nowTime) {
  const series = rows(performance?.series).filter(row => appleId(row?.showId) === TURINGS_TORCH_APPLE_ID && row.scope === "show"
    && Number.isFinite(row.value) && row.value >= 0 && iso(row.observedAt)).slice(0, 12).map(row => {
    const observed = Date.parse(row.observedAt);
    const period = { start: iso(row.period?.start), end: iso(row.period?.end) };
    const end = Date.parse(period.end);
    const fresh = Number.isFinite(end) && observed <= nowTime && end + DAY_MS <= observed &&
      nowTime - (end + DAY_MS) <= 45 * DAY_MS && nowTime - observed <= 45 * DAY_MS;
    const state = fresh ? sourceStatus(row.status) : "stale";
    return {
      provider: clean(row.provider, 40), metric: clean(row.metric, 65), definition: clean(row.definition, 120),
      value: row.value, unit: clean(row.unit, 24), observedAt: iso(row.observedAt), status: state, period,
      delta: state === "available" && Number.isFinite(row.comparison?.delta) ? row.comparison.delta : null,
    };
  });
  return { status: series.some(row => row.status === "available") ? "available" :
    series.some(row => row.status === "stale") ? "stale" : sourceStatus(performance?.status), series };
}

function normaliseChartEvidence(charts, nowTime) {
  const observations = rows(charts?.charts).filter(Boolean).slice(0, 4).map(row => {
    const scope = {
      provider: clean(row.scope?.provider, 40), market: clean(row.scope?.market, 10),
      category: clean(row.scope?.category, 40), surface: clean(row.scope?.surface, 75),
    };
    const observedAt = iso(row.observedAt);
    const observed = Date.parse(observedAt);
    const fresh = Boolean(observedAt) && observed <= nowTime && nowTime - observed <= 7 * DAY_MS;
    const validScope = scope.provider === "apple_podcasts" && scope.surface === "top_shows" &&
      /^[A-Z]{2}$/.test(scope.market) && /^(?:all|[1-9]\d{0,5})$/.test(scope.category);
    const source = validScope ? "https://podcasts.apple.com/" + scope.market.toLowerCase() + "/charts"
      + (scope.category === "all" ? "" : "/" + scope.category) : null;
    const verifiedScope = source !== null && row.sourceUrl === source;
    const state = !verifiedScope ? "unavailable" : fresh ? sourceStatus(row.status) : "stale";
    return {
      scope, status: state, observedAt, depth: count(row.depth), sourceUrl: verifiedScope ? source : null,
      shows: rows(row.shows).filter(entry => appleId(entry?.showId) > 0).slice(0, 6).map(entry => ({
        showId: appleId(entry.showId),
        rank: ["complete", "partial"].includes(state) && entry.status === "ranked" && Number.isSafeInteger(entry.rank)
          && entry.rank > 0 && entry.rank <= row.depth ? entry.rank : null,
        status: !verifiedScope ? "unknown" : fresh ? sourceStatus(entry.status) : "stale",
        positionsUp: state === "complete" && entry.status === "ranked" && Number.isSafeInteger(entry.comparison?.positionsUp)
          ? entry.comparison.positionsUp : null,
      })),
    };
  });
  const status = observations.some(row => row.status === "complete") ? "available" :
    observations.some(row => row.status === "partial") ? "partial" :
      observations.some(row => row.status === "stale") ? "stale" : observations.length ? "unavailable" : sourceStatus(charts?.status);
  return { status, charts: observations };
}

function normaliseFeedQuality(feedQuality) {
  const v = feedQuality || {};
  return {
    status: sourceStatus(v.status),
    advisoryOnly: true,
    sampledEpisodes: count(v.sampledEpisodes),
    sampleCapped: v.sampleCapped === true,
    wholeOwnFeed: v.source === OWN_FEED && v.sampleCapped === false,
    duplicateTitleGroups: arrayCount(v.duplicateTitleGroups),
    duplicateLinkGroups: arrayCount(v.duplicateLinkGroups),
    genericTitleCount: count(v.genericTitleCount),
    repeatedDescriptionLeadGroups: arrayCount(v.repeatedDescriptionLeadGroups),
    shortUnlabelledEpisodeCount: count(v.shortUnlabelledEpisodeCount),
    numberGaps: rows(v.numberGaps).filter(gap => Number.isSafeInteger(gap?.from) && gap.from > 0
      && Number.isSafeInteger(gap.to) && gap.to >= gap.from).slice(0, 12).map(gap => ({
      season: count(gap.season), from: gap.from, to: gap.to,
    })),
  };
}

function normalisePodcastIntelligence(snapshot, validSnapshot, nowTime) {
  const raw = snapshot?.intelligence;
  const observedAt = iso(raw?.observedAt);
  const observedAge = nowTime - Date.parse(observedAt);
  const valid = validSnapshot && raw?.schemaVersion === "podcast-intelligence/v1" && observedAt
    && Number.isFinite(observedAge) && observedAge >= 0 && observedAge <= 32 * 86400000;
  const v = valid ? raw : {};
  return {
    status: sourceStatus(v.status),
    observedAt: valid ? observedAt : null,
    catalogue: {
      status: sourceStatus(v.catalogue?.status),
      provider: v.catalogue?.provider === "podcast-index" ? "Podcast Index" : null,
      rows: (Array.isArray(v.catalogue?.rows) ? v.catalogue.rows : []).slice(0, 6).filter(Boolean).map(row => ({
        id: count(row.id) || null,
        role: row.role === "own" ? "own" : row.role === "competitor" ? "competitor" : null,
        title: clean(row.title, 120),
        status: sourceStatus(row.status),
        episodeCount: count(row.episodeCount),
        latestEpisodeAt: iso(row.latestEpisodeAt),
        medianDurationSeconds: Number.isFinite(row.medianDurationSeconds) && row.medianDurationSeconds > 0 ? row.medianDurationSeconds : null,
        windowStart: iso(row.windowStart),
        windowEnd: iso(row.windowEnd),
        sampleCapped: row.sampleCapped === true,
      })),
    },
    performance: normaliseFirstPartyPerformance(v.performance, nowTime),
    charts: normaliseChartEvidence(v.charts, nowTime),
    feedQuality: normaliseFeedQuality(v.feedQuality),
    limitations: !valid ? ["No recent podcast intelligence snapshot was available."]
      : (Array.isArray(v.limitations) ? v.limitations : []).filter(value => typeof value === "string").slice(0, 12).map(value => clean(value)),
  };
}

export function normaliseMonthlyGrowthEvidence({ snapshot = null, sales = null, now = new Date() } = {}) {
  const nowTime = new Date(now).getTime();
  const age = snapshot?.date ? Math.floor((nowTime - Date.parse(snapshot.date + "T00:00:00Z")) / 86400000) : null;
  const validSnapshot = snapshot?.schemaVersion === "podcast-growth-discovery/v1"
    && Number.isFinite(age) && age >= 0 && age <= 31;
  const providerRows = validSnapshot && Array.isArray(snapshot.evidence) ? snapshot.evidence : [];
  const discoveryStatus = ["complete", "partial", "unavailable"].includes(snapshot?.discoveryStatus) ? snapshot.discoveryStatus : snapshot?.status;
  const limitation = validSnapshot ? [] : ["No recent (within 31 days) verified public-API discovery snapshot is available."];
  return {
    schemaVersion: "podcast-growth-monthly-evidence/v1",
    generatedAt: Number.isFinite(nowTime) ? new Date(nowTime).toISOString() : new Date().toISOString(),
    discovery: {
      status: !validSnapshot ? "unavailable" : sourceStatus(discoveryStatus),
      snapshotDate: validSnapshot ? snapshot.date : null,
      apiSurface: "public-search-API-samples-not-podcast-app-rankings",
      observations: providerRows.slice(0, 12).map(row => ({
        term: clean(row.term, 75),
        provider: clean(row.provider, 70),
        country: clean(row.country, 5) || null,
        ownPositionInSample: Number.isSafeInteger(row.ownPositionInSample) && row.ownPositionInSample > 0
          ? row.ownPositionInSample : null,
        sampledResults: Number.isSafeInteger(row.sampledResults) && row.sampledResults >= 0
          ? row.sampledResults : null,
        competitors: Array.isArray(row.competitors)
          ? row.competitors.slice(0, 3).map(item => clean(item.title, 100)).filter(Boolean) : [],
      })),
      limitations: [...limitation, ...(validSnapshot ? (snapshot.limitations || []).filter(x => typeof x === "string").slice(0, 8) : [])],
    },
    intelligence: normalisePodcastIntelligence(snapshot, validSnapshot, nowTime),
    bookSales: {
      status: sales?.status || "unavailable",
      workbookCount: Number.isSafeInteger(sales?.workbookCount) && sales.workbookCount >= 0
        ? sales.workbookCount : null,
      workbookCountKnown: sales?.workbookCountKnown === true,
      sourcePeriod: sales?.latest?.metadata?.startDate && sales?.latest?.metadata?.endDate
        ? { startDate: sales.latest.metadata.startDate, endDate: sales.latest.metadata.endDate } : null,
      royaltiesGBP: null,
      soldUnits: null,
      attributableBookSales: null,
      limitation: "No sales or royalty claim is made without verified KDP workbook parsing and reconciliation.",
    },
    operatingPolicy: {
      paidAdvertisingBudgetGBP: 0,
      podseoFreePlanRequired: true,
      productionPublishingModified: false,
      additionalCouncilCalls: 0,
    },
  };
}

function renderIntelligenceDetails({ catalogue, performance, charts, feedQuality }) {
  const showTitles = new Map(catalogue.rows.filter(row => row.id && row.title).map(row => [row.id, row.title]));
  const performanceRows = performance.series.map(row => {
    const value = esc([row.provider, row.metric, row.value, row.unit].filter(item => item !== "").join(" "));
    const period = row.period.start && row.period.end ? "; period " + esc(row.period.start + " to " + row.period.end) : "";
    const delta = row.delta !== null ? "; change " + esc(row.delta) : "";
    return "<li>" + value + " (" + esc(row.status) + "; observed " + esc(row.observedAt) + period + delta + ")</li>";
  }).join("");
  const chartRows = charts.charts.map(row => {
    const scope = Object.values(row.scope).filter(Boolean).join(" / ");
    const results = row.shows.map(show => esc(showTitles.get(show.showId) || String(show.showId)) + ": "
      + esc(show.rank === null ? show.status : String(show.rank))
      + (show.rank !== null && show.positionsUp !== null ? " (positions up: " + esc(show.positionsUp) + ")" : "")).join("; ");
    const label = esc(scope || "Unknown chart scope");
    const linkedLabel = row.sourceUrl ? '<a href="' + esc(row.sourceUrl) + '">' + label + '</a>' : label;
    return "<li>" + linkedLabel + "; " + esc(row.observedAt || "date unverified")
      + "; " + esc(row.status) + (row.depth !== null ? "; depth " + esc(row.depth) : "")
      + (results ? "; " + results : "") + ".</li>";
  }).join("");
  const advisory = [
    ["Sampled episodes", feedQuality.sampledEpisodes],
    ["Repeated title groups", feedQuality.duplicateTitleGroups],
    ["Shared link groups", feedQuality.duplicateLinkGroups],
    ["Generic titles", feedQuality.genericTitleCount],
    ["Repeated description lead groups", feedQuality.repeatedDescriptionLeadGroups],
    ["Short unlabelled items (possible clips)", feedQuality.shortUnlabelledEpisodeCount],
  ].filter(([, value]) => value !== null).map(([label, value]) => label + ": " + value);
  if (feedQuality.numberGaps.length) advisory.push("Observed numbering gaps: " + feedQuality.numberGaps
    .map(gap => (gap.season !== null ? "season " + gap.season + " " : "") + gap.from + "–" + gap.to).join(", "));
  return {
    performance: performanceRows ? "<ul>" + performanceRows + "</ul>" : "",
    charts: chartRows ? "<ul>" + chartRows + "</ul>" : "",
    feedQuality: advisory.length ? "<p>" + esc(advisory.join("; ")) + (feedQuality.sampleCapped ? " (sample capped)" : "") + ".</p>" : "",
  };
}

function renderPodcastIntelligence(intelligence) {
  if (!intelligence) return "";
  const { catalogue, performance, charts, feedQuality } = intelligence;
  const details = renderIntelligenceDetails(intelligence);
  const rows = catalogue.rows.map(row =>
    "<tr><td>" + esc(row.title) + "</td><td>" + esc(row.role || "unknown") + "</td><td>" + esc(row.status)
    + "</td><td>" + esc(row.episodeCount ?? "unverified") + (row.sampleCapped ? " (sample capped)" : "")
    + "</td><td>" + esc(row.latestEpisodeAt || "unverified") + "</td><td>" + esc(row.medianDurationSeconds ?? "unverified") + "</td></tr>").join("");
  const table = rows ? "<table><thead><tr><th>Show</th><th>Role</th><th>Evidence</th><th>Sampled episodes</th>"
    + "<th>Latest dated episode</th><th>Median duration (seconds)</th></tr></thead><tbody>"
    + rows + "</tbody></table>" : "<p>No verified catalogue monitoring rows available.</p>";
  return "<h3>Podcast intelligence</h3><p>Snapshot: " + esc(intelligence.observedAt || "unavailable")
    + "; source coverage: " + esc(intelligence.status) + ".</p>"
    + "<p>Podcast Index catalogue and episode metadata: " + esc(catalogue.status) + ".</p>" + table
    + "<p>First-party historical performance: " + esc(performance.status) + ". No competitor listening or download figures inferred.</p>" + details.performance
    + "<p>Dated chart evidence: " + esc(charts.status) + ". Search-result positions are not chart ranks.</p>" + details.charts
    + "<p>Own RSS metadata quality: " + esc(feedQuality.status) + ". Advisory only; no audio quality or completion inferred.</p>" + details.feedQuality
    + (intelligence.limitations.length ? "<p>" + esc(intelligence.limitations.join(" | ")) + "</p>" : "");
}

export function renderMonthlyGrowthAppendix(report) {
  const rows = report.discovery.observations.map(row => {
    const position = row.ownPositionInSample === null ? "Not observed" : String(row.ownPositionInSample);
    const competitors = row.competitors.length ? row.competitors.join(", ") : "None captured";
    return "<tr><td>" + esc(row.term) + "</td><td>" + esc(row.provider)
      + "</td><td>" + esc(row.country || "Not country-specific") + "</td><td>"
      + esc(position) + "</td><td>" + esc(competitors) + "</td></tr>";
  }).join("");
  const table = rows ? "<table><thead><tr><th>Search term</th><th>Public API</th><th>Country</th><th>Position in sampled results</th><th>Sample competitors</th></tr></thead><tbody>"
    + rows + "</tbody></table>" : "<p>No verified, recent discovery samples are available.</p>";
  return "<section class=\"podcast-growth-appendix\" aria-labelledby=\"podcast-growth-heading\">"
    + "<h2 id=\"podcast-growth-heading\">Podcast organic growth: measured evidence</h2>"
    + "<p>Public API search results are not Apple Podcasts, Spotify or Amazon Music chart rankings or listener counts.</p>"
    + table + renderPodcastIntelligence(report.intelligence)
    + "<h3>Book-sales evidence</h3><p>KDP report status: " + esc(report.bookSales.status)
    + "; workbooks located: " + esc(report.bookSales.workbookCount === null ? "unknown" : String(report.bookSales.workbookCount))
    + ". Actual sales, royalties and podcast-attributable purchases remain unverified until KDP report data has been reconciled.</p>"
    + "<h3>Measurement limitations</h3><p>" + esc(report.discovery.limitations.join(" | ") || "No source outages recorded.")
    + "</p><p>Additional paid advertising budget: £0. No additional council calls. PodSEO Free preserved.</p></section>";
}

export async function collectMonthlyGrowthEvidence({
  readSnapshot = readLatestPodcastGrowthSnapshot,
  readBookSales = getBookSalesEvidence,
  now = new Date(),
} = {}) {
  // Optional source failure must not quarantine the governing content-master audit.
  const [snapshot, sales] = await Promise.all([
    Promise.resolve().then(readSnapshot).catch(() => null),
    Promise.resolve().then(readBookSales).catch(() => null),
  ]);
  return normaliseMonthlyGrowthEvidence({ snapshot, sales, now });
}
