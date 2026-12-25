import { renderSocialAudienceEvidence } from "./socialAudienceEvidence.js";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { AMERICAN_TO_BRITISH } from "../../services/content-quality/britishEnglish.js";
import { ENGAGEMENT_BAIT_PATTERNS } from "../../services/content-quality/brandLexicon.js";

const VERSION = "aims-editorial-quality/v1";
const DICTIONARY = "cspell-en-gb-mit@3.1.35+aims-terms/v1";
const PROFILES = Object.freeze({
  social: { words: 35, sentences: 2, long: 26 },
  newsletter: { words: 100, sentences: 4, long: 28 },
  podcast: { words: 100, sentences: 4, long: 23, maxChars: 128_000 },
  blog: { words: 100, sentences: 4, long: 32 },
});
const MAX_DOCS = 600;
const MAX_CHARS = 40_000;
const MAX_BATCH_CHARS = 3_000_000;
const US = new Set(AMERICAN_TO_BRITISH.map(([word]) => word));
const TERMS = new Set(("aims mast hive rams blotato zernio coginpal cognipal chatgpt openai deepmind claude gemini " +
  "copilot ollama mistral llama anthropic nvidia github cloudflare koyeb jotform booklinker imagekit kindle ebook ebooks kdp " +
  "jonathan harris turing ai genx llm llms api apis ai-generated rss tts asr json html mcp rag saas podcasting github " +
  "bluesky tiktok youtube instagram linkedin spotify upskill reskill chatbot chatbots dataset datasets workflow workflows").split(" "));
const RULES = [
  ["stock-filler", "suggestion", /\b(?:in a significant development|it remains to be seen|only time will tell|rapidly evolving landscape|delve into)\b/i],
  ["inflated-claim", "warning", /\b(?:game[- ]chang(?:er|ing)|paradigm shift|changes everything|unlock the power of)\b/i],
  ["corporate-padding", "suggestion", /\b(?:robust ecosystem|robust data fabric|meaningful business value|leverage synergies)\b/i],
  ...ENGAGEMENT_BAIT_PATTERNS.map((rule, index) => ["engagement-bait-" + (index + 1), "suggestion", rule]),
];
const sentences = new Intl.Segmenter("en-GB", { granularity: "sentence" });
const words = new Intl.Segmenter("en-GB", { granularity: "word" });
const counts = text => [...words.segment(text)].filter(row => row.isWordLike && /\p{L}/u.test(row.segment)).map(row => row.segment);
const round = n => Math.round(n * 10) / 10;
const rate = (a, b) => b ? round(1000 * a / b) : null;
const display = value => typeof value === "number" && Number.isFinite(value) ? String(value) : "unavailable";
const escape = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
let syllableEngine;
let dictionaryEngine;

function loadSyllables() {
  return syllableEngine ??= import("syllable").then(module => module.syllable).catch(() => null);
}
function loadDictionary() {
  return dictionaryEngine ??= Promise.all([
    import("cspell-trie-lib"),
    Promise.resolve().then(() => readFile(new URL("en_GB.trie.gz", import.meta.resolve("@cspell/dict-en-gb-mit")))),
  ]).then(([{ decodeTrie }, compressed]) => {
    const trie = decodeTrie(gunzipSync(compressed, { maxOutputLength: 4_000_000 }).toString("utf8"));
    return word => trie.has(word);
  }).catch(() => null);
}

