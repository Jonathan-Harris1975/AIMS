// Bounded public-source fallback for AI Edge, never a substitute for dated evidence.
import { tavilySearch } from "../../kdp/researchDiscovery.js";
import { claimDurableLease, completeDurableLease } from "../../shared/utils/durableLease.js";
import { hasDurableStateEnv } from "../../shared/utils/durableStateEnv.js";
import { fetchTextWithTimeout } from "../../shared/http-client.js";
import { extractArticleEvidence } from "./articleEvidence.js";
import { londonDate } from "./weekendSchedule.js";
import { selectCandidateWindow, withinWindow } from "./rss.js";
import { rankAndSelectStories } from "./rank.js";
import { canonicalStoryUrl } from "./editorialHistory.js";

const DOMAINS = ["openai.com", "anthropic.com", "deepmind.google", "huggingface.co",
  "technologyreview.com", "aihub.org", "oreilly.com", "analyticsvidhya.com"];
const MAX_DAY_MS = 90 * 86400000;
const QUERY = "latest artificial intelligence developments AI research models safety governance practical impact news in the past three days";
const WINDOW_HOURS = 72;

function publisherUrl(raw) {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    if (url.protocol !== "https:" || url.username || url.password || url.port || !DOMAINS.includes(host)
        || url.pathname === "/") return null;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
    }
    return url;
  } catch { return null; }
}

