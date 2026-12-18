import { XMLParser, XMLValidator } from "fast-xml-parser";
import { DAY, iso } from "./audience.js";

const TURI = "https://raw.githubusercontent.com/alan-turing-institute/ai-rss-feeds/main/feeds/";
const MAX_BYTES = 128 * 1024;
const MAX_ITEMS = 100;
export const BENCHMARKS = Object.freeze([
  Object.freeze({ id: "tldr-ai", name: "TLDR AI", archive: "https://tldr.tech/ai/archives", metadata: TURI + "tldr-ai.xml", freshnessDays: 10,
    hostname: "tldr.tech", path: /^\/ai\/\d{4}-\d{2}-\d{2}\/?$/u }),
  Object.freeze({ id: "the-batch", name: "The Batch", archive: "https://www.deeplearning.ai/the-batch", metadata: TURI + "the-batch.xml", freshnessDays: 21,
    hostname: "www.deeplearning.ai", path: /^\/the-batch\/issue-\d+\/?$/u }),
  Object.freeze({ id: "import-ai", name: "Import AI", archive: "https://importai.substack.com/archive" }),
]);
const TOPICS = Object.freeze({
  models_and_tools: /\b(?:models?|agents?|gpt|gemini|claude|llms?|copilot|openai)\b/iu,
  research: /\b(?:research|benchmarks?|papers?|evals?|studies|study)\b/iu,
  governance_and_safety: /\b(?:regulations?|policy|governance|safety|privacy|security|copyright)\b/iu,
  workplace_practice: /\b(?:workplace|workflows?|training|skills|productivity|teams?|deployment|adoption)\b/iu,
  uk_context: /\b(?:UK|British|Britain|Westminster|Ofcom|DSIT|ICO)\b/u,
});
const parser = new XMLParser({ parseTagValue: false, ignoreAttributes: true, processEntities: false });
const base = source => ({ id: source.id, name: source.name, archive: source.archive, metadataSource: source.metadata || null });
const empty = (source, status) => ({ ...base(source), status, observedIssues: null, latestIssueAt: null, topics: null });

export function topicCounts(titles) {
  const count = Object.fromEntries(Object.keys(TOPICS).map(key => [key, 0]));
  for (const title of titles) {
    if (typeof title !== "string" || title.length > 300 || !title.trim()) continue;
    for (const [key, pattern] of Object.entries(TOPICS)) if (pattern.test(title)) count[key]++;
  }
  return count;
}

function canonicalIssue(value, source) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== source.hostname || url.port || url.username || url.password || url.search || url.hash ||
      !source.path.test(url.pathname)) return null;
    return url.origin + url.pathname.replace(/\/$/u, "");
  } catch { return null; }
}

export function summariseBenchmark(xml, source, window) {
  if (typeof xml !== "string" || Buffer.byteLength(xml) > MAX_BYTES || /<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml) || XMLValidator.validate(xml) !== true) {
    return empty(source, "invalid");
  }
  const channel = parser.parse(xml)?.rss?.channel;
  const items = Array.isArray(channel?.item) ? channel.item : channel?.item && [channel.item];
  if (channel?.title !== source.name || !items?.length || items.length > MAX_ITEMS) return empty(source, "invalid");
  const unique = new Map();
  let excluded = 0;
  for (const item of items) {
    const link = typeof item?.link === "string" && canonicalIssue(item.link, source);
    const title = item?.title;
    const date = typeof item?.pubDate === "string" ? Date.parse(item.pubDate) : NaN;
    if (!link || !Number.isFinite(date) || date >= window.end || typeof title !== "string" || title.length > 300 || !title.trim()) {
      excluded++;
      continue;
    }
    const prior = unique.get(link);
    if (prior && (prior.date !== date || prior.title !== title)) return empty(source, "invalid");
    unique.set(link, { date, title });
  }
  const ordered = [...unique.values()].sort((a, b) => a.date - b.date);
  if (!ordered.length) return empty(source, "unavailable");
  const latest = ordered.at(-1).date;
  if (latest < window.end - source.freshnessDays * DAY) return { ...empty(source, "stale"), latestIssueAt: iso(latest) };
  const sample = ordered.filter(row => row.date >= window.start);
  return { ...base(source), status: excluded || ordered[0].date > window.start ? "partial" : "observed",
    latestIssueAt: iso(latest), observedIssues: sample.length || null, topics: sample.length ? topicCounts(sample.map(row => row.title)) : null,
    scope: "headline samples only; not proof of a publisher’s complete output or coverage" };
}

async function fetchBenchmark(source, window, fetcher) {
  if (!source.metadata) return empty(source, "reference_only");
  try {
    const response = await fetcher(source.metadata, { signal: AbortSignal.timeout(2500), redirect: "error",
      headers: { Accept: "application/rss+xml, application/xml, text/plain" } });
    const rawLength = response.headers.get("content-length");
    if (!response.ok || !response.body || (rawLength && Number(rawLength) > MAX_BYTES)) return empty(source, "unavailable");
    const reader = response.body.getReader();
    const bytes = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
          void reader.cancel().catch(() => {});
          return empty(source, "unavailable");
        }
        bytes.push(value);
      }
    } finally { reader.releaseLock(); }
    return summariseBenchmark(Buffer.concat(bytes).toString("utf8"), source, window);
  } catch { return empty(source, "unavailable"); }
}

export function collectBenchmarks(window, fetcher = fetch) {
  return Promise.all(BENCHMARKS.map(source => fetchBenchmark(source, window, fetcher)));
}
