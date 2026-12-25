import { GENERIC_HASHTAGS, MOTIVATIONAL_HASHTAGS } from "../../content-quality/brandLexicon.js";
import { compactText } from "./socialSchedulerPrimitives.js";

const BROAD_HASHTAG = "#ArtificialIntelligence";
const AUDIENCE_BY_LANE = Object.freeze({
  monday: "#AIForWork",
  tuesday: "#AIExplained",
  wednesday: "#AIForWriters",
  thursday: "#AIForWork",
  friday: "#AIOperations",
  saturday: "#AIEthics",
  sunday: "#AIHistory",
});
const NON_TOPICAL = new Set([
  ...GENERIC_HASHTAGS, ...MOTIVATIONAL_HASHTAGS,
  ...Object.values(AUDIENCE_BY_LANE).map((tag) => tag.toLowerCase()),
  "#practicalai", "#responsibleai", "#aiautomation",
  "#fyp", "#foryou", "#foryoupage", "#viral", "#trending", "#explore", "#explorepage",
  "#follow", "#followme", "#like", "#likes", "#share", "#comment", "#engagement", "#reels",
  "#facebook", "#instagram", "#tiktok", "#youtube", "#monday", "#tuesday", "#wednesday",
  "#thursday", "#friday", "#saturday", "#sunday",
].map((tag) => tag.replaceAll("_", "")));
const TAG_PATTERN = /^#[A-Za-z][A-Za-z0-9_]{1,39}$/;

export function normaliseDailyHashtagCandidates(value) {
  if (!Array.isArray(value)) return [];
  const tags = value.slice(0, 6)
    .filter((tag) => typeof tag === "string")
    .map((tag) => tag.trim())
    .filter((tag) => TAG_PATTERN.test(tag));
  return tags.filter((tag, index) => tags.findIndex((other) => tagKey(other) === tagKey(tag)) === index).slice(0, 4);
}

function tagKey(tag) {
  return tag.toLowerCase().replaceAll("_", "");
}

// Exclude URLs and hashtag boilerplate itself from evidence. Compare whole
// contiguous terms, not substrings (e.g. #RAG must not match "storage").
function phraseOccurs(tag, text) {
  const key = tagKey(tag).slice(1);
  const segments = String(text ?? "").slice(0, 8000)
    .replace(/(?:https?:\/\/|www\.|[a-z0-9-]+\.[a-z]{2,})\S*|#[\p{L}\p{N}_]+/gu, " ")
    .split(/[.!?;:\n]/);
  return segments.some((segment) => {
    const words = segment.toLowerCase().match(/[a-z0-9]+/g) || [];
    return words.some((_, start) => {
      let joined = "";
      for (let i = start; i < Math.min(words.length, start + 5); i++) {
        joined += words[i];
        if (joined === key) return true;
        if (joined.length >= key.length) return false;
      }
      return false;
    });
  });
}

// Generators put tags in their own optional field. Remove accidental hashtag
// footers; retain inline words as prose, rather than deleting factual text.
export function dailyCaptionBody(value) {
  return compactText(value).split("\n")
    .filter((line) => !/^\s*(?:#[\p{L}\p{N}_]+[\s,.;]*)+$/u.test(line))
    .join("\n")
    .replace(/(?:https?:\/\/|www\.|[a-z0-9-]+\.[a-z]{2,})[^\s]*|(^|[^\p{L}\p{N}_#])#([\p{L}\p{N}_]+)/gu, (match, prefix, tag) =>
      tag ? prefix + tag : match)
    .trim();
}

export function selectDailyHashtags({ lane, post, candidates, selectedSources = [] }) {
  const audience = AUDIENCE_BY_LANE[lane?.key];
  const prior = Array.isArray(lane?.hashtags) ? lane.hashtags : [];
  const body = post.content || "";
  const titleTopic = [post.title, post.topic].filter(Boolean).join("\n");
  const sources = selectedSources.map((source) =>
    [source.title, source.summary, source.description, source.rewritten].filter(Boolean).join("\n"));
  const topical = normaliseDailyHashtagCandidates(candidates)
    .filter((tag) => !NON_TOPICAL.has(tagKey(tag)))
    .filter((tag) => phraseOccurs(tag, body))
    .filter((tag) => !sources.length || sources.some((source) => phraseOccurs(tag, source)))
    // Prefer a distinctive topic in the approved headline/angle over an
    // incidental body mention. Preserve model order for equally strong tags.
    .sort((left, right) => Number(phraseOccurs(right, titleTopic)) - Number(phraseOccurs(left, titleTopic)));
  const fallback = prior.filter((tag) => !GENERIC_HASHTAGS.includes(tag.toLowerCase()) && tagKey(tag) !== tagKey(audience || ""));
  return {
    tags: [BROAD_HASHTAG, audience, topical[0] || fallback[0]].filter(Boolean),
    strategy: topical.length ? "grounded-topic" : "lane-fallback",
  };
}

export function appendDailyHashtags({ content, tags, limit, disclosure = "" }) {
  const body = compactText(content);
  const reserve = disclosure && !body.split(/\r?\n/).some((line) => line.trim() === disclosure)
    ? disclosure.length + 2 : 0;
  const included = [];
  for (const tag of tags.slice(0, 3)) {
    const next = [...included, tag].join(" ");
    if (body.length + 2 + next.length + reserve <= limit) included.push(tag);
  }
  return { content: included.length ? `${body}\n\n${included.join(" ")}` : body, tags: included };
}