export function plainEditorialText(value) {
  return value.normalize("NFKC")
    .replace(/\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)|\x60[^\x60\n]+\x60/g, " ")
    .replace(/\]\(https?:\/\/[^\s)]+\)/giu, "]")
    .replace(/https?:\/\/\S+|\bwww\.\S+|[#@][\p{L}\p{N}_]+/giu, " ")
    .replace(/[‘’]/gu, "'").replace(/&(?:nbsp|amp|quot|apos|lt|gt|#\d{1,6}|#x[\da-f]{1,6});/giu, " ")
    .replace(/[\t \r]+/gu, " ").replace(/\n+/gu, "\n").trim();
}

export function blogEditorialBody(html) {
  if (typeof html !== "string" || html.length > 400_000) return null;
  const body = /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i.exec(html)?.[1];
  if (!body) return null;
  return body.replace(/<(script|style|nav|footer|aside|pre|code)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\/(?:p|h[1-6]|li|section|div)\s*>/gi, "\n").replace(/<[^>]+>/g, " ");
}

function score(text, policy, syllables, knownWord) {
  const tokens = counts(text);
  const sentenceWords = [...sentences.segment(text)].map(row => counts(row.segment).length).filter(Boolean);
  const stem = x => x.toLowerCase().replace(/'s$/u, "");
  const prose = text.replace(/“[^”]*”|"[^"]*"/g, " ");
  const checkable = counts(prose).filter(word => /^[a-z][a-z']{2,}$/iu.test(word) && !/^[A-Z]{2,}$/.test(word));
  const style = RULES.flatMap(([id, severity, pattern]) => {
    const matches = [...prose.matchAll(new RegExp(pattern.source, "gi"))].length;
    return matches ? [{ id, severity, hits: matches }] : [];
  });
  const britishVariants = checkable.filter(word => US.has(stem(word)) && !TERMS.has(stem(word))).length;
  let spelling = null;
  if (knownWord) {
    try {
      let suspects = 0;
      for (const word of checkable) {
        const lower = stem(word);
        if (TERMS.has(lower) || US.has(lower) || knownWord(word) || knownWord(word.toLowerCase()) || knownWord(lower)) continue;
        suspects++;
      }
      spelling = { checkedWords: checkable.length, suspectedOccurrences: suspects };
    } catch { /* An unavailable dictionary does not hide the other signals. */ }
  }
  let reading = null;
  if (syllables && tokens.length >= policy.words && sentenceWords.length >= policy.sentences) {
    try {
      const values = tokens.map(word => Math.max(1, syllables(word)));
      if (values.every(Number.isFinite)) {
        const total = values.reduce((a, b) => a + b, 0);
        reading = {
          ease: 206.835 - 1.015 * tokens.length / sentenceWords.length - 84.6 * total / tokens.length,
          complex: values.filter(value => value >= 3).length,
          sentences: sentenceWords.length,
          longSentences: sentenceWords.filter(value => value > policy.long).length,
        };
      }
    } catch { /* An unavailable counter is not a zero readability result. */ }
  }
  return { wordCount: tokens.length, openingWords: sentenceWords[0] || 0, style, britishVariants, spelling, reading };
}

function summarise(rows) {
  const analysed = rows.filter(row => row.measure);
  const total = selector => analysed.reduce((sum, { measure }) => sum + selector(measure), 0);
  const readabilityDocs = analysed.filter(row => row.measure.reading);
  const wordCount = total(m => m.wordCount);
  const spellingWords = total(m => m.spelling?.checkedWords || 0);
  const readingWords = total(m => m.reading ? m.wordCount : 0);
  const sentenceCount = total(m => m.reading?.sentences || 0);
  const ruleMap = new Map();
  for (const { measure } of analysed) {
    for (const rule of measure.style) {
      const item = ruleMap.get(rule.id) || { ...rule, hits: 0 };
      item.hits += rule.hits;
      ruleMap.set(rule.id, item);
    }
  }
  return {
    eligible: rows.length, analysed: analysed.length, analysisCoveragePercent: rows.length ? round(100 * analysed.length / rows.length) : null,
    wordCount, openingWordsMean: analysed.length ? round(total(m => m.openingWords) / analysed.length) : null,
    readabilityDocs: readabilityDocs.length,
    readingEaseMean: readabilityDocs.length ? round(readabilityDocs.reduce((sum, row) => sum + row.measure.reading.ease, 0) / readabilityDocs.length) : null,
    meanSentenceWords: sentenceCount ? round(readingWords / sentenceCount) : null,
    complexWordsPer1000: rate(total(m => m.reading?.complex || 0), readingWords),
    longSentences: sentenceCount ? total(m => m.reading?.longSentences || 0) : null,
    stylePer1000: rate(total(m => m.style.reduce((sum, rule) => sum + rule.hits, 0)), wordCount),
    styleRules: [...ruleMap.values()].sort((a, b) => b.hits - a.hits || a.id.localeCompare(b.id)),
    britishVariantsPer1000: rate(total(m => m.britishVariants), wordCount),
    spellingWords, dictionaryDocs: analysed.filter(row => row.measure.spelling).length,
    suspectedSpellingPer1000: rate(total(m => m.spelling?.suspectedOccurrences || 0), spellingWords),
  };
}

export async function editorialQuality(documents, profile, { complete = true, engines } = {}) {
  try {
    const policy = PROFILES[profile];
    if (!policy || !Array.isArray(documents)) return { status: "unavailable", mode: "advisory" };
    const rows = [];
    const [syllables, knownWord] = engines || (documents.length ? await Promise.all([loadSyllables(), loadDictionary()]) : []);
    let size = 0;
    for (const [index, document] of documents.entries()) {
      const input = document?.text;
      let measure = null;
      if (index < MAX_DOCS && typeof input === "string" && input.length <= (policy.maxChars || MAX_CHARS) && size + input.length <= MAX_BATCH_CHARS) {
        size += input.length;
        const text = plainEditorialText(input);
        if (text) {
          const computed = score(text, policy, syllables, knownWord);
          if (computed.wordCount) measure = computed;
        }
      }
      rows.push({ measure, groups: document?.groups, comparison: document?.comparison });
    }
    const overall = summarise(rows);
    const groups = {};
    for (const key of ["platform", "lane", "pipeline", "format", "platformFormat", "slot"]) {
      const map = new Map();
      for (const row of rows) {
        const value = row.groups?.[key];
        if (!value) continue;
        if (!map.has(value)) map.set(value, []);
        map.get(value).push(row);
      }
      if (map.size) groups[key] = [...map].slice(0, 30).map(([key, items]) => ({ key, ...summarise(items) }));
    }
    return { version: VERSION, dictionary: DICTIONARY, profile, mode: "advisory",
      status: !overall.analysed ? "unavailable" :
        complete && overall.analysed === overall.eligible && knownWord && syllables && overall.dictionaryDocs === overall.analysed ? "measured" : "partial",
      sourceComplete: complete, readabilityMinimum: { words: policy.words, sentences: policy.sentences }, overall, groups,
      socialAssociations: profile === "social" ? socialAssociations(rows) : undefined };
  } catch {
    return { version: VERSION, profile, status: "unavailable", mode: "advisory", reason: "editorial_measurement_failed" };
  }
}

function socialAssociations(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!row.measure || !row.comparison || !Number.isFinite(row.comparison.rate)) continue;
    const { platform, format } = row.groups;
    const group = JSON.stringify([platform, format, row.comparison.basis]);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(row);
  }
  return [...groups].filter(([, rows]) => rows.length >= 12).slice(0, 15).map(([key, sample]) => {
    const [platform, format, engagementBasis] = JSON.parse(key);
    const sorted = [...sample].sort((a, b) => a.comparison.rate - b.comparison.rate);
    const n = Math.floor(sorted.length / 3);
    if (sorted[n - 1].comparison.rate >= sorted.at(-n).comparison.rate) return null;
    return { platform, format, engagementBasis, sampleSize: sample.length, perCohort: n,
      lowerEngagement: summarise(sorted.slice(0, n)), higherEngagement: summarise(sorted.slice(-n)) };
  }).filter(Boolean);
}

const TREND_METRICS = ["readingEaseMean", "stylePer1000", "suspectedSpellingPer1000", "analysisCoveragePercent"];

export function editorialComparisonBaseline(report) {
  return {
    version: report.version, dictionary: report.dictionary, comparisonScope: report.comparisonScope,
    profile: report.profile, status: report.status, period: report.period,
    overall: Object.fromEntries(TREND_METRICS.map(name => [name, Number.isFinite(report.overall?.[name]) ? report.overall[name] : null])),
  };
}

export function compareEditorialMonths(current, previous) {
  const period = value => {
    const { fromDate, toDate } = value?.period || {};
    if (typeof fromDate !== "string" || !/^\d{4}-\d{2}-01$/u.test(fromDate)) return null;
    const dt = new Date(fromDate + "T00:00:00Z");
    if (!Number.isFinite(+dt) || dt.toISOString().slice(0, 10) !== fromDate) return null;
    dt.setUTCMonth(dt.getUTCMonth() + 1);
    return new Date(+dt - 86_400_000).toISOString().slice(0, 10) === toDate ? dt.toISOString().slice(0, 10) : null;
  };
  const next = period(previous);
  if (!next || !period(current) || next !== current.period.fromDate || current.status !== "measured" || previous.status !== "measured"
      || !current.comparisonScope || current.comparisonScope !== previous.comparisonScope
      || current.version !== previous.version || current.dictionary !== previous.dictionary || current.profile !== previous.profile) {
    return { status: "unavailable", reason: "Requires consecutive complete calendar months with the same source scope, rules and dictionary." };
  }
  const deltas = Object.fromEntries(TREND_METRICS.map(key => [key, Number.isFinite(current.overall?.[key]) && Number.isFinite(previous.overall?.[key])
    ? round(current.overall[key] - previous.overall[key]) : null]));
  return { status: "comparable", previousPeriod: previous.period, deltas };
}

export function renderEditorialQuality(title, report) {
  try { return renderEvidence(title, report); }
  catch { return "<section><h2>" + escape(title) + "</h2><p>Editorial evidence unavailable.</p></section>"; }
}

function renderEvidence(title, report) {
  const metrics = report?.overall;
  const row = (key, values) => "<tr>" + [escape(key), ...[values.eligible, values.analysed, values.readabilityDocs,
    values.readingEaseMean, values.meanSentenceWords, values.complexWordsPer1000, values.longSentences, values.openingWordsMean, values.stylePer1000,
    values.suspectedSpellingPer1000, values.britishVariantsPer1000].map(display)].map(x => "<td>" + x + "</td>").join("") + "</tr>";
  const detail = metrics ? "<table><thead><tr>" + ["Scope", "Eligible", "Analysed", "Readability n", "Reading ease",
    "Mean sentence words", "Complex words / 1,000", "Long sentences", "Mean opening words", "Style flags / 1,000",
    "Suspected spelling / 1,000 checked", "UK variant flags / 1,000"].map(label => "<th>" + label + "</th>").join("")
    + "</tr></thead><tbody>" + row("Overall", metrics)
    + Object.entries(report.groups || {}).flatMap(([name, rows]) => rows.map(value => row(name + ": " + value.key, value))).join("")
    + "</tbody></table><p>Recurring rules: " + (metrics.styleRules.map(x => escape(x.id + " (" + x.severity + "): " + x.hits)).join("; ") || "none in analysed text")
    + ".</p><p>Analysed coverage: " + display(metrics.analysisCoveragePercent) + "% of eligible items. " + escape(report.scopeNote || "") + "</p>" : "";
  const trend = report?.trend?.status === "comparable" ? "<p>Change versus " + escape(report.trend.previousPeriod.fromDate) + ": "
    + Object.entries(report.trend.deltas).map(([name, value]) => escape(name) + " " + display(value)).join("; ") + ".</p>"
    : report?.trend ? "<p>Month-on-month comparison: unavailable.</p>" : "";
  const association = report?.socialAssociations?.length ? report.socialAssociations.map(x => "<p>" + escape(x.platform + " / " + x.format
    + " / " + x.engagementBasis) + ": " + display(x.perCohort) + " per higher/lower engagement group; mean opening words "
    + display(x.higherEngagement.openingWordsMean) + " vs " + display(x.lowerEngagement.openingWordsMean) + "; reading ease "
    + display(x.higherEngagement.readingEaseMean) + " vs " + display(x.lowerEngagement.readingEaseMean)
    + "; style flags per 1,000 words " + display(x.higherEngagement.stylePer1000) + " vs " + display(x.lowerEngagement.stylePer1000) + ".</p>").join("") : "";
  return "<section><h2>" + escape(title) + "</h2><p>Advisory only. " + escape(report?.status || "unavailable")
    + ". Edition: " + escape(report?.version || "unavailable") + ". Dictionary and style flags need context; engagement groups do not establish causation.</p>"
    + detail + trend + association + "</section>" + renderSocialAudienceEvidence(report?.audienceSignals);
}
