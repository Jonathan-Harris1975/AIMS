import { isIP } from "node:net";
import { tavilySearch } from "../../kdp/researchDiscovery.js";

const EVERGREEN_TOPICS = [
  "how small teams evaluate AI output before using it at work",
  "how small teams choose what data to share with workplace AI tools",
  "how small teams check the real cost and value of AI tools",
  "how small teams measure when human review improves AI workflows",
];

function cleanText(value, limit) {
  return (typeof value === "string" ? value : "").replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

function safeEvidenceUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (url.protocol !== "https:" || url.username || url.password || url.port || !host.includes(".") ||
      isIP(host.replace(/^\[|\]$/g, "")) || /\.(?:localhost|local|internal|test|invalid)$/i.test(host)) return null;
  url.hostname = host;
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
  }
  return url;
}

function publisherKey(url) {
  const labels = url.hostname.split(".");
  // Conservative common second-level registries; subdomains never count as
  // independent evidence. The research panel must also reject syndication.
  const suffixLength = /^(?:co|org|gov|ac|com|net|edu|ne|or|go|mil|nom|asn|id|sch|gen|firm|ind|res|gob|gouv|asso|nic|med|school)\.[a-z]{2}$/i.test(labels.slice(-2).join(".")) ? 2 : 1;
  return labels.slice(-(suffixLength + 1)).join(".");
}

export function independentMiniSeriesPublishers(sources) {
  return new Set((Array.isArray(sources) ? sources : []).map((source) => safeEvidenceUrl(source?.link)).filter(Boolean).map(publisherKey)).size;
}

// Only built-in public topics can leave AIMS; explicit and private briefs stay local.
export function shouldSearchMiniSeriesPublicTopic({ suppliedSources, effectiveTopicSeed, topicRequired } = {}) {
  return !suppliedSources && !effectiveTopicSeed && !topicRequired;
}

export function miniSeriesResearchCandidates(rssItems, weekStartDate) {
  const firstTitle = rssItems.find((item) => safeEvidenceUrl(item.link))?.title;
  const week = Math.floor(Date.parse(weekStartDate) / (7 * 86400000));
  const rotation = Number.isFinite(week) && week >= 0 ? week % EVERGREEN_TOPICS.length : 0;
  return [
    firstTitle
      ? { kind: "topical", topic: cleanText(firstTitle, 180) }
      : { kind: "evergreen", topic: EVERGREEN_TOPICS[(rotation + 1) % EVERGREEN_TOPICS.length] },
    { kind: "evergreen", topic: EVERGREEN_TOPICS[rotation] },
  ];
}

export async function loadMiniSeriesWebEvidence(candidate, {
  apiKey = process.env.TAVILY_SEARCH_API,
  search = tavilySearch,
  rssItems = [],
} = {}) {
  if (!apiKey) return { status: "not-configured", sourceItems: [] };
  let results;
  try {
    results = await search({
      apiKey, country: "GB",
      query: `${candidate.topic} AI practical guidance primary sources evidence`,
      freshness: candidate.kind === "topical",
    });
  } catch {
    return { status: "failed", sourceItems: [] };
  }
  if (!Array.isArray(results)) return { status: "failed", sourceItems: [] };
  const isRecord = (row) => row !== null && typeof row === "object" && !Array.isArray(row);
  const seen = new Set();
  const sourceItems = [];
  for (const item of [...results.filter(isRecord).map((row) => ({
    title: row.title, summary: row.snippet, link: row.url, pubDate: row.published, provenance: "web",
  })), ...(Array.isArray(rssItems) ? rssItems : []).filter(isRecord).map((row) => ({ ...row, provenance: "rss" }))]) {
    const url = typeof item.link === "string" ? safeEvidenceUrl(item.link) : null;
    const title = cleanText(item.title, 300);
    const summary = cleanText(item.summary, 1000);
    if (!url || !title || !summary || seen.has(url.href)) continue;
    seen.add(url.href);
    const parsedDate = typeof item.pubDate === "number" ? item.pubDate : typeof item.pubDate === "string" ? Date.parse(item.pubDate) : NaN;
    sourceItems.push({
      title, summary, link: url.href, provenance: item.provenance,
      pubDate: Number.isFinite(parsedDate) && Math.abs(parsedDate) <= 8.64e15 ? parsedDate : null,
    });
    if (sourceItems.length >= 12) break;
  }
  return { status: sourceItems.some((item) => item.provenance === "web") ? "available" : "no-results", sourceItems };
}
