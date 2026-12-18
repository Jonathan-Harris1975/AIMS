// ====================================================================
// editAndFormat.js - Production-Safe Final Pass
// ====================================================================

const BRITISH_SPELLINGS = new Map([
  ["analyze", "analyse"],
  ["analyzes", "analyses"],
  ["analyzed", "analysed"],
  ["analyzing", "analysing"],
  ["behavior", "behaviour"],
  ["behaviors", "behaviours"],
  ["center", "centre"],
  ["centers", "centres"],
  ["centered", "centred"],
  ["centering", "centring"],
  ["clamor", "clamour"],
  ["clamors", "clamours"],
  ["clamored", "clamoured"],
  ["clamoring", "clamouring"],
  ["color", "colour"],
  ["colors", "colours"],
  ["colored", "coloured"],
  ["customize", "customise"],
  ["customizes", "customises"],
  ["customized", "customised"],
  ["customizing", "customising"],
  ["modeling", "modelling"],
  ["optimization", "optimisation"],
  ["optimize", "optimise"],
  ["optimizes", "optimises"],
  ["optimized", "optimised"],
  ["optimizing", "optimising"],
  ["personalization", "personalisation"],
  ["personalize", "personalise"],
  ["personalized", "personalised"],
  ["personalizes", "personalises"],
  ["personalizing", "personalising"],
  ["prioritize", "prioritise"],
  ["prioritized", "prioritised"],
  ["prioritizes", "prioritises"],
  ["prioritizing", "prioritising"],
  ["summarize", "summarise"],
  ["summarized", "summarised"],
  ["summarizes", "summarises"],
  ["summarizing", "summarising"],
]);

