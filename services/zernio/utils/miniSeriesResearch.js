import { isIP } from "node:net";
import { tavilySearch } from "../../kdp/researchDiscovery.js";

// Restrict fallback queries to independent public publishers with original guidance.
const EVERGREEN_TOPICS = [
  {
    topic: "How small teams test AI answers before using them at work",
    query: "generative AI evaluation testing representative examples accuracy human review NIST UK AI Playbook",
    publishers: ["nist.gov", "gov.uk", "oecd.org"],
  },
  {
    topic: "What small teams should check before sharing personal data with workplace AI",
    query: "generative AI personal data minimisation access controls workplace ICO NIST UK AI Playbook",
    publishers: ["ico.org.uk", "nist.gov", "gov.uk"],
  },
  {
    topic: "How small teams measure whether an AI pilot is worth keeping",
    query: "generative AI pilot evaluation baseline time savings quality costs UK government experiment OECD SME productivity",
    publishers: ["gov.uk", "oecd.org", "nber.org"],
  },
  {
    topic: "How small teams design human review for workplace AI",
    query: "generative AI human oversight review escalation limitations workplace UK AI Playbook NIST AI risk management",
    publishers: ["gov.uk", "nist.gov", "oecd.org"],
  },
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
  if (url.hostname === "gov.uk" || url.hostname.endsWith(".gov.uk")) return "gov.uk";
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
export function shouldSearchMiniSeriesPublicTopic({ suppliedSources, effectiveTopicSeed, topicRequired, publicSearchQuery } = {}) {
  if (suppliedSources) return false;
  if (topicRequired || effectiveTopicSeed) {
    return Boolean(String(effectiveTopicSeed || "").trim() && String(publicSearchQuery || "").trim());
  }
  return true;
}

export function miniSeriesPublicBriefCandidate(topicSeed, publicSearchQuery) {
  const topic = cleanText(topicSeed, 2400);
  const query = cleanText(publicSearchQuery, 240);
  return topic && query ? { kind: "public-brief", topic, query } : null;
}

export function miniSeriesResearchCandidates(rssItems, weekStartDate) {
  const firstTitle = rssItems.find((item) => safeEvidenceUrl(item.link))?.title;
  const week = Math.floor(Date.parse(weekStartDate) / (7 * 86400000));
  const rotation = Number.isFinite(week) && week >= 0 ? week % EVERGREEN_TOPICS.length : 0;
  const evergreen = (index) => ({ kind: "evergreen", ...EVERGREEN_TOPICS[index] });
  return [
    firstTitle
      ? { kind: "topical", topic: cleanText(firstTitle, 180) }
      : evergreen((rotation + 1) % EVERGREEN_TOPICS.length),
    evergreen(rotation),
  ];
}

export async function loadMiniSeriesWebEvidence(candidate, {
  apiKey = process.env.TAVILY_SEARCH_API,
  search = tavilySearch,
  rssItems = [],
} = {}) {
  if (!apiKey) return { status: "not-configured", sourceItems: [] };
  const publishers = candidate.kind === "evergreen" ? candidate.publishers || [] : [];
  const query = candidate.query || `${candidate.topic} AI practical guidance primary sources evidence`;
  const requestEvidence = (includeDomains) => search({
    apiKey, country: "GB", query, freshness: candidate.kind === "topical" || candidate.kind === "public-brief",
    ...(includeDomains.length ? { includeDomains } : {}),
  });
  let results;
  try {
    results = await requestEvidence(publishers);
  } catch {
    return { status: "failed", sourceItems: [] };
  }
  if (!Array.isArray(results)) return { status: "failed", sourceItems: [] };
  const isRecord = (row) => row !== null && typeof row === "object" && !Array.isArray(row);
  const toItems = (rows) => rows.filter(isRecord).map((row) => ({
    title: row.title, summary: row.snippet, link: row.url, pubDate: row.published, provenance: "web",
  }));
  const seen = new Set();
  const sourceItems = [];
  const addItems = (items, allowed = publishers, maxItems = 12) => {
    for (const item of items) {
      if (sourceItems.length >= maxItems) break;
      const url = typeof item.link === "string" ? safeEvidenceUrl(item.link) : null;
      const title = cleanText(item.title, 300);
      const summary = cleanText(item.summary, publishers.length ? 1600 : 1000);
      if (!url || !title || !summary || seen.has(url.href)) continue;
      if (allowed.length && (item.provenance !== "web" || !allowed.includes(publisherKey(url)))) continue;
      seen.add(url.href);
      const parsedDate = typeof item.pubDate === "number" ? item.pubDate : typeof item.pubDate === "string" ? Date.parse(item.pubDate) : NaN;
      sourceItems.push({
        title, summary, link: url.href, provenance: item.provenance,
        pubDate: Number.isFinite(parsedDate) && Math.abs(parsedDate) <= 8.64e15 ? parsedDate : null,
      });
    }
  };
  addItems(toItems(results), publishers, publishers.length ? 8 : 12);
  if (!publishers.length) {
    addItems((Array.isArray(rssItems) ? rssItems : []).filter(isRecord).map((row) => ({ ...row, provenance: "rss" })));
  }
  let corroboration = "not-needed";
  if (publishers.length && independentMiniSeriesPublishers(sourceItems) === 1) {
    const firstPublisher = publisherKey(safeEvidenceUrl(sourceItems[0].link));
    const alternatives = publishers.filter((publisher) => publisher !== firstPublisher);
    // One targeted search only when the first result set is dominated by one source.
    try {
      const next = await requestEvidence(alternatives);
      if (!Array.isArray(next)) throw new Error("Invalid corroboration result");
      const oldCount = sourceItems.length;
      addItems(toItems(next), alternatives);
      if (sourceItems.length > oldCount) {
        // Surface a second publisher early without disturbing order within either set.
        sourceItems.splice(1, 0, ...sourceItems.splice(oldCount, 1));
      }
      corroboration = sourceItems.length > oldCount ? "found" : "no-results";
    } catch {
      corroboration = "failed";
    }
  }
  return { status: sourceItems.some((item) => item.provenance === "web") ? "available" : "no-results", sourceItems, corroboration };
}
