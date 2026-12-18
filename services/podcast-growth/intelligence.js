import { XMLParser, XMLValidator } from "fast-xml-parser";
import { hasPodcastIndexCredentials, rawRequest } from "../shared/utils/podcastIndexClient.js";
import { getObjectAsText } from "../shared/utils/r2-client.js";
import { summarisePodcastPerformance, summarisePodcastCharts } from "./intelligenceHistory.js";

const DAY_MS = 86400000;
const CAP = 30;
const FEED_LIMIT = 2000000;
const IMPORT_LIMIT = 220000;
export const OWN_FEED = "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml";
export const IMPORT_KEYS = Object.freeze({
  performance: "audits/podcast-growth/intelligence/inputs/first-party-performance.json",
  charts: "audits/podcast-growth/intelligence/inputs/chart-observations.json",
});
const anchor = (id, title, role, collect = true) => Object.freeze({ id, title, role, collect,
  reference: "https://podcasts.apple.com/gb/podcast/id" + id });
export const SHOWS = Object.freeze([
  anchor(1862839712, "Turing's Torch", "own"),
  anchor(1502782720, "Last Week in AI", "competitor"),
  anchor(1855859615, "AI in the UK", "competitor"),
  anchor(1680633614, "The AI Daily Brief", "competitor"),
  anchor(1528594034, "Hard Fork", "competitor", false),
  anchor(1730926279, "The Artificial Human", "competitor", false),
]);

const numericId = (n) => typeof n === "number" || (typeof n === "string" && /^[0-9]{1,16}$/.test(n)) ? Number(n) : NaN;
const safePos = n => Number.isSafeInteger(n) && n > 0;
const stringValue = v => typeof v === "string" ? v : "";
const asList = x => Array.isArray(x) ? x : x && typeof x === "object" ? [x] : [];
const flatText = x => stringValue(x).replace(/<[^<>]*>/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
const duplicateGroups = values => {
  const counts = new Map();
  for (const value of values.filter(Boolean)) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts.values()].filter(n => n > 1).length;
};

function bounds(now) {
  const end = new Date(now).getTime();
  if (!Number.isFinite(end)) throw new TypeError("Invalid podcast intelligence observation date");
  return { start: end - 90 * DAY_MS, end };
}

function rowBase(show, { start, end }) {
  return { id: show.id, title: show.title, role: show.role, reference: show.reference,
    windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString(),
    episodeCount: null, latestEpisodeAt: null, medianDurationSeconds: null, sampleCapped: null };
}

export function summariseCatalogue(payload, show, now) {
  const range = bounds(now);
  const base = rowBase(show, range);
  if (!(payload?.status === "true" || payload?.status === true) || numericId(payload?.query) !== show.id ||
      !Array.isArray(payload?.items) || payload.items.length > CAP || payload.count !== payload.items.length) {
    return { ...base, status: "unverified" };
  }
  const feedIds = new Set();
  const items = new Map();
  for (const item of payload.items) {
    if (numericId(item?.feedItunesId) !== show.id || !safePos(item?.feedId) || !safePos(item?.id) ||
        !safePos(item?.datePublished)) return { ...base, status: "unverified" };
    feedIds.add(item.feedId);
    if (feedIds.size !== 1 || items.has(item.id)) return { ...base, status: "unverified" };
    items.set(item.id, item);
  }
  const sample = [...items.values()].filter(item => item.datePublished * 1000 >= range.start && item.datePublished * 1000 <= range.end);
  if (!sample.length) return { ...base, status: "not_observed" };
  const durations = sample.map(item => item.duration).filter(n => safePos(n) && n <= 86400).sort((a,b) => a-b);
  const m = Math.floor(durations.length / 2);
  const median = durations.length ? durations.length % 2 ? durations[m] : (durations[m - 1] + durations[m]) / 2 : null;
  return { ...base, status: "observed", episodeCount: sample.length, sampleCapped: payload.items.length === CAP,
    latestEpisodeAt: new Date(Math.max(...sample.map(item => item.datePublished)) * 1000).toISOString(),
    medianDurationSeconds: median, durationSampleCount: durations.length };
}

const parser = new XMLParser({ parseTagValue: false, processEntities: false, ignoreAttributes: true });
const durationSeconds = value => {
  const segments = stringValue(value).trim().split(":");
  if (segments.length > 3 || segments.some(p => !/^[0-9]{1,6}$/.test(p))) return null;
  if (segments.slice(1).some(p => Number(p) >= 60)) return null;
  const valueSeconds = segments.reduce((n, p) => 60 * n + Number(p), 0);
  return safePos(valueSeconds) && valueSeconds <= 86400 ? valueSeconds : null;
};