const ANTI_HYPE_REPLACEMENTS = [
  [/\bbuy\s+now\b/gi, "purchase now"],
  [/\bfor\s+a\s+limited\s+time\b/gi, "temporarily"],
  [/\blimited\s+time\b/gi, "short-term"],
  [/\bdon['’]?t\s+miss\s+out\b/gi, "consider it"],
  [/\bguaranteed\b/gi, "assured"],
  [/\bmake\s+money\s+fast\b/gi, "earn money quickly"],
  [/\bget\s+rich\b/gi, "build wealth"],
  [/\bsecret\s+formula\b/gi, "method"],
  [/\bunlock\s+the\s+future\b/gi, "shape what follows"],
  [/\bdelve into\b/gi, "examine"],
  [/\bdelves into\b/gi, "examines"],
  [/\bdelving into\b/gi, "examining"],
  [/\bdelve\b/gi, "examine"],
  [/\bgroundbreaking\b/gi, "notable"],
  [/\blandscape\b/gi, "field"],
  [/\blandscapes\b/gi, "fields"],
  [/\brevolutionary\b/gi, "material"],
  [/\brevolutionize\b/gi, "change"],
  [/\brevolutionizes\b/gi, "changes"],
  [/\brevolutionized\b/gi, "changed"],
  [/\brevolutionizing\b/gi, "changing"],
  [/\bgame[-\s]?changing\b/gi, "material"],
  [/\bgame\s+changer\b/gi, "material change"],
  [/\bcutting-edge\b/gi, "new"],
  [/\btransformative\b/gi, "substantial"],
  [/\bparadigm\s+shift\b/gi, "major change"],
];

const HIGH_CONFIDENCE_PUNCTUATION_REPAIRS = new Set([
  "a",
  "an",
  "the",
  "this",
  "that",
  "these",
  "those",
  "my",
  "our",
  "your",
  "their",
  "his",
  "her",
  "its",
]);


function repairMojibake(text = "") {
  return String(text || "")
    .replace(/â€™/g, "'")
    .replace(/â€˜/g, "'")
    .replace(/â€œ|â€�/g, '"')
    .replace(/â€“|â€”/g, " - ")
    .replace(/â€¦/g, "...")
    .replace(/Â/g, "");
}

function preserveCase(source, replacement) {
  if (!source) return replacement;
  if (source === source.toUpperCase()) return replacement.toUpperCase();
  if (source[0] === source[0].toUpperCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function normaliseBritishSpelling(text = "") {
  let out = String(text || "");

  for (const [american, british] of BRITISH_SPELLINGS.entries()) {
    const pattern = new RegExp(`\\b${american}\\b`, "gi");
    out = out.replace(pattern, (match) => preserveCase(match, british));
  }

  return out;
}

function replacePreservingCase(text = "", pattern, replacement) {
  return String(text || "").replace(pattern, (match) => preserveCase(match, replacement));
}

function normaliseAntiHypePhrases(text = "") {
  let out = String(text || "");

  for (const [pattern, replacement] of ANTI_HYPE_REPLACEMENTS) {
    out = replacePreservingCase(out, pattern, replacement);
  }

  return out;
}

function spokenDomain(hostname = "") {
  return String(hostname || "")
    .replace(/^www\./i, "")
    .replace(/-/g, " dash ")
    .replace(/\./g, " dot ")
    .replace(/\s+/g, " ")
    .trim();
}

function urlToSpeech(match = "") {
  try {
    const url = new URL(match);
    const domain = spokenDomain(url.hostname);
    const path = String(url.pathname || "").toLowerCase();

    if (/jonathan-harris\.online$/i.test(url.hostname) || /books\.jonathan-harris\.online$/i.test(url.hostname)) {
      return path.includes("ebook") || path.includes("book") || /books\.jonathan-harris\.online$/i.test(url.hostname)
        ? "jonathan-harris dot online, under eBooks"
        : "jonathan-harris dot online";
    }

    return domain;
  } catch {
    return match;
  }
}

function normaliseUrlSpeech(text = "") {
  return String(text || "")
    .replace(/https?:\/\/[^\s)\]}>'"]+/gi, (match) => {
      const trailing = match.match(/[.,!?]+$/)?.[0] || "";
      const clean = trailing ? match.slice(0, -trailing.length) : match;
      return `${urlToSpeech(clean)}${trailing}`;
    })
    .replace(/\bbooks\s+dot\s+jonathan\s+dash\s+harris\s+dot\s+online\b/gi, "jonathan-harris dot online, under eBooks")
    .replace(/\bjonathan\s+dash\s+harris\s+dot\s+online(?:\s+slash\s+[a-z0-9\s+dash]+)+/gi, (match) =>
      /ebook|book/i.test(match) ? "jonathan-harris dot online, under eBooks" : "jonathan-harris dot online"
    )
    .replace(/\bjonathan-harris\s+dot\s+online(?:\s+slash\s+[a-z0-9\s+dash]+)+/gi, (match) =>
      /ebook|book/i.test(match) ? "jonathan-harris dot online, under eBooks" : "jonathan-harris dot online"
    );
}

// Technical filenames contain dots that are not sentence boundaries. Speak the
// filename before the sentence splitter can turn it into a broken join.
// Only the unambiguous Markdown suffix permits an already-inserted space.
function normaliseSpokenFilenames(text = "") {
  return String(text || "")
    .replace(/\b([a-zA-Z0-9][a-zA-Z0-9_-]*)\.[ \t]*(md|markdown|txt|json|js|ts|py|csv|yaml|yml|xml|html|css|sh|toml|ini|cfg|conf|env|lock)\b/gi, "$1 dot $2")
    .replace(/\b([a-zA-Z0-9][a-zA-Z0-9_-]*)\.(log)\b/g, "$1 dot log");
}

function repairPunctuationGlitches(text = "") {
  return String(text || "").replace(
    /\b([a-z]{1,8})\.\s+([a-z][a-z]{1,})\b/g,
    (match, before, after) =>
      HIGH_CONFIDENCE_PUNCTUATION_REPAIRS.has(before.toLowerCase())
        ? `${before} ${after}`
        : match
  );
}

function sentenceCase(text = "") {
  return String(text || "").replace(/^([a-z])/, (m) => m.toUpperCase());
}

function maxSentenceWords() {
  const parsed = Number(process.env.PODCAST_TRANSCRIPT_MAX_SENTENCE_WORDS || 25);
  return Number.isFinite(parsed) && parsed >= 12 ? Math.floor(parsed) : 25;
}

function splitSentenceAtBoundary(sentence = "") {
  const trimmed = String(sentence || "").trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  const limit = maxSentenceWords();
  if (words.length <= limit) return [trimmed];

  const minWords = 8;
  const ideal = Math.min(18, Math.max(14, limit - 7));
  const maxFirstWords = Math.min(Math.max(minWords, limit - 3), words.length - minWords);
  let bestIndex = -1;
  let bestScore = Number.POSITIVE_INFINITY;

  for (let i = minWords; i <= maxFirstWords; i++) {
    const previous = words[i - 1] || "";
    const current = words[i] || "";
    const boundary = /[,;:]$/.test(previous) || /^(and|but|because|while|when|which|so|then|where|although)$/i.test(current);
    if (!boundary) continue;

    const score = Math.abs(i - ideal);
    if (score < bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }

  if (bestIndex < 0) {
    bestIndex = Math.max(minWords, Math.min(maxFirstWords, Math.round(words.length / 2)));
  }

  const firstWords = words.slice(0, bestIndex);
  const secondWords = words.slice(bestIndex);
  if (firstWords.length < minWords || secondWords.length < minWords) return [trimmed];

  const first = firstWords.join(" ").replace(/[,;:]$/, "").replace(/[.!?]?$/, ".");
  const second = sentenceCase(secondWords.join(" "));

  return [first, second];
}

function splitLongSentenceRecursive(sentence = "") {
  const queue = [String(sentence || "").trim()].filter(Boolean);
  const out = [];

  while (queue.length) {
    const current = queue.shift();
    const wordCount = current.split(/\s+/).filter(Boolean).length;

    if (wordCount <= maxSentenceWords()) {
      out.push(current);
      continue;
    }

    const parts = splitSentenceAtBoundary(current);
    if (parts.length === 1) {
      out.push(current);
      continue;
    }

    queue.unshift(parts[1]);
    queue.unshift(parts[0]);
  }

  return out;
}

function splitLongSentencesInParagraph(paragraph = "") {
  const sentences = String(paragraph || "").match(/[^.!?]+[.!?]+(?:["')\]]+)?|[^.!?]+$/g) || [];

  return sentences
    .flatMap((sentence) => splitLongSentenceRecursive(sentence.trim()))
    .map((sentence) => sentence.trim())
    .filter(Boolean)
    .join(" ");
}

function splitLongSentences(text = "") {
  return String(text || "")
    .split(/\n\s*\n/)
    .map((paragraph) => splitLongSentencesInParagraph(paragraph.trim()))
    .filter(Boolean)
    .join("\n\n");
}

function expandAI(text) {
  return text
    .replace(/\bAI\b(?![a-zA-Z])/g, "artificial intelligence")
    // Expansion must not introduce the lowercase sentence join rejected by
    // transcript validation (for example, "it. AI" -> "it. artificial").
    .replace(/(^|[.!?][”"'’)]*\s+|\n\s*)([“"'‘(]*)artificial intelligence/g, "$1$2Artificial intelligence")
    .replace(
      /(artificial intelligence)(\s+artificial intelligence)+/gi,
      "artificial intelligence"
    );
}

export default function editAndFormat(text) {
  if (!text || typeof text !== "string") return "";

  let out = repairMojibake(text).trim();

  // spacing
  out = out.replace(/[ \t]+/g, " ");
  out = out.replace(/\n{3,}/g, "\n\n");

  // ellipses
  out = out.replace(/\.{3,}/g, ", ");

  // deterministic polish before sentence splitting
  out = normaliseUrlSpeech(out);
  out = normaliseSpokenFilenames(out);
  out = repairPunctuationGlitches(out);
  out = normaliseAntiHypePhrases(out);
  out = normaliseBritishSpelling(out);

  // expand AI safely
  out = expandAI(out);

  // sentence length control
  out = splitLongSentences(out);

  return out.trim();
}

export const __testing = {
  normaliseAntiHypePhrases,
  normaliseBritishSpelling,
  normaliseUrlSpeech,
  repairPunctuationGlitches,
  splitLongSentences,
  maxSentenceWords,
  repairMojibake,
};