function attributes(tag) {
  const attrs = {};
  for (const match of tag.matchAll(/\b([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3];
  }
  return attrs;
}

function publishedTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

// Scan markup structurally; never attempt to sanitize HTML with tag filters.
function publicationTags(html) {
  const text = String(html || "").slice(0, 500000);
  const lower = text.toLowerCase();
  const meta = [], scripts = [], times = [], links = [];
  let index = 0, inHead = false;
  while (index < text.length) {
    const open = text.indexOf("<", index);
    if (open < 0) break;
    if (text.startsWith("<!--", open)) {
      const end = text.indexOf("-->", open + 4);
      index = end < 0 ? text.length : end + 3;
      continue;
    }
    let close = open + 1, quote = "";
    for (; close < text.length; close += 1) {
      const ch = text[close];
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (close >= text.length) break;
    const raw = text.slice(open + 1, close).trim();
    const name = raw.match(/^\/?\s*([a-z][a-z0-9-]*)\b/i)?.[1]?.toLowerCase();
    const closing = raw.startsWith("/");
    index = close + 1;
    if (name === "head") { inHead = !closing; continue; }
    if (!name || closing) continue;
    const attr = attributes(raw);
    if (["script", "style", "textarea", "title", "noscript", "template"].includes(name)) {
      // HTML raw-text blocks end at the corresponding closing tag. Treat
      // contents as opaque; JSON-LD alone is data parsed below, never executed.
      const closeStart = lower.indexOf("</" + name, index);
      const closeEnd = closeStart >= 0 ? text.indexOf(">", closeStart) : -1;
      if (closeEnd < 0) break;
      if (inHead && name === "script" && attr.type?.toLowerCase() === "application/ld+json") {
        scripts.push(text.slice(index, closeStart));
      }
      index = closeEnd + 1;
      continue;
    }
    if (inHead && name === "meta") meta.push(attr);
    if (inHead && name === "link") links.push(attr);
    if (name === "time" && attr.itemprop === "datePublished") times.push(attr);
  }
  return { meta, scripts, times, links };
}

// Trust only original article publication metadata and readable original prose.
// A search snippet, modified timestamp, crawl date or date guessed from URL is insufficient.
export function verifyNewsletterWebArticle(row, html, now) {
  const url = publisherUrl(row?.url);
  if (!url) return null;
  const { meta, scripts, times, links } = publicationTags(html);
  const articleTitle = meta.find(a => a.property === "og:title")?.content?.trim();
  const values = meta.filter(a => [ "article:published_time", "datePublished" ].includes(a.property || a.name || a.itemprop)).map(a => publishedTimestamp(a.content));
  // Article-specific JSON-LD is accepted only for the exact publisher page or
  // exact publisher headline. Ignore unrelated widgets, WebSite and WebPage records.
  for (const script of scripts) {
    try {
      const json = JSON.parse(script);
      const nodes = (Array.isArray(json) ? json : [json]).flatMap(x => Array.isArray(x?.["@graph"]) ? x["@graph"] : [x]);
      for (const node of nodes) {
        const types = Array.isArray(node?.["@type"]) ? node["@type"] : [node?.["@type"]];
        if (!types.some(t => ["Article", "NewsArticle", "BlogPosting", "TechArticle", "Report"].includes(t))) continue;
        const nodeUrl = node.url || (typeof node.mainEntityOfPage === "string" ? node.mainEntityOfPage : node.mainEntityOfPage?.["@id"]);
        if (nodeUrl && canonicalStoryUrl(nodeUrl) !== canonicalStoryUrl(url.href)) continue;
        if (!nodeUrl && (!articleTitle || node.headline !== articleTitle)) continue;
        if (node.datePublished !== undefined) values.push(publishedTimestamp(node.datePublished));
      }
    } catch { /* malformed JSON-LD is never publication evidence */ }
  }
  // A source-marked publication <time> is explicit; generic timestamps,
  // updated fields and byline text are not reliable publication metadata.
  for (const a of times) if (a.datetime) values.push(publishedTimestamp(a.datetime));
  const dates = [...new Set(values)];
  if (dates.length !== 1 || !dates[0] || !articleTitle || articleTitle.length > 300) return null;
  const canonical = links.find(a => a.rel?.toLowerCase() === "canonical");
  if (canonical?.href) {
    const verified = publisherUrl(canonical.href);
    if (!verified || canonicalStoryUrl(verified.href) !== canonicalStoryUrl(url.href)) return null;
  }
  const evidence = extractArticleEvidence(html);
  if (!evidence || evidence.length < 300) return null;
  const story = { title: articleTitle, link: url.href, sourceFeed: "web:" + url.hostname.toLowerCase().replace(/^www\./, ""),
    summary: evidence.slice(0, 950), publishedAt: dates[0], evidence, evidenceVerified: true, provenance: "tavily-publisher-verified" };
  if (!withinWindow(story, { now, windowHours: WINDOW_HOURS })) return null;
  return story;
}

export async function collectNewsletterWebFallback({ now, env = process.env, search = tavilySearch,
  claim = claimDurableLease, complete = completeDurableLease, fetchText = fetchTextWithTimeout } = {}) {
  const apiKey = env.TAVILY_SEARCH_API;
  const kdpLimit = Number(env.KDP_RESEARCH_MONTHLY_SEARCH_LIMIT || 900);
  // Preserve KDP's search allowance and use at most one basic credit per London
  // day (31/month). Actual account-wide free-plan exhaustion remains provider-enforced.
  if (!apiKey || !Number.isSafeInteger(kdpLimit) || kdpLimit < 1 || kdpLimit > 969 ||
      !hasDurableStateEnv(env) || ["local","file","filesystem"].includes(String(env.STATE_BACKEND || "").toLowerCase())) {
    return { status: "not-admitted", sourceItems: [] };
  }
  let reservation;
  try {
    reservation = await claim({ namespace: "newsletter-web-fallback", key: londonDate(now),
      pendingTtlMs: MAX_DAY_MS, completedTtlMs: MAX_DAY_MS });
    if (!reservation.claimed) {
      const retained = reservation.backend === "r2" && reservation.state === "completed" ? reservation.existing?.result : null;
      const sourceItems = (Array.isArray(retained?.sourceItems) ? retained.sourceItems : []).filter(
        s => s?.evidenceVerified === true && s.provenance === "tavily-publisher-verified" && publisherUrl(s.link) &&
          typeof s.evidence === "string" && s.evidence.length >= 300 && withinWindow(s, { now, windowHours: WINDOW_HOURS }));
      return { status: "cached-or-reserved", sourceItems };
    }
    if (reservation.lease?.backend !== "r2") return { status: "not-admitted", sourceItems: [] };
  } catch { return { status: "reservation-unavailable", sourceItems: [] }; }
  let result;
  try {
    const rows = await search({ apiKey, query: QUERY, country: "GB", freshness: true, includeDomains: DOMAINS });
    const sourceItems = [];
    const seen = new Set();
    let fetched = 0;
    for (const row of (Array.isArray(rows) ? rows : []).slice(0, 10)) {
      const url = publisherUrl(row?.url);
      if (!url || seen.has(canonicalStoryUrl(url.href)) || fetched >= 5) continue;
      seen.add(canonicalStoryUrl(url.href));
      fetched += 1;
      try {
        const { response, text } = await fetchText(url.href, { timeout: 5500, redirect: "error", headers: { accept: "text/html" } });
        if (!response.ok || !/html/i.test(response.headers?.get?.("content-type") || "")) continue;
        const story = verifyNewsletterWebArticle(row, text, now);
        if (story && !sourceItems.some(s => canonicalStoryUrl(s.link) === canonicalStoryUrl(story.link))) sourceItems.push(story);
      } catch { /* unavailable publisher: do not use its snippet */ }
    }
    result = { status: sourceItems.length ? "verified" : "insufficient", sourceItems };
  } catch { result = { status: "search-unavailable", sourceItems: [] }; }
  try {
    const saved = await complete(reservation.lease, result);
    if (!saved.updated) return { status: "receipt-unverified", sourceItems: [] };
  } catch { return { status: "receipt-unverified", sourceItems: [] }; }
  return result;
}

export async function selectNewsletterStories({ items, feedResults, edition, sourceItems, profileId, now,
  rankingOptions, webFallback = collectNewsletterWebFallback }) {
  let selection = rankAndSelectStories(items, rankingOptions);
  const enough = s => Boolean(s.lead && s.stories.length >= (edition === "daily" ? 3 : 2));
  if (edition !== "daily" || sourceItems || enough(selection)) return { selection, fallback: null };
  const expandedItems = selectCandidateWindow(feedResults, { now, windowHours: WINDOW_HOURS });
  selection = rankAndSelectStories(expandedItems, rankingOptions);
  if (enough(selection) || profileId !== "ai-edge") return { selection, fallback: null };
  const fallback = await webFallback({ now });
  const verified = (fallback.sourceItems || []).filter(s => s?.evidenceVerified === true &&
    s.provenance === "tavily-publisher-verified" && publisherUrl(s.link) &&
    typeof s.evidence === "string" && s.evidence.length >= 300 && withinWindow(s, { now, windowHours: WINDOW_HOURS }));
  // RSS remains preferred on duplicate URL/title. Keep the existing diversity,
  // recency and previously-covered filters, and do not let search results bypass QA.
  const combined = [...expandedItems];
  const seen = new Set(combined.map(s => canonicalStoryUrl(s.link)));
  for (const story of verified) {
    const key = canonicalStoryUrl(story.link);
    if (!seen.has(key)) { combined.push(story); seen.add(key); }
  }
  selection = rankAndSelectStories(combined, rankingOptions);
  // Require independent publishers when search was needed to reach the floor.
  if (enough(selection) && new Set([selection.lead, ...selection.stories].map(
    s => { try { return new URL(s.link).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } }
  )).size < 2) selection = rankAndSelectStories(expandedItems, rankingOptions);
  return { selection, fallback: { status: fallback.status, verifiedCount: verified.length } };
}