export function summariseOwnFeed(xml) {
  if (typeof xml !== "string" || Buffer.byteLength(xml) > FEED_LIMIT || /<!\s*(DOCTYPE|ENTITY)\b/i.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error("Invalid or oversized podcast feed");
  }
  const channel = parser.parse(xml)?.rss?.channel;
  if (!/^turing.s torch\b/i.test(stringValue(channel?.title))) throw new Error("Unexpected podcast feed identity");
  const all = asList(channel.item);
  const items = all.slice(0, 250);
  if (!items.length) return { status: "not_observed", source: OWN_FEED };
  const numbersBySeason = new Map();
  for (const item of items) {
    const number = numericId(item?.["itunes:episode"]);
    if (!safePos(number) || number > 10000) continue;
    const rawSeason = item?.["itunes:season"];
    const season = rawSeason == null ? "unspecified" : numericId(rawSeason);
    if (season !== "unspecified" && (!safePos(season) || season > 1000)) continue;
    if (!numbersBySeason.has(season)) numbersBySeason.set(season, new Set());
    numbersBySeason.get(season).add(number);
  }
  const numberGaps = [];
  for (const [season, nums] of numbersBySeason) {
    const sorted = [...nums].sort((a,b) => a-b);
    for (let i = 1; i < sorted.length && numberGaps.length < 20; i++) {
      if (sorted[i] > sorted[i - 1] + 1) numberGaps.push({ season, from: sorted[i - 1] + 1, to: sorted[i] - 1 });
    }
  }
  const normalLink = value => {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" && url.protocol !== "http:") return "";
      return url.origin + url.pathname.replace(/\/+$/, "");
    } catch { return ""; }
  };
  return {
    status: "observed", source: OWN_FEED, advisoryOnly: true, sampledEpisodes: items.length, sampleCapped: all.length > items.length,
    duplicateTitleGroups: duplicateGroups(items.map(item => flatText(item?.title))),
    duplicateLinkGroups: duplicateGroups(items.map(item => normalLink(item?.link))),
    genericTitleCount: items.filter(item => /^(artificial intelligence weekly|ai weekly|turing s torch( artificial intelligence weekly)?)$/.test(flatText(item?.title))).length,
    repeatedDescriptionLeadGroups: duplicateGroups(items.map(item => {
      const words = flatText(item?.description).split(" ");
      return words.length >= 12 ? words.slice(0, 12).join(" ") : "";
    })),
    shortUnlabelledEpisodeCount: items.filter(item => {
      const seconds = durationSeconds(item?.["itunes:duration"]);
      return seconds !== null && seconds < 180 && !/^(trailer|bonus)$/i.test(stringValue(item?.["itunes:episodeType"]).trim());
    }).length,
    numberGaps,
  };
}

async function readOwnFeed(fetchImpl) {
  const response = await fetchImpl(OWN_FEED, { redirect: "error", signal: AbortSignal.timeout(5500),
    headers: { Accept: "application/rss+xml, application/xml, text/xml" } });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > FEED_LIMIT) {
    await response.body?.cancel();
    throw new Error("Feed unavailable");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > FEED_LIMIT) throw new Error("Oversized feed");
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return summariseOwnFeed(Buffer.concat(chunks, size).toString("utf8"));
}

async function readImport(readText, key) {
  try {
    const raw = await readText("audits", key);
    if (typeof raw !== "string" || Buffer.byteLength(raw) > IMPORT_LIMIT) return { status: "invalid_import" };
    return { payload: JSON.parse(raw) };
  } catch (error) {
    return { status: error instanceof SyntaxError ? "invalid_import" :
      error?.name === "NoSuchKey" || error?.code === "NoSuchKey" || error?.$metadata?.httpStatusCode === 404 ? "not_configured" : "unavailable" };
  }
}

async function readEvidence(readText, key, normalise) {
  const input = await readImport(readText, key);
  if (input.status) return { status: input.status };
  try { return normalise(input.payload); } catch { return { status: "invalid_import" }; }
}

export async function collectPodcastIntelligence({ now = new Date(), fetchImpl = fetch,
  requestIndex = rawRequest, indexCredentialsAvailable = hasPodcastIndexCredentials(), readText = getObjectAsText } = {}) {
  const range = bounds(now);
  async function catalogueRow(show) {
    const base = rowBase(show, range);
    if (!show.collect) return { ...base, status: "reference_only" };
    if (!indexCredentialsAvailable) return { ...base, status: "not_configured" };
    try {
      const payload = await requestIndex("/episodes/byitunesid", { query: { id: show.id, max: CAP, since: Math.floor(range.start / 1000) },
        timeoutMs: 4500, redirect: "error", maxResponseBytes: 1500000 });
      return summariseCatalogue(payload, show, now);
    } catch { return { ...base, status: "unavailable" }; }
  }
  const catalogueWork = (async () => {
    const rows = [];
    for (let i = 0; i < SHOWS.length; i += 2) rows.push(...await Promise.all(SHOWS.slice(i, i + 2).map(catalogueRow)));
    return rows;
  })();
  const [rows, feedQuality, performance, charts] = await Promise.all([
    catalogueWork,
    readOwnFeed(fetchImpl).catch(() => ({ status: "unavailable", source: OWN_FEED })),
    readEvidence(readText, IMPORT_KEYS.performance, payload => summarisePodcastPerformance(payload, { now, showId: String(SHOWS[0].id) })),
    readEvidence(readText, IMPORT_KEYS.charts, payload => summarisePodcastCharts(payload, { now, showIds: SHOWS.map(show => String(show.id)) })),
  ]);
  const observed = rows.filter(row => row.status === "observed").length;
  const catalogue = { provider: "podcast-index", status: observed === SHOWS.filter(show => show.collect).length ? "complete" : observed ? "partial" : "unavailable", rows };
  const sourced = status => ["complete", "partial", "observed", "available"].includes(status);
  const sources = [catalogue, feedQuality, performance, charts];
  return {
    schemaVersion: "podcast-intelligence/v1", observedAt: new Date(range.end).toISOString(),
    status: sources.every(source => ["complete", "observed", "available"].includes(source.status)) ? "complete" :
      sources.some(source => sourced(source.status)) ? "partial" : "unavailable",
    catalogue, performance, charts, feedQuality,
    limitations: [
      "Podcast Index episode counts and durations are samples of catalogue coverage, not audience figures or chart ranks.",
      "Hard Fork and The Artificial Human are reference-only; their RSS is not ingested.",
      "First-party analytics and chart observations require authorised, independently sourced private inputs.",
    ],
  };
}
