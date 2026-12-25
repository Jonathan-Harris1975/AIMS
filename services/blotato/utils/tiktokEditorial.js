// TikTok's own creator guidance puts viewing interactions (including watch time)
// and search relevance ahead of indiscriminately adding hashtags. These local
// editorial controls use only the selected RSS article and finished narration.
// No trend lookup, additional generation request, or publishing retry is needed.
const BROAD_TAGS = new Set(["ai", "artificialintelligence", "ainews", "aiweekly", "practicalai"]);
const REACH_BAIT_TAGS = new Set(["fyp", "foryou", "foryoupage", "viral", "trending", "explore", "explorepage",
  "parati", "followforfollow", "likeforlike", "technology", "tech", "innovation", "future", "news"]);
const HASHTAG_PATTERN = /(?:https?:\/\/|www\.|[a-z0-9-]+\.[a-z]{2,})[^\s]*|(^|[^\p{L}\p{N}_#])#([\p{L}\p{N}_]+)/gu;

const SUPPORTED_TOPICS = [
  ["AIAgents", /\b(?:AI|artificial intelligence) agents?\b/i],
  ["HumanOversight", /\bhuman (?:oversight|review|approval|verification)\b/i],
  ["CyberSecurity", /\bcyber(?:\s|-)?security\b/i],
  ["DataPrivacy", /\b(?:data privacy|privacy of data)\b/i],
  ["DataQuality", /\bdata quality\b/i],
  ["AIForWork", /\b(?:AI|artificial intelligence)(?:[- ]assisted)? (?:work|workplace|workflow)s?\b/i],
  ["LanguageModels", /\blanguage models?\b/i],
  ["AIFairness", /\b(?:AI|algorithmic) fairness\b/i],
  ["ChatGPT", /\bChatGPT\b/i],
  ["MachineLearning", /\bmachine learning\b/i],
  ["EdgeAI", /\bedge AI\b/i],
  ["IndustrialIoT", /\bindustrial (?:IoT|internet of things)\b/i],
  ["ManufacturingQuality", /\bmanufacturing quality\b/i],
  ["WorkplaceSafety", /\bworkplace safety\b/i],
  ["AIResearch", /\b(?:AI|artificial intelligence) research\b/i],
  ["AISafety", /\b(?:AI|artificial intelligence) safety\b/i],
];

function cleanEvidence(value = "") {
  return String(value || "").slice(0, 5000).replace(/<[^<>]*>/g, " ").replace(/(?:https?:\/\/|www\.|[a-z0-9-]+\.[a-z]{2,})[^\s]*/gi, " ")
    .normalize("NFKC").slice(0, 5000);
}

function compact(value = "") {
  return String(value).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

// Only whole, contiguous phrases. No substring test (e.g. "art" in "smart"),
// publisher-name fallback or performance-audit terms as source evidence.
function contiguousPhrases(value = "") {
  const phrases = new Set();
  // Do not manufacture a search phrase by joining separate sentences or
  // unrelated evidence fields.
  for (const segment of cleanEvidence(value).toLowerCase().split(/[.!?;:\n]/)) {
    const tokens = segment.match(/[\p{L}\p{N}]+/gu) || [];
    for (let start = 0; start < tokens.length; start += 1) {
      let phrase = "";
      for (let end = start; end < Math.min(start + 5, tokens.length); end += 1) {
        phrase += tokens[end];
        if (phrase.length >= 3 && phrase.length <= 64) phrases.add(phrase);
      }
    }
  }
  return phrases;
}

export function improveTikTokCaption(caption = "", { article, script = "" } = {}) {
  const text = String(caption || "").slice(0, 1400);
  const candidates = [...text.matchAll(HASHTAG_PATTERN)].map(match => match[2]).filter(Boolean);
  const body = text.replace(HASHTAG_PATTERN, (match, prefix, tag) => tag ? prefix : match).replace(/[ \t]{2,}/g, " ").trim() ||
    (String(script || "").trim().split(/(?<=[.!?])\s+/u)[0] || "").slice(0, 280).trim();
  // Never turn a missing caption into a hashtag-only post; the normal publisher
  // fallback remains available if no actual spoken text is available.
  if (!body) return "";
  const evidence = [article?.title, article?.summary, article?.description].filter(Boolean).map(cleanEvidence).join("\n");
  // Missing exact article means topic relevance is unverified. Keep only one
  // broad tag rather than treating generated metadata as source evidence.
  const sourcePhrases = contiguousPhrases(evidence);
  const spokenPhrases = contiguousPhrases(script);
  const supported = new Map(SUPPORTED_TOPICS.filter(([, pattern]) => pattern.test(evidence) && pattern.test(cleanEvidence(script)))
    .map(([tag]) => [compact(tag), tag]));
  const specific = [];
  const seen = new Set();
  let broad = "";
  for (const candidate of candidates) {
    const key = compact(candidate);
    if (!key || seen.has(key) || REACH_BAIT_TAGS.has(key) || candidate.length > 64) continue;
    seen.add(key);
    if (BROAD_TAGS.has(key)) {
      broad ||= candidate;
      continue;
    }
    if (supported.has(key) || (sourcePhrases.has(key) && spokenPhrases.has(key))) {
      specific.push(candidate);
    }
  }
  for (const [key, candidate] of supported) {
    if (!seen.has(key)) {
      seen.add(key);
      specific.push(candidate);
    }
  }
  // Try for three to five distinct tags. A thin source is not licence to
  // invent a topic or pad the count, and must not block publication.
  const tags = [broad || "ArtificialIntelligence", ...specific.slice(0, 4)].map(tag => "#" + tag);
  return [body, tags.join(" ")].filter(Boolean).join(" ");
}
