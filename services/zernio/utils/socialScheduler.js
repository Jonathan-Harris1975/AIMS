Warning: truncated output (original token count: 46709)
Total output lines: 4227

import { withTaskRepairBudget } from "../../shared/utils/taskRepairBudget.js";
import { readFileSync } from "node:fs";
import { resilientRequest } from "../../shared/utils/ai-service.js";
import { info, warn } from "../../../logger.js";
import { LANE_CONFIG, QUIZ_CONFIG, EBOOK_CONFIG, BLOG_RSS_CONFIG, PODCAST_PROMO_CONFIG, MINI_SERIES_CONFIG, ZERNIO_POST_MAX_CHARACTERS, ZERNIO_PROFILE_NAME_GENERAL,
   ZERNIO_EBOOK_POST_DAYS, ZERNIO_PROFILE_NAME_EBOOKS, ZERNIO_DEFAULT_DRY_RUN, ZERNIO_CROSSPOST_DEDUPE_HOURS, DEFAULT_TIMEZONE, ZERNIO_QUEUE_GUARD_LOOKBACK_PAGES, getZernioRequiredPlatforms,
      getZernioAccountId, normaliseZernioAccountId, shouldValidateZernioTargetAccounts } from "./config.js";
import { buildDailyPrompt, buildQuizPrompt, buildEbookPostPrompt, buildPodcastPromoPrompt, buildMiniSeriesResearchPrompt, buildMiniSeriesThemePrompt, buildMiniSeriesPostPrompt,
   buildAccountVariant } from "./prompts.js";
import { addDays, nextWeekdayDateString, toScheduledDateTime, zonedDateString, zonedDateTimeString, zonedDateTimeToUtcDate } from "./date.js";
import { loadRecentRssContext } from "./feedContext.js";
import { independentMiniSeriesPublishers, loadMiniSeriesWebEvidence, miniSeriesPublicBriefCandidate, miniSeriesResearchCandidates, shouldSearchMiniSeriesPublicTopic } from "./miniSeriesResearch.js";
import { fetchBlogRssItems, fetchBlogRssOriginItems } from "./blogRssFeed.js";
import { fetchPodcastPromoEpisode } from "./podcastRssFeed.js";
import { resolvePodcastPromoDestination } from "../../podcast-growth/campaignLinks.js";
import { getLaneHistory, getWeeklyTopicLedger, recordLaneSchedule, getQuizHistory, recordQuizSchedule, claimScheduleSlot, resetScheduleSlotClaim, completeScheduleSlot,
   releaseScheduleSlot, clearScheduleSlotClaim, isRecentSpotlightPerson, getRecentSpotlightPeople, recordSpotlightPerson, hasRecentSocialSource, recordUsedSocialSource } from "./state.js";
import { resolveProfile, inspectZernioTargeting, listPosts, getPost, createPost, deletePost, getZernioApiKey } from "./zernioClient.js";
import { assessZernioPostTargets } from "./postReceipts.js";
import getSponsor from "../../script/utils/getSponsor.js";
import { resolveFeaturedEbook } from "./ebookCatalogue.js";
import { runPhase5OrganicGrowthGate } from "../../content-quality/phase5OrganicGrowthGates.js";
import { repairZernioPostForReviewCouncil, runReviewCouncilGate } from "../../content-quality/reviewCouncil.js";
import { ANTI_HYPE_HEDGING_PHRASES, BANNED_PROMO_PATTERNS, ENGAGEMENT_BAIT_PATTERNS, GENERIC_HASHTAGS, INFLATED_EBOOK_CLAIM_PATTERNS, MOTIVATIONAL_HASHTAGS,
   MOTIVATIONAL_TONE_PATTERNS, findAmericanSpellings, findGenericAbstractionBreaches, findPatternBreaches } from "../../content-quality/brandLexicon.js";
import { buildIntentHash, completeEditorialReservation, hasRecentAudienceIntent, recordEditorialEvent, releaseEditorialReservation, reserveEditorialSource } from "../../social/editorialLedger.js";
import { emitQaEvent } from "../../shared/utils/qaEvents.js";
import { createSocialArtwork } from "../../artwork/createSocialArtwork.js";
import { createQuizArtwork } from "../../artwork/createQuizArtwork.js";
import { analyseTopicFidelity, jaccardTopicSimilarity, selectSourcesByUrls, topicTokens } from "../../content-quality/topicFidelity.js";
import {
  claimPendingEditorialBriefs,
  editorialBriefFingerprint,
  editorialBriefIds,
  editorialBriefPromptContext,
  editorialBriefPublicSearchQuery,
  editorialBriefTopicSeed,
  finaliseEditorialBriefsAfterPublication,
  markEditorialBriefsReconciliationRequired,
  releaseEditorialBriefClaims,
} from "../../comms-hub/contentAutomationQueue.js";

import { booleanValue, compactText, contentHash, delay, ensureHashtags, ensureQuizAnswerMarker, escapeRegExp, extractHashtags, extractJsonCandidate, findPlainPhraseBreaches,
   isTruthyOption, isWithinDuplicateWindow, normaliseSimple, parseJsonObject, parseScheduleTime, positiveInteger, queuedItemAccountIds, retrySummaryFromError,
      retryWarningFromError, safeErrorMessage, safeModelPreview, statusCodeFromError, wordCount } from "./socialSchedulerPrimitives.js";


const ZERNIO_DAILY_MAX_TOKENS = Math.max(1200, Number(process.env.ZERNIO_DAILY_MAX_TOKENS || 1400));
const ZERNIO_QUIZ_MAX_TOKENS = Math.max(1800, Number(process.env.ZERNIO_QUIZ_MAX_TOKENS || 2200));
const ZERNIO_MINI_SERIES_RESEARCH_MAX_TOKENS = Math.max(1600, Number(process.env.ZERNIO_MINI_SERIES_RESEARCH_MAX_TOKENS || 2200));
const ZERNIO_MINI_SERIES_THEME_MAX_TOKENS = Math.max(1800, Number(process.env.ZERNIO_MINI_SERIES_THEME_MAX_TOKENS || 2600));
const ZERNIO_MINI_SERIES_POST_MAX_TOKENS = Math.max(1200, Number(process.env.ZERNIO_MINI_SERIES_POST_MAX_TOKENS || 1600));
const ZERNIO_PODCAST_PROMO_MAX_TOKENS = Math.max(1200, Number(process.env.ZERNIO_PODCAST_PROMO_MAX_TOKENS || 1600));
const ZERNIO_EBOOK_MAX_TOKENS = Math.max(1200, Number(process.env.ZERNIO_EBOOK_MAX_TOKENS || 1600));


const VERIFIED_QUOTES = Object.freeze(JSON.parse(readFileSync(new URL("../data/verified-quotes.json", import.meta.url), "utf8")));

function validateVerifiedQuotes(quotes = []) {
  const missing = quotes
    .filter((item) => !item?.quote || !item?.author || !(item?.sourceUrl || item?.sourceTitle || item?.sourceNote))
    .map((item) => item?.id || item?.author || "unknown");
  if (missing.length) {
    const err = new Error(`Verified quote ledger entries missing provenance fields: ${missing.join(", ")}`);
    err.statusCode = 500;
    throw err;
  }
}

validateVerifiedQuotes(VERIFIED_QUOTES);

function stableIndex(value = "", length = 1) {
  const total = Math.max(1, Number(length) || 1);
  let hash = 0;
  for (const char of String(value || "")) {
    hash = ((hash * 31) + char.charCodeAt(0)) >>> 0;
  }
  return hash % total;
}

function selectVerifiedQuote(publishDate = "") {
  return VERIFIED_QUOTES[stableIndex(publishDate, VERIFIED_QUOTES.length)] || VERIFIED_QUOTES[0];
}

function resolveVerifiedBuildContext(options = {}) {
  const raw = options.buildContext ?? process.env.ZERNIO_FRIDAY_BUILD_CONTEXT ?? "";
  const warnings = [];
  if (!String(raw || "").trim()) return { text: "", warnings };

  let parsed = null;
  if (typeof raw === "object" && raw !== null) {
    parsed = raw;
  } else {
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      parsed = null;
    }
  }

  if (!parsed) {
    warnings.push("Friday build context is plain text. Prefer JSON with text, source, date, and ttlDays so stale first-person detail can be rejected.");
    return { text: String(raw || "").trim(), warnings };
  }

  const text = String(parsed.text || parsed.summary || parsed.context || "").trim();
  const source = String(parsed.source || parsed.sourceUrl || parsed.commit || parsed.deployment || "").trim();
  const dateValue = parsed.date || parsed.createdAt || parsed.updatedAt || parsed.deployedAt;
  const ttlDays = Math.max(1, Number(parsed.ttlDays || process.env.ZERNIO_FRIDAY_BUILD_CONTEXT_TTL_DAYS || 14));
  const dateMs = Date.parse(dateValue || "");

  if (!text) return { text: "", warnings: ["Friday build context JSON did not include a text/summary/context field."] };
  if (!source) warnings.push("Friday build context JSON has no source field. Treating it as lower-trust context.");
  if (!Number.isFinite(dateMs)) warnings.push("Friday build context JSON has no valid date. Treating it as lower-trust context.");
  if (Number.isFinite(dateMs) && Date.now() - dateMs > ttlDays * 86400000) {
    return {
      text: "",
      warnings: [`Friday build context is older than ${ttlDays} days, so first-person specifics were disabled.`],
    };
  }

  return { text, warnings };
}





function imageUrlHostWarning(imageUrl = "") {
  const raw = String(imageUrl || "").trim();
  if (!raw) return [];
  const allowedHosts = String(process.env.ZERNIO_CANONICAL_IMAGE_HOSTS || "images.jonathan-harris.online")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return allowedHosts.length && !allowedHosts.includes(host)
      ? [`Image URL host '${host}' is outside the configured canonical image host list.`]
      : [];
  } catch {
    return ["Image URL is not a valid absolute URL."];
  }
}

function scoreFromGate(defects = [], warnings = []) {
  return Math.max(0, 100 - defects.length * 18 - warnings.length * 5);
}

function buildGateError(gate, label = "Zernio social gate") {
  const err = new Error(`${label} blocked by ${gate.defects.length} hard defect(s) (advisory quality score ${gate.score}/86): ${gate.defects.join(" | ")}`);
  err.statusCode = 422;
  err.zernioSocialGate = gate;
  return err;
}

function detectSpotlightPerson(post = {}) {
  const supplied = compactText(post.spotlightPerson || "");
  if (supplied) return supplied;
  const text = `${post.topic || ""} ${post.title || ""}`.trim();
  const candidate = text.match(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3}\b/)?.[0];
  return candidate || String(post.topic || "").replace(/^(spotlight|profile|figure):?\s*/i, "").trim();
}


function quoteWordSet(value = "") {
  return new Set(
    normaliseSimple(value)
      .split(/\s+/)
      .filter((word) => word.length > 2)
  );
}

function quoteSimilarity(candidate = "", quote = "") {
  const quoteWords = quoteWordSet(quote);
  const candidateWords = quoteWordSet(candidate);
  if (!quoteWords.size || !candidateWords.size) return 0;

  let overlap = 0;
  for (const word of quoteWords) {
    if (candidateWords.has(word)) overlap += 1;
  }
  return overlap / quoteWords.size;
}

function ensureMondayVerifiedQuote(post = {}, verifiedQuote = null) {
  if (!verifiedQuote?.quote || !verifiedQuote?.author) return post;

  const exactLine = `"${verifiedQuote.quote}" — ${verifiedQuote.author}`;
  const quoteNormalised = normaliseSimple(verifiedQuote.quote);
  const authorNormalised = normaliseSimple(verifiedQuote.author);
  const rawContent = compactText(post.content || "");

  const blocks = rawContent
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);

  const bodyBlocks = blocks.filter((block) => {
    const normalised = normaliseSimple(block);
    const hasAuthor = authorNormalised && normalised.includes(authorNormalised);
    const exactQuote = quoteNormalised && normalised.includes(quoteNormalised);
    const likelyQuoteVariant = quoteSimilarity(block, verifiedQuote.quote) >= 0.72;
    return !(exactQuote || (hasAuthor && likelyQuoteVariant));
  });

  const body = bodyBlocks.join("\n\n").trim();
  return {
    ...post,
    content: `${exactLine}${body ? `\n\n${body}` : ""}`,
  };
}

function looksLikePersonName(value = "") {
  const text = compactText(value);
  if (!text || text.length > 80) return false;
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 5) return false;
  if (new RegExp("\\b(ai|artificial|intelligence|identity|lifecycle|management|system|systems|model|models|network|networks|learning|ethics|policy|governance|technology|tech|\
future|history)\\b", "i").test(text)) return false;
  return words.every((word) => /^[A-Z][A-Za-z'’.-]*$/.test(word));
}

function addDailyLaneAlignmentChecks({ laneKey = "", post = {}, defects = [] } = {}) {
  const content = compactText(post.content || "");
  if (!content) return defects;

  const declaredTopic = compactText([post.topic, post.title].filter(Boolean).join(" "));
  if (topicTokens(declaredTopic).length >= 2) {
    const alignment = analyseTopicFidelity({
      generated: content,
      sources: [{ title: declaredTopic }],
      requiredTopic: declaredTopic,
      minSourceHits: 1,
      minTopicRatio: 0.25,
      minScore: 42,
    });
    if (!alignment.ok) defects.push(`Post copy is not clearly aligned with its declared title/topic (${alignment.score}/100).`);
  }

  if (laneKey === "tuesday" && !new RegExp("\\b(model|models|token|tokens|transformer|embedding|embeddings|inference|training|neural|algorithm|machine learning|context window|\
prompt|agent|agents|vector|retrieval|RAG|computer vision|classification|fine[- ]?tun|quantis|reasoning)\\b", "i").test(content)) {
    defects.push("Tuesday post drifted away from explaining a concrete AI, machine-learning, or computing concept.");
  }

  if (laneKey === "wednesday" && !/\b(writer|writers|author|authors|draft|drafting|edit|editing|outline|research|story|stories|content|repurpos|manuscript)\b/i.test(content)) {
    defects.push("Wednesday post drifted away from practical work for writers, authors, or content creators.");
  }

  if (laneKey === "thursday") {
    const hasSector = new RegExp("\\b(bank|banking|finance|financial|healthcare|hospital|clinical|retail|manufactur|factory|legal|law firm|insurance|logistics|supply chain|\
education|school|university|energy|utility|agriculture|media|telecom|public sector|government|cybersecurity|security operations)\\b", "i").test(content);
    const hasTask = new RegExp("\\b(triage|forecast|document|quality check|routing|fraud|admin|review|detect|classification|schedule|maintenance|inspection|claims|diagnos|\
inventory|support|monitor|analyse|analysis|search|summaris|extract)\\b", "i").test(content);
    if (!hasSector || !hasTask) defects.push("Thursday post must name a believable industry and one concrete task where AI helps.");
  }

  if (laneKey === "friday") {
    const hasOperationalSubject = new RegExp("\\b(system|service|workflow|pipeline|routing|monitor|retry|failure|recovery|queue|storage|database|deployment|infrastructure|\
provider|integration|validation|quality gate|fallback|cost|latency|reliability|automation)\\b", "i").test(content);
    const hasConsequenceOrAction = new RegExp("\\b(fail|break|drop|delay|recover|retry|route|store|verify|inspect|replace|block|quarantine|measure|reduce|prevent|improve|\
simplif|trade[- ]?off|because|therefore|means)\\b", "i").test(content);
    if (!hasOperationalSubject || !hasConsequenceOrAction) {
      defects.push("Friday post must explain one concrete AI system or operational lesson with a visible action, failure mode, consequence or recovery step.");
    }
  }

  if (laneKey === "saturday") {
    if (!/\b(ethic|policy|risk|fairness|bias|privacy|accountability|governance|consent|safety|rights|responsib|trade[- ]?off)\b/i.test(content)) {
      defects.push("Saturday post drifted away from a clear AI ethics or policy tension.");
    }
    if (!/[?]/.test(content) || !/\b(what do you think|where would you draw|how should|should we|which matters more|what would you accept|where is the line|why)\b/i.test(content)) {
      defects.push("Saturday post needs one direct, open debate question that invites readers to explain their reasoning.");
    }
    if (!/\b(but|while|yet|on the other hand|trade[- ]?off|case for|case against|benefit|risk|argument|tension)\b/i.test(content)) {
      defects.push("Saturday post should show a genuine two-sided tension before asking for debate.");
    }
    if (/\b(agree or disagree|comment yes|comment no|drop a yes|drop a no|tag someone|share if|like if)\b/i.test(content)) {
      defects.push("Saturday debate prompt uses shallow engagement bait instead of inviting a reasoned discussion.");
    }
  }

  if (laneKey === "sunday") {
    const person = compactText(post.spotlightPerson || "");
    if (!looksLikePersonName(person)) {
      defects.push("Sunday spotlight must identify a real-looking canonical person name in spotlightPerson; concepts and topic labels are not valid people.");
    } else if (!normaliseSimple(content).includes(normaliseSimple(person))) {
      defects.push("Sunday spotlight content must name the supplied spotlightPerson.");
    }
    if (person && isRecentSpotlightPerson(person)) {
      defects.push(`Sunday spotlight repetition guard blocked recent person: ${person}. Choose a different person.`);
    }
    if (!/\b(created|developed|introduced|pioneered|invented|founded|research|researcher|work|contribution|contributed|known for|helped build|designed|proposed|published)\b/i.test(content)) {
      defects.push("Sunday spotlight must explain the person's concrete contribution, not merely discuss an AI topic.");
    }
  }

  return defects;
}

export function runZernioSocialGate({ contentType = "zernio-social", laneKey = "", post = {}, verifiedQuote = null, buildContext = "" } = {}) {
  const defects = [];
  const warnings = [];
  const dailyAdvisoryStyle = contentType.startsWith("zernio-daily-") || contentType === "zernio-ebook-conversion";
  const addStyleFinding = (message) => (dailyAdvisoryStyle ? warnings : defects).push(message);
  const text = compactText([post.title, post.topic, post.content, post.firstComment].filter(Boolean).join("\n"));
  const content = compactText(post.content || "");
  const styleText = laneKey === "monday" && verifiedQuote?.quote
    ? text.replace(verifiedQuote.quote, "").replace(verifiedQuote.author || "", "")
    : text;
  const hashtags = extractHashtags(content);
  const words = wordCount(content);

  if (!content) defects.push("Post content is empty.");
  if (hashtags.length > 3) addStyleFinding("Post has more than three hashtags; consider trimming for a cleaner caption.");
  const genericTags = hashtags.filter((tag) => GENERIC_HASHTAGS.includes(String(tag).toLowerCase()));
  if (genericTags.length > 1) warnings.push("Post uses more than one generic hashtag; keep premium channels tidy.");
  const motivationalTags = hashtags.filter((tag) => MOTIVATIONAL_HASHTAGS.includes(String(tag).toLowerCase()));
  if (motivationalTags.length) addStyleFinding(`Motivational hashtag(s) may not fit the brand: ${motivationalTags.join(", ")}`);
  for (const phrase of findPlainPhraseBreaches(styleText, ANTI_HYPE_HEDGING_PHRASES)) {
    addStyleFinding(`Generic hedging phrase detected: ${phrase}`);
  }
  for (const breach of findPatternBreaches(styleText, MOTIVATIONAL_TONE_PATTERNS)) {
    addStyleFinding(`Motivational tone drift: ${breach}`);
  }
  if (/```|\*\*|^\s*[-*]\s+/m.test(content)) addStyleFinding("Post contains markdown or bullet formatting; plain social copy is preferred.");
  if (/\p{Extended_Pictographic}/u.test(content)) addStyleFinding("Post contains emoji; the established brand style generally avoids them.");

  for (const breach of findPatternBreaches(styleText, BANNED_PROMO_PATTERNS)) {
    defects.push(`Brand tone breach: ${breach}`);
  }
  for (const term of findGenericAbstractionBreaches(styleText)) {
    addStyleFinding(
      `Generic abstraction phrase detected: "${term}". Replace with a concrete effect (what specifically changes: who/what/impact).`
    );
  }
  for (const { american, british } of findAmericanSpellings(styleText)) {
    addStyleFinding(`British English drift: use ${british} instead of ${american}`);
  }

  const baitCheckText = content.replace(/Comment your answer below\.?/gi, "");
  for (const breach of findPatternBreaches(baitCheckText, ENGAGEMENT_BAIT_PATTERNS)) {
    defects.push(`Engagement bait detected: ${breach}`);
  }

  if (/quiz-question/i.test(contentType)) {
    if (!/A\)/.test(content) || !/B\)/.test(content) || !/C\)/.test(content) || !/D\)/.test(content)) {
      defects.push("Quiz question must include A), B), C), and D) options.");
    }
    if (content.split("\n").some((line) => line.length > 140)) warnings.push("Quiz contains a long line that may be weak on static-image layouts.");
    if (words > 90) warnings.push("Quiz post is long for a static-image quiz card.");
  } else if (/quiz-answer/i.test(contentType)) {
    if (!/^Quiz Answer!/i.test(content)) defects.push("Quiz answer must start with the answer marker.");
    if (words > 80) warnings.push("Quiz answer is long for a static-image answer card.");
  } else {
    if (content.length > ZERNIO_POST_MAX_CHARACTERS) {
      defects.push(`Zernio post exceeds the ${ZERNIO_POST_MAX_CHARACTERS}-character publication ceiling.`);
    } else if (words > 220) {
      warnings.push("Zernio post is unusually long; keep the extra space only when it adds real editorial value.");
    }
  }

  if (laneKey === "monday") {
    const quote = verifiedQuote?.quote || "";
    const author = verifiedQuote?.author || "";
    if (!quote || !author) defects.push("Monday post requires a verified quote source.");
    if (quote && !normaliseSimple(content).includes(normaliseSimple(quote))) defects.push("Monday post does not include the exact verified quote.");
    if (author && !normaliseSimple(content).includes(normaliseSimple(author))) defects.push("Monday post does not include the verified quote author.");

    const quoteOccurrences = quote
      ? normaliseSimple(content).split(normaliseSimple(quote)).length - 1
      : 0;
    if (quoteOccurrences > 1) defects.push("Monday post repeats the verified quote; it must appear once only.");

    const commentary = content
      .split(/\n{2,}/)
      .filter((block) => quoteSimilarity(block, quote) < 0.72)
      .join(" ")
      .replace(/(^|\s)#[A-Za-z0-9_]+/g, " ")
      .trim();

    if (wordCount(commentary) < 22) {
      addStyleFinding("Monday commentary is too thin for the preferred style; consider adding an expert implication, tension, consequence, or judgement after the quote.");
    }

    if (/\b(this (?:is|isn't) (?:about|just about)|the key is|what matters is|the future of|shifting the frontier|genuinely useful outcomes|new possibilities)\b/i.test(commentary)) {
      addStyleFinding("Monday commentary may read as generic explanation; consider adding a more specific expert observation.");
    }
  }

  if (laneKey === "friday" && !String(buildContext || "").trim()) {
    if (/\b(I|I've|I'm|my|we|we've|we're|our)\b/i.test(content)) {
      defects.push("Friday post has first-person specifics without verified build context.");
    }
    if (/\bbug|metric|deployed|deployment|failed|fixed|shipped|Koyeb|R2|Hookdeck|API|endpoint|workflow tweak\b/i.test(content)) {
      defects.push("Friday post claims specific build work without verified build context.");
    }
  }

  addDailyLaneAlignmentChecks({ laneKey, post, defects });

  if (/ebook/i.test(contentType)) {
    for (const breach of findPatternBreaches(content, INFLATED_EBOOK_CLAIM_PATTERNS)) {
      defects.push(`Inflated ebook claim detected: ${breach}`);
    }
  }

  const score = scoreFromGate(defects, warnings);
  if (defects.length || warnings.length) {
    emitQaEvent({
      source: `scheduler.gate.${laneKey || contentType}`,
      type: defects.length ? "gate_defects" : "gate_advisories",
      severity: defects.length ? (score < 86 ? "medium" : "low") : "low",
      message: `${defects.length} blocking defect(s) and ${warnings.length} advisory finding(s) in ${contentType} gate`,
      detail: { defects, warnings, score, laneKey, contentType },
    });
  }

  return {
    // Scores and style findings are retained for reporting. Explicit defects
    // block publication; warning volume alone does not.
    ok: defects.length === 0,
    score,
    // Retained for audit comparisons; style score alone no longer blocks daily scheduling.
    threshold: 86,
    contentType,
    laneKey,
    defects,
    warnings,
    checkedAt: new Date().toISOString(),
  };
}

function addExternalGateDefects(gate = {}, extraDefects = [], extraWarnings = []) {
  const defects = [...new Set([...(gate.defects || []), ...extraDefects].filter(Boolean))];
  const warnings = [...new Set([...(gate.warnings || []), ...extraWarnings].filter(Boolean))];
  const score = scoreFromGate(defects, warnings);
  // Preserve the historical threshold as audit metadata; hard defects alone block.
  return { ...gate, defects, warnings, score, threshold: Number(gate.threshold || 86), ok: defects.length === 0 };
}

export function buildZernioSemanticRepairPrompt({ laneKey = "", post = {}, gate = {}, attempt = 1, semanticContext = {} } = {}) {
  const lane = LANE_CONFIG[laneKey] || { label: laneKey || "social post" };
  const defects = Array.isArray(gate?.defects) ? gate.defects : [];
  const saturdayRules = laneKey === "saturday"
    ? [
        "The repaired content must centre on one explicit AI ethics, governance, rights, privacy, safety, accountability, bias, consent or policy trade-off.",
        "State the strongest credible case on both sides before Jonathan's measured view.",
        "End with one direct open question asking where the reader would draw the line and why.",
        "Artwork must be a source-specific scene, not an infographic, dashboard, diagram or generic racks of servers.",
      ]
    : [];
  const ebookRules = semanticContext.featuredBook ? [
    "Use only the verified catalogue evidence below. Choose one concrete takeaway supported by it.",
    "Use the same specific subject phrase naturally in the title, topic, and first sentence of the copy. Do not repeat a generic slogan.",
    "Do not invent book content, reviews or claims. Preserve the verified book identity and link.",
  ] : [];
  const sundayRules = laneKey === "sunday"
    ? [
        "Supply a canonical human spotlightPerson and name their concrete contribution in the content.",
        ...(defects.some((defect) => /repetition guard blocked recent person/i.test(defect))
          ? ["Choose a different person from the current post. Rewrite the title, topic and content to match that person's real contribution. " +
             "Do not invent facts or reuse the previous person's contribution."]
          : []),
      ]
    : [];

  return {
    system: [
      "You are repairing one Zernio social post that failed a deterministic production gate.",
      "Repair only the failed editorial components while preserving accurate facts, source meaning, British English and Jonathan Harris's direct, sceptical voice.",
      "Return valid JSON only with string keys title, topic, content, firstComment, spotlightPerson and an array of exact sourceUrls from the supplied evidence.",
      "No markdown fences, notes, hashtags or extra keys.",
      ...saturdayRules,
      ...sundayRules,
      ...ebookRules,
    ].join("\n"),
    user: [
      `Lane: ${lane.label} (${laneKey})`,
      `Repair attempt: ${attempt}`,
      `Failed checks: ${defects.join(" | ")}`,
      laneKey === "sunday" && semanticContext.recentSpotlightPeople?.length
        ? `Recently featured people to avoid: ${semanticContext.recentSpotlightPeople.join(", ")}` : "",
      semanticContext.featuredBook ? `Verified catalogue evidence: ${JSON.stringify(semanticContext.featuredBook)}` : "",
      semanticContext.requiredTopic ? `Required topic/angle: ${semanticContext.requiredTopic}` : "",
      Array.isArray(semanticContext.sources) && semanticContext.sources.length
        ? `Source evidence (use only this): ${JSON.stringify(semanticContext.sources.slice(0, 6).map((source) => ({ title: source.title || "", summary: source.summary ||
           source.rewritten || "", link: source.link || "" })))}`
        : "",
      "Current post:",
      JSON.stringify({
        title: post.title || "",
        topic: post.topic || "",
        content: stripHashtags(post.content || ""),
        firstComment: post.firstComment || "",
        spotlightPerson: post.spotlightPerson || "",
        sourceUrls: Array.isArray(post.sourceUrls) ? post.sourceUrls : [],
      }),
      `Keep content below ${ZERNIO_POST_MAX_CHARACTERS} characters.`,
      "Return the complete repaired object now.",
    ].filter(Boolean).join("\n"),
  };
}

function gateNeedsSemanticRepair(gate = {}) {
  return (gate.defects || []).some((defect) => new RegExp("drifted|aligned|topical|fidelity|source-topic|tension|debate question|two-sided|contribution|person name|concrete|\
industry|task where AI helps|first-person|reader prompt|repetition guard blocked recent person", "i").test(String(defect)));
}

async function repairZernioPostWithSemanticModel(candidate, { laneKey = "", gate = {}, attempt = 1, semanticContext = {} } = {}) {
  if (!laneKey || !gateNeedsSemanticRepair(gate)) return candidate;
  const prompt = buildZernioSemanticRepairPrompt({ laneKey, post: candidate, gate, attempt, semanticContext });
  const raw = await resilientRequest("targetedRepair", {
    sessionId: `ZERNIO-${laneKey.toUpperCase()}-GATE-REPAIR-${attempt}-${Date.now()}`,
    messages: [
      { role: "system", content: prompt.system },
      { role: "user", content: prompt.user },
    ],
    max_tokens: 1300,
    temperature: 0.2,
    reasoning: { effort: "minimal" },
  });
  const parsed = parseJsonObject(raw, `${laneKey} semantic gate repair`);
  return {
    ...candidate,
    title: compactText(parsed.title || candidate.title || "").slice(0, 80),
    topic: compactText(parsed.topic || candidate.topic || "").slice(0, 120),
    content: stripHashtags(parsed.content || candidate.content || ""),
    firstComment: stripHashtags(parsed.firstComment || candidate.firstComment || ""),
    spotlightPerson: compactText(parsed.spotlightPerson || candidate.spotlightPerson || ""),
    sourceUrls: Array.isArray(parsed.sourceUrls)
      ? parsed.sourceUrls.map((url) => String(url || "").trim()).filter(Boolean).slice(0, 4)
      : (Array.isArray(candidate.sourceUrls) ? candidate.sourceUrls : []),
  };
}

async function reviewZernioGateOrThrow({ councilKey = "zernio-social-copy", gate, post, contentType, laneKey = "", featuredBook = null, verifiedQuote = null, label =
   "Zernio social gate", validate, semanticContext = {} }) {
  const review = await runReviewCouncilGate({
    councilKey,
    gate,
    artifact: post,
    contentType,
    repairArtifact: async (candidate, reviewContext = {}) => {
      let repaired = repairZernioPostForReviewCouncil(candidate, { contentType, featuredBook });
      repaired = await repairZernioPostWithSemanticModel(repaired, {
        laneKey,
        gate: reviewContext.gate || gate,
        attempt: reviewContext.attempt || 1,
        semanticContext,
      });
      return laneKey === "monday" ? ensureMondayVerifiedQuote(repaired, verifiedQuote) : repaired;
    },
    validate: (candidate) => validate
      ? validate(candidate)
      : runZernioSocialGate({ contentType, laneKey, post: candidate }),
    logger: warn,
  });

  if (review.ok) return { post: review.artifact, gate: review.gate, reviewCouncil: review.reviewCouncil };
  throw buildGateError(review.gate, label);
}

async function reviewPhase5GateOrThrow({ gate, post, featuredBook, dayKey, label = "Phase 5 ebook conversion gate" }) {
  const review = await runReviewCouncilGate({
    councilKey: "zernio-ebook-conversion",
    gate,
    artifact: post,
    contentType: "zernio-ebook-conversion",
    repairArtifact: (candidate) => repairZernioPostForReviewCouncil(candidate, { contentType: "zernio-ebook-conversion", featuredBook }),
    validate: (candidate) => runPhase5OrganicGrowthGate({
      contentType: "ebook-conversion-social-post",
      generated: candidate,
      featuredBook,
      day: dayKey,
      platforms: ["facebook", "instagram", "tiktok"],
    }),
    logger: warn,
  });

  if (review.ok) return { post: review.artifact, gate: review.gate, reviewCouncil: review.reviewCouncil };
  const err = new Error(`${label} failed after council review (advisory quality score ${review.gate.score}/88): ${review.gate.defects.join(" | ")}`);
  err.statusCode = 422;
  err.phase5Gate = review.gate;
  throw err;
}




function isJsonModelError(error) {
  return Number(error?.statusCode) === 502 && /Invalid .* JSON from model/i.test(String(error?.message || ""));
}

async function requestStructuredZernioJson({ routeName, sessionId, prompt, label, normalise, maxTokens, temperature }) {
  const messages = [
    { role: "system", content: prompt.system },
    { role: "user", content: prompt.user },
  ];

  const raw = await resilientRequest(routeName, {
    sessionId,
    messages,
    max_tokens: maxTokens,
    temperature,
  });

  try {
    return normalise(raw);
  } catch (err) {
    if (!isJsonModelError(err)) throw err;

    warn("zernio.model.json.invalid.retry", {
      sessionId,
      label,
      error: err.message,
      rawPreview: safeModelPreview(raw),
    });

    const retryRaw = await resilientRequest(routeName, {
      sessionId: `${sessionId}-JSON-RETRY`,
      messages: [
        ...messages,
        {
          role: "assistant",
          content: safeModelPreview(raw, 900) || "The previous response was empty or truncated.",
        },
        {
          role: "user",
          content: [
            "The previous response was invalid or truncated JSON.",
            "Return exactly one complete JSON object now.",
            "Use the exact required keys only.",
            "Every value must be a plain string.",
            "No markdown fences, no notes, no labels outside the JSON.",
          ].join("\n"),
        },
      ],
      max_tokens: maxTokens + 700,
      temperature: 0.2,
      maxRetries: 0,
    });

    return normalise(retryRaw);
  }
}








// Zernio's publishing API exposes scheduled and published posts at GET
// /v1/posts. Keep this guard on that resource rather than /v1/analytics so a
// publishing-only API key is sufficient to create a post. The state.js
// slot-claim ledger remains the primary same-run and cross-run guard.
async function getQueuedPosts(apiKey) {
  const output = [];
  const now = new Date();
  const windowStart = new Date(now.getTime() - 14 * 86400000);
  const windowEnd = new Date(now.getTime() + 14 * 86400000);
  const isoDate = (date) => date.toISOString().slice(0, 10);

  for (let page = 1; page <= ZERNIO_QUEUE_GUARD_LOOKBACK_PAGES; page += 1) {
    const result = await listPosts(
      { dateFrom: isoDate(windowStart), dateTo: isoDate(windowEnd), page, limit: 50 },
      apiKey
    );
    const rows = Array.isArray(result?.posts) ? result.posts : Array.isArray(result?.data) ? result.data : [];
    output.push(...rows.filter((row) => row?.status === "scheduled" || row?.status === "published"));
    if (rows.length < 50) break;
  }
  return output;
}




function hasLikelyDuplicate(queuedPosts, { scheduledDateTime, targetAccountIds = [], imageUrl, content, allowCrosspost = false, windowHours, laneKey = "", contentType = "" } = {}) {
  const expectedHash = content ? contentHash(content) : "";
  const wantedAccountIds = new Set((targetAccountIds || []).map((id) => String(id || "")).filter(Boolean));
  // Configurable duplicate window: per-call `windowHours` override takes
  // precedence, otherwise falls back to ZERNIO_CROSSPOST_DEDUPE_HOURS
  // (see config/thresholds.js). OB-001 / BSC-OB-002.
  const crosspostWindowHours = Math.max(1, Number(windowHours || ZERNIO_CROSSPOST_DEDUPE_HOURS || 48));
  const match = (Array.isArray(queuedPosts) ? queuedPosts : []).find((item) => {
    const itemDateTime = item?.scheduledFor || item?.publishedAt || "";
    const sameTime = String(itemDateTime || "").startsWith(scheduledDateTime);
    const itemAccountIds = queuedItemAccountIds(item);
    const sameAccounts = wantedAccountIds.size > 0 && [...itemAccountIds].some((id) => wantedAccountIds.has(id));
    const queuedContent = item?.content || "";
    const sameContent = expectedHash && queuedContent ? contentHash(queuedContent) === expectedHash : false;
    if (!allowCrosspost && sameContent && isWithinDuplicateWindow(itemDateTime, scheduledDateTime, crosspostWindowHours)) return true;
    return sameTime && sameAccounts && sameContent;
  });

  if (match) {
    emitQaEvent({
      source: `scheduler.dedupe.${laneKey || contentType || "unknown"}`,
      type: allowCrosspost ? "duplicate_allowed_by_override" : "duplicate_blocked",
      severity: allowCrosspost ? "info" : "medium",
      message: allowCrosspost
        ? "Identical content scheduled to another slot; allowDuplicate override permitted it."
        : "Blocked scheduling identical content hash within the dedupe window.",
      detail: { scheduledDateTime, windowHours: crosspostWindowHours, contentHash: expectedHash },
    });
  }

  return match || null;
}


function isEffectiveDryRun({ dryRun }) {
  return Boolean(dryRun || ZERNIO_DEFAULT_DRY_RUN);
}

function…28709 tokens truncated…le(episode.title))) {
    const err = new Error("Podcast advert must name the actual published episode, not a speculative upcoming title.");
    err.statusCode = 422;
    throw err;
  }
  let podcastArtworkWarning = "";

  const gate = runZernioSocialGate({ contentType: "zernio-podcast-promo", laneKey: "podcast-thursday-promo", post });
  if (gate.defects?.length) {
    const err = new Error(`Thursday podcast promotion failed brand gate: ${gate.defects.join(" | ")}`);
    err.statusCode = 422;
    emitQaEvent({ source: "scheduler.gate.podcast-thursday-promo", type: "podcast_promo_brand_gate_failed", severity: "high", message: err.message, detail: { publishDate,
       episodeTitle: episode.title } });
    throw err;
  }

  if (!post.imageUrl) {
    const artworkBrief = buildPodcastPromoArtworkBrief({ episode, generatedPrompt: generated.imagePrompt });
    if (artworkBrief.rejectedGeneratedPrompt) {
      info("zernio.podcast_promo.image_prompt.rejected", {
        sessionId,
        reason: "rural-or-generic-directional-metaphor",
        generatedPrompt: generated.imagePrompt,
      });
    }
    const artwork = await createSocialArtwork({
      sessionId,
      lane: "podcast-thursday-promo",
      date: publishDate,
      prompt: [
        artworkBrief.prompt,
        `Episode title for context only, never render it: ${episode.title}.`,
        "The result must read immediately as serious AI, compute, cybersecurity, governance or developer-infrastructure editorial artwork.",
        "No outdoor landscape, countryside, field, forest, mountain, beach, road, path, crossroads, arrow, signpost, direction sign, door or travel metaphor.",
        "Use a single strong technical focal system or environment, cinematic lighting, bold seasonal colour contrast and generous negative space.",
        "No presenter, guest, humanoid robot, android, cyborg, human hands, fingers or close-up anatomy.",
        "ABSOLUTELY NO visible words, letters, numbers, captions, logos, labels, signage, UI text, pseudo-text, typographic shapes or invented magazine mastheads anywhere in the image.",
        "Avoid generic glowing brains, circuit-head silhouettes, floating decorative networks, stock-office scenes and decorative AI wallpaper.",
      ].filter(Boolean).join("\n"),
      fallbackUrl: PODCAST_PROMO_CONFIG.fallbackImageUrl,
      allowFallback: false,
    });
    if (!artwork.ok || !artwork.publicUrl || artwork.fallback || artwork.imageStatus !== "generated") {
      const err = new Error(`Thursday podcast promotion artwork unavailable: ${artwork.error || "no usable image URL returned"}`);
      err.statusCode = 503;
      err.code = "zernio-podcast-artwork-unavailable";
      throw err;
    }
    post.imageUrl = artwork.publicUrl;
    post.imageStatus = artwork.imageStatus || (artwork.fallback ? "fallback" : "generated");
    if (artwork.fallback) {
      podcastArtworkWarning = artwork.warning || "Generated podcast artwork was unavailable; the curated podcast image was used.";
    }
  }

    const scheduling = await scheduleToZernio({ post, scheduledDateTime, profileName, accountId, dryRun, apiKey, laneKey: "podcast-thursday-promo", idempotencySeed: slotClaim.key || "", slotClaim });
    if (scheduling.scheduled) {
      recordEditorialEvent({
        pipeline: "zernio",
        lane: "podcast-thursday-promo",
        audienceIntent: PODCAST_PROMO_CONFIG.audienceIntent,
        angle: episode.title,
        scheduledDateTime,
        text: post.content,
        meta: { contentType: "zernio-podcast-thursday-promo", episodeLink: destination, audioGenerated: false, audioPolicy: "podcast-pipeline-only" },
      });
    }
    if (slotClaim.claimed && (scheduling.scheduled || scheduling.duplicatePrevented)) {
      await completeScheduleSlot(slotClaim, {
        lane: "podcast-thursday-promo",
        scheduledDateTime,
        topic: episode.title,
        title: generated.title,
        duplicatePrevented: Boolean(scheduling.duplicatePrevented),
        scheduleVerification: scheduling.scheduleVerification || null,
      });
    } else {
      await releaseScheduleSlot(slotClaim);
    }
    return {
      ok: true, lane: "podcast-thursday-promo", publishDate, scheduledDateTime,
      scheduled: scheduling.scheduled, dryRun: scheduling.dryRun,
      duplicatePrevented: Boolean(scheduling.duplicatePrevented),
      scheduleVerification: scheduling.scheduleVerification || null, post,
      episode: {
        title: episode.title, pubDate: episode.pubDate, source: episode.source, mode: episode.mode,
        transcriptReferenced: Boolean(episode.transcriptExcerpt),
        previousTranscriptTitle: episode.previousTranscriptTitle || null,
      },
      audioGenerated: false,
      audioPolicy: "All Turing's Torch audio remains in the podcast production pipeline.",
      warnings: [podcastArtworkWarning, ...(scheduling.warnings || [])].filter(Boolean), zernioResponse: scheduling.zernioResponse, targeting: scheduling.targeting || null,
    };
  } catch (error) {
    await releaseScheduleSlot(slotClaim);
    throw error;
  }
}

async function buildAndScheduleEbookWeeklyImpl(options = {}) {
  const weekStartDate = options.weekStartDate || nextWeekdayDateString("monday", DEFAULT_TIMEZONE, new Date());
  const profileName = options.profileName || ZERNIO_PROFILE_NAME_EBOOKS;
  const accountId = normaliseZernioAccountId(options.accountId || getZernioAccountId());
  const warnings = [];

  let sponsor = null;
  if (options.usePodcastFeaturedBook !== false && !options.featuredBook) {
    sponsor = await getSponsor({
      apiUrl: process.env.NODE_ENV === "test" ? options.featuredBookApiUrl : undefined,
      timeout: options.featuredBookTimeoutMs,
    });
    if (sponsor?.source === "fallback") {
      warnings.push("Podcast featured-book API was unavailable or invalid, so the local spreadsheet ebook catalogue rotation was used.");
    }
  }

  const resolved = resolveFeaturedEbook({
    weekStartDate,
    featuredBook: options.featuredBook,
    sponsor,
    cataloguePath: process.env.NODE_ENV === "test" ? options.cataloguePath : undefined,
  });

  const featuredBook = resolved.book;
  warnings.push(...(resolved.warnings || []));
  // Ebooks are the sole exception to the fresh-artwork policy:
  // every ebook promotion must use the actual original book cover.
  // Missing cover art is a publishing failure, not permission to post text-only.
  if (!featuredBook.coverArtUrl || !/^https?:\/\//i.test(String(featuredBook.coverArtUrl))) {
    const err = new Error("The featured ebook has no valid original coverArtUrl; refusing to publish without the actual book cover.");
    err.statusCode = 422;
    err.code = "zernio-ebook-original-cover-required";
    throw err;
  }
  if (!featuredBook.manuscriptUrl) {
    warnings.push("Featured ebook has no manuscriptUrl in the local catalogue.");
  }

  const apiKey = resolveSchedulerApiKey(options);
  const dryRun = Boolean(options.dryRun);
  const posts = {};

  for (const dayConfig of ZERNIO_EBOOK_POST_DAYS) {
    const dayKey = dayConfig.key;
    const publishDate = addDays(weekStartDate, dayConfig.offset);
    let scheduledDateTime = resolveEbookScheduledDateTime(options, dayKey, publishDate);
    const imageUrl = featuredBook.coverArtUrl;
    const slotClaim = await claimZernioSlot({
      scope: `ebooks:${dayKey}`,
      scheduledDateTime,
      profileName,
      accountId,
      imageUrl,
      dryRun,
      apiKey,
      force: options.force,
      sourceIntentHash: buildIntentHash({ audienceIntent: EBOOK_CONFIG.audienceIntent, angle: `${featuredBook.title}:${dayKey}` }),
    });
    scheduledDateTime = slotClaim.scheduledDateTime || scheduledDateTime;

    if (slotClaim.duplicatePrevented) {
      const duplicate = slotDuplicatePostResult({
        publishDate,
        scheduledDateTime,
        dryRun: false,
        profileName,
        reason: slotClaim.reason,
        existing: slotClaim.existing,
      });
      posts[dayKey] = duplicate;
      warnings.push(...duplicate.warnings);
      info("zernio.ebooks.duplicate_prevented", {
        weekStartDate,
        day: dayKey,
        scheduledDateTime,
        slotKey: slotClaim.key,
        reason: slotClaim.reason,
      });
      continue;
    }

    try {
      const prompt = buildEbookPostPrompt({
        day: dayKey,
        publishDate,
        featuredBook,
      });

      const generated = await requestStructuredZernioJson({
        routeName: "zernioEbook",
        sessionId: `ZERNIO-EBOOK-${dayKey.toUpperCase()}-${publishDate}`,
        prompt,
        label: `${dayKey} ebook post`,
        normalise: (raw) => normaliseEbookOutput(raw, featuredBook, dayKey),
        maxTokens: ZERNIO_EBOOK_MAX_TOKENS,
        temperature: dayKey === "saturday" ? 0.65 : 0.55,
      });

      if (!generated.content) {
        const err = new Error(`The ${dayKey} ebook generator returned empty content.`);
        err.statusCode = 502;
        throw err;
      }

      const post = {
        title: generated.title,
        topic: generated.topic,
        firstComment: buildEbookFirstComment(featuredBook),
        imageUrl,
        manuscriptUrl: featuredBook.manuscriptUrl || "",
        content: ensureHashtags(appendEbookLink(generated.content, featuredBook), EBOOK_CONFIG.hashtags),
      };

      let phase5Gate = runPhase5OrganicGrowthGate({
        contentType: "ebook-conversion-social-post",
        generated: post,
        featuredBook,
        day: dayKey,
        platforms: ["facebook", "instagram", "tiktok"],
      });

      if (!phase5Gate.ok) {
        const reviewed = await reviewPhase5GateOrThrow({
          gate: phase5Gate,
          post,
          featuredBook,
          dayKey,
        });
        Object.assign(post, reviewed.post);
        phase5Gate = reviewed.gate;
      }

      let zernioSocialGate = runZernioSocialGate({
        contentType: "zernio-ebook-conversion",
        laneKey: `ebook-${dayKey}`,
        post,
      });
      if (!zernioSocialGate.ok) {
        const reviewed = await reviewZernioGateOrThrow({
          councilKey: "zernio-ebook-conversion",
          gate: zernioSocialGate,
          post,
          contentType: "zernio-ebook-conversion",
          laneKey: `ebook-${dayKey}`,
          featuredBook,
          label: `${dayKey} ebook social gate`,
          semanticContext: { featuredBook: Object.fromEntries(
            ["title", "bookUrl", "summary", "whoThisBookIsFor", "whatThisBookCovers", "whatYouWillLearn", "whyItMatters"]
              .map((key) => [key, compactText(featuredBook[key] || "").slice(0, 800)])
              .filter(([, value]) => value),
          ) },
        });
        Object.assign(post, reviewed.post);
        zernioSocialGate = reviewed.gate;
      }

      // Councils are allowed to rewrite content, so re-assert the one business
      // rule Zernio cannot recover for us: the ebook URL must be in main copy.
      enforceEbookMainPostUrl(post, featuredBook, { dayKey });

      // Editorial review may rewrite post fields; always restore the genuine
      // cover before Zernio sees the post, and never call an image model here.
      post.imageUrl = featuredBook.coverArtUrl;
      post.imageStatus = "original-book-cover";

      const scheduling = await scheduleToZernio({
        post,
        scheduledDateTime,
        profileName,
        accountId,
        dryRun,
        apiKey,
        laneKey: `ebook-${dayKey}`,
        idempotencySeed: slotClaim.key || "", slotClaim,
      });

      posts[dayKey] = {
        publishDate,
        scheduledDateTime,
        scheduled: scheduling.scheduled,
        dryRun: scheduling.dryRun,
        duplicatePrevented: Boolean(scheduling.duplicatePrevented),
        scheduleVerification: scheduling.scheduleVerification || null,
        profile: scheduling.profile,
        warnings: scheduling.warnings || [],
        post,
        zernioResponse: scheduling.zernioResponse,
        targeting: scheduling.targeting || null,
        phase5Gate,
        zernioSocialGate,
      };

      if (scheduling.scheduled) {
        recordLaneSchedule("ebooks-weekly", {
          scheduledDateTime,
          topic: post.topic,
          title: `${featuredBook.title} ${dayKey}`,
          imageUrl: post.imageUrl,
        });
      }

      if (slotClaim.claimed && (scheduling.scheduled || scheduling.duplicatePrevented)) {
        await completeScheduleSlot(slotClaim, {
          lane: "ebooks-weekly",
          day: dayKey,
          scheduledDateTime,
          topic: post.topic,
          title: post.title,
          featuredBookTitle: featuredBook.title,
          duplicatePrevented: Boolean(scheduling.duplicatePrevented),
          scheduleVerification: scheduling.scheduleVerification || null,
        });
      } else {
        await releaseScheduleSlot(slotClaim);
      }

      warnings.push(...(scheduling.warnings || []));
    } catch (error) {
      await releaseScheduleSlot(slotClaim);
      const failedPost = failedEbookPostResult({
        dayKey,
        publishDate,
        scheduledDateTime,
        dryRun,
        profileName,
        error,
      });
      posts[dayKey] = failedPost;
      warnings.push(...failedPost.warnings);
      warn("zernio.ebooks.day.fail", {
        weekStartDate,
        day: dayKey,
        scheduledDateTime,
        statusCode: failedPost.statusCode,
        error: failedPost.error,
      });
    }
  }

  const postValues = Object.values(posts);
  const dryRunResult = postValues.some((item) => item.dryRun);
  const failedDays = Object.entries(posts)
    .filter(([, value]) => value?.failed)
    .map(([day, value]) => ({ day, statusCode: value.statusCode, error: value.error }));
  const hasFailures = failedDays.length > 0;

  info("zernio.ebooks.weekly.complete", {
    weekStartDate,
    featuredBookTitle: featuredBook.title,
    dryRun: dryRunResult,
    ok: !hasFailures,
    failedDays: failedDays.map((item) => item.day),
    contentHashes: Object.fromEntries(Object.entries(posts).map(([day, value]) => [day, contentHash(value.post?.content || "")])),
    imageUrl: featuredBook.coverArtUrl,
    selectionMethod: resolved.selection?.method,
    phase5GateScores: Object.fromEntries(Object.entries(posts).map(([day, value]) => [day, value.phase5Gate?.score ?? null])),
  });

  return {
    ok: !hasFailures,
    partialFailure: hasFailures,
    service: "zernio",
    lane: "ebooks-weekly",
    featuredBookTitle: featuredBook.title,
    featuredBook: {
      title: featuredBook.title,
      bookUrl: featuredBook.bookUrl,
      coverArtUrl: featuredBook.coverArtUrl,
      manuscriptUrl: featuredBook.manuscriptUrl,
      slug: featuredBook.slug,
      source: featuredBook.source,
    },
    selection: resolved.selection,
    dryRun: dryRunResult,
    posts,
    failedDays,
    warnings: [...new Set(warnings.filter(Boolean))],
  };
}

function parseQuizQuestionCard(content = "") {
  const clean = stripHashtags(content);
  const lines = clean.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const optionLines = lines.filter((line) => /^[A-D]\)\s+/i.test(line));

  const options = optionLines.slice(0, 4).map((line) => ({
    letter: line.slice(0, 1).toUpperCase(),
    text: line.replace(/^[A-D]\)\s*/i, "").trim(),
  }));

  const question = lines
    .filter((line) => !/^[A-D]\)\s+/i.test(line))
    .filter((line) => !/^Comment your answer below\.?$/i.test(line))
    .join(" ")
    .trim();

  return { question, options };
}

function parseQuizCorrectAnswer(answerContent = "", options = []) {
  const clean = stripHashtags(answerContent)
    .replace(/^Quiz Answer!\s*/i, "")
    .trim();

  const match = clean.match(/\b([A-D])\)\s*([^.!?\n]+)/i);
  const letter = match?.[1]?.toUpperCase() || "";
  const option = options.find((item) => item.letter === letter);

  const firstSentenceEnd = clean.search(/[.!?](?:\s|$)/);
  const explanation = (firstSentenceEnd >= 0 ? clean.slice(firstSentenceEnd + 1) : clean)
    .replace(/Did you get it right\??/gi, "")
    .trim();

  return {
    letter,
    text: option?.text || compactText(match?.[2] || ""),
    explanation,
  };
}

function buildQuizQuestionArtworkPrompt({ title, topic, question, options } = {}) {
  const optionBlock = options.map(({ letter, text }) => `${letter}) ${text}`).join("\n");
  const quizTopic = compactText(topic || question || "artificial intelligence");

  return [
    "QUESTION CARD.",
    `Quiz topic: ${quizTopic}`,
    `Header text: ${compactText(title || "AI Quiz")}`,
    `Question text: ${compactText(question)}`,
    "Render these four answer choices exactly, each in its own large horizontal panel:",
    optionBlock,
    "Do not highlight, tick, colour-code, enlarge or otherwise reveal which answer is correct.",
    "Give every option equal visual weight.",
    "The background or side illustration must depict one specific, recognisable real-world scene, mechanism, device, workflow or consequence from this exact quiz topic.",
    "Do not use generic AI wallpaper, glowing brains, random circuit patterns, decorative robots or unrelated technology imagery.",
    "Use a small topic-relevant diagram or icon beside each option where it improves recognition.",
    'Footer text: "Comment your answer below."',
    "Keep the design highly readable on a phone and visually energetic enough to encourage comments.",
  ].join("\n");
}

function buildQuizAnswerArtworkPrompt({ title, topic, question, options, correct } = {}) {
  const optionBlock = options.map(({ letter, text }) => `${letter}) ${text}`).join("\n");
  const quizTopic = compactText(topic || question || "artificial intelligence");

  return [
    "ANSWER REVEAL CARD.",
    `Quiz topic: ${quizTopic}`,
    `Small header text: ${compactText(title || "AI Quiz Answer")}`,
    `Question context: ${compactText(question)}`,
    "Keep all four original options visible:",
    optionBlock,
    `Correct answer: ${correct.letter}) ${correct.text}`,
    `Short explanation: ${compactText(correct.explanation).slice(0, 260)}`,
    `Strongly highlight only ${correct.letter}) ${correct.text} with a clear correct-answer treatment.`,
    "Keep the three incorrect options visible but visually quieter.",
    "Place one specific, recognisable real-world scene, mechanism, device, workflow or consequence from this exact quiz topic behind or beside the explanation area.",
    "Do not use generic AI wallpaper, glowing brains, random circuit patterns, decorative robots or unrelated technology imagery.",
    "Keep the topical visual subtle enough that all text remains easy to read.",
    "Do not add extra slogans, invented facts, fake labels or unrelated words.",
    'Footer text: "Did you get it right?"',
  ].join("\n");
}

async function buildAndScheduleQuizSeriesImpl(options = {}) {
  const questionPublishDate = options.questionPublishDate || nextWeekdayDateString("wednesday", DEFAULT_TIMEZONE, new Date());
  const answerPublishDate = options.answerPublishDate || addDays(questionPublishDate, 1);
  let questionDateTime = options.questionScheduledDateTime || toScheduledDateTime(questionPublishDate, QUIZ_CONFIG.questionPublishTime);
  let answerDateTime = options.answerScheduledDateTime || toScheduledDateTime(answerPublishDate, QUIZ_CONFIG.answerPublishTime);
  const profileName = options.profileName || ZERNIO_PROFILE_NAME_GENERAL;
  const accountId = normaliseZernioAccountId(options.accountId || getZernioAccountId());
  const apiKey = resolveSchedulerApiKey(options);
  const dryRun = Boolean(options.dryRun);
  let questionImageUrl = dryRun ? (options.questionImageUrl || QUIZ_CONFIG.questionImageUrl) : (process.env.NODE_ENV === "test" ? options.questionImageUrl || "" : "");
  let answerImageUrl = dryRun ? (options.answerImageUrl || QUIZ_CONFIG.answerImageUrl) : (process.env.NODE_ENV === "test" ? options.answerImageUrl || "" : "");
  // Curated artwork must not bypass fresh quiz rendering.
  const artworkWarnings = [];

  const questionSlotClaim = await claimZernioSlot({
    scope: "quiz:question",
    scheduledDateTime: questionDateTime,
    profileName,
    accountId,
    imageUrl: questionImageUrl,
    dryRun,
    apiKey,
    force: options.force,
    sourceIntentHash: buildIntentHash({ audienceIntent: QUIZ_CONFIG.audienceIntent, angle: questionPublishDate }),
  });
  const answerSlotClaim = await claimZernioSlot({
    scope: "quiz:answer",
    scheduledDateTime: answerDateTime,
    profileName,
    accountId,
    imageUrl: answerImageUrl,
    dryRun,
    apiKey,
    force: options.force,
    sourceIntentHash: buildIntentHash({ audienceIntent: QUIZ_CONFIG.audienceIntent, angle: answerPublishDate }),
  });
  questionDateTime = questionSlotClaim.scheduledDateTime || questionDateTime;
  answerDateTime = answerSlotClaim.scheduledDateTime || answerDateTime;

  if (questionSlotClaim.duplicatePrevented && answerSlotClaim.duplicatePrevented) {
    const question = slotDuplicatePostResult({
      publishDate: questionPublishDate,
      scheduledDateTime: questionDateTime,
      dryRun: false,
      profileName,
      reason: questionSlotClaim.reason,
    });
    const answer = slotDuplicatePostResult({
      publishDate: answerPublishDate,
      scheduledDateTime: answerDateTime,
      dryRun: false,
      profileName,
      reason: answerSlotClaim.reason,
    });

    info("zernio.quiz.duplicate_prevented", {
      questionDateTime,
      answerDateTime,
      questionReason: questionSlotClaim.reason,
      answerReason: answerSlotClaim.reason,
    });

    return {
      ok: true,
      lane: "quiz",
      topic: null,
      dryRun: false,
      duplicatePrevented: true,
      question,
      answer,
    };
  }

  try {
    const quizHistory = getQuizHistory();

    const quizFormats = ["standard", "scenario", "myth", "prediction"];
    const format = quizFormats[(quizHistory.nextFormatIndex || 0) % quizFormats.length];
    const prompt = buildQuizPrompt({
      questionDate: questionPublishDate,
      answerDate: answerPublishDate,
      history: quizHistory.topics,
      format,
    });

    const sessionId = `ZERNIO-QUIZ-${questionPublishDate}`;
    const generated = await requestStructuredZernioJson({
      routeName: "zernioQuiz",
      sessionId,
      prompt,
      label: "quiz pair",
      normalise: normaliseQuizOutput,
      maxTokens: ZERNIO_QUIZ_MAX_TOKENS,
      temperature: 0.55,
    });
    if (!generated.questionContent || !generated.answerContent) {
      const err = new Error("The quiz generator returned empty content.");
      err.statusCode = 502;
      throw err;
    }

    const questionPost = {
      title: generated.questionTitle,
      topic: generated.topic,
      firstComment: "",
      imageUrl: questionImageUrl,
      content: ensureHashtags(generated.questionContent, QUIZ_CONFIG.questionHashtags),
    };

    const answerPost = {
      title: generated.answerTitle,
      topic: generated.topic,
      firstComment: "",
      imageUrl: answerImageUrl,
      content: ensureHashtags(generated.answerContent, QUIZ_CONFIG.answerHashtags),
    };

    let questionGate = runZernioSocialGate({ contentType: "zernio-quiz-question", laneKey: "quiz-question", post: questionPost });
    if (!questionGate.ok) {
      const reviewed = await reviewZernioGateOrThrow({
        councilKey: "quiz-logic",
        gate: questionGate,
        post: questionPost,
        contentType: "zernio-quiz-question",
        laneKey: "quiz-question",
        label: "Quiz question social gate",
      });
      Object.assign(questionPost, reviewed.post);
      questionGate = reviewed.gate;
    }
    let answerGate = runZernioSocialGate({ contentType: "zernio-quiz-answer", laneKey: "quiz-answer", post: answerPost });
    if (!answerGate.ok) {
      const reviewed = await reviewZernioGateOrThrow({
        councilKey: "quiz-logic",
        gate: answerGate,
        post: answerPost,
        contentType: "zernio-quiz-answer",
        laneKey: "quiz-answer",
        label: "Quiz answer social gate",
      });
      Object.assign(answerPost, reviewed.post);
      answerGate = reviewed.gate;
    }

    if (!dryRun) {
      const parsedQuiz = parseQuizQuestionCard(questionPost.content);
      const correct = parseQuizCorrectAnswer(answerPost.content, parsedQuiz.options);

      if (parsedQuiz.options.length !== 4 || !correct.letter || !correct.text) {
        warn("zernio.quiz.artwork.structure_invalid", {
          questionPublishDate,
          parsedOptionCount: parsedQuiz.options.length,
          correctLetter: correct.letter || null,
        });
        const err = new Error("Quiz structure is invalid; fresh question and answer artwork cannot be generated.");
        err.statusCode = 422;
        err.code = "zernio-quiz-artwork-structure-invalid";
        throw err;
      } else {
        if (!questionImageUrl) {
          const questionArtwork = await createQuizArtwork({
            sessionId: `ZERNIO-QUIZ-${questionPublishDate}`,
            cardType: "question",
            date: questionPublishDate,
            prompt: buildQuizQuestionArtworkPrompt({
              title: questionPost.title,
              topic: generated.topic,
              question: parsedQuiz.question,
              options: parsedQuiz.options,
            }),
            card: {
              title: questionPost.title,
              question: parsedQuiz.question,
              options: parsedQuiz.options,
              footer: "Comment your answer below.",
            },
            fallbackUrl: QUIZ_CONFIG.questionImageUrl,
            allowFallback: false,
          });

          if (!questionArtwork?.ok || !questionArtwork.publicUrl || questionArtwork.fallback) {
            const err = new Error(questionArtwork?.error || "Quiz question themed artwork generation failed and no stored fallback image was available.");
            err.statusCode = 502;
            err.code = "zernio-quiz-question-artwork-unavailable";
            throw err;
          }
          questionImageUrl = questionArtwork.publicUrl;
          questionPost.imageUrl = questionArtwork.publicUrl;
          questionPost.imageStatus = questionArtwork.imageStatus || (questionArtwork.fallback ? "curated-static-fallback" : "generated");
          if (questionArtwork.fallback && questionArtwork.warning) artworkWarnings.push(questionArtwork.warning);
        }

        if (!answerImageUrl) {
          const answerArtwork = await createQuizArtwork({
            sessionId: `ZERNIO-QUIZ-${questionPublishDate}`,
            cardType: "answer",
            date: answerPublishDate,
            prompt: buildQuizAnswerArtworkPrompt({
              title: answerPost.title,
              topic: generated.topic,
              question: parsedQuiz.question,
              options: parsedQuiz.options,
              correct,
            }),
            card: {
              title: answerPost.title,
              question: parsedQuiz.question,
              options: parsedQuiz.options,
              correct,
              footer: "Did you get it right?",
            },
            fallbackUrl: QUIZ_CONFIG.answerImageUrl,
            allowFallback: false,
          });

          if (!answerArtwork?.ok || !answerArtwork.publicUrl || answerArtwork.fallback) {
            const err = new Error(answerArtwork?.error || "Quiz answer themed artwork generation failed and no stored fallback image was available.");
            err.statusCode = 502;
            err.code = "zernio-quiz-answer-artwork-unavailable";
            throw err;
          }
          answerImageUrl = answerArtwork.publicUrl;
          answerPost.imageUrl = answerArtwork.publicUrl;
          answerPost.imageStatus = answerArtwork.imageStatus || (answerArtwork.fallback ? "curated-static-fallback" : "generated");
          if (answerArtwork.fallback && answerArtwork.warning) artworkWarnings.push(answerArtwork.warning);
        }
      }
    }

    if (!dryRun && apiKey && !questionSlotClaim.duplicatePrevented && !answerSlotClaim.duplicatePrevented) {
      await scheduleToZernio({ post: questionPost, scheduledDateTime: questionDateTime, profileName, accountId, dryRun, apiKey, preflightOnly: true });
      await scheduleToZernio({ post: answerPost, scheduledDateTime: answerDateTime, profileName, accountId, dryRun, apiKey, preflightOnly: true });
    }

    let answerScheduling;
    try {
      answerScheduling = answerSlotClaim.duplicatePrevented
        ? slotDuplicatePostResult({
            publishDate: answerPublishDate,
            scheduledDateTime: answerDateTime,
            dryRun: false,
            profileName,
            reason: answerSlotClaim.reason,
          })
        : await scheduleToZernio({
            post: answerPost,
            scheduledDateTime: answerDateTime,
            profileName,
            accountId,
            dryRun,
            apiKey,
            laneKey: "quiz-answer",
            idempotencySeed: answerSlotClaim.key || "", slotClaim: answerSlotClaim,
          });
    } catch (error) {
      answerScheduling = {
        publishDate: answerPublishDate,
        scheduledDateTime: answerDateTime,
        scheduled: false,
        dryRun: Boolean(dryRun),
        duplicatePrevented: false,
        failed: true,
        statusCode: statusCodeFromError(error),
        profile: { id: null, name: profileName },
        warnings: [`Quiz answer post failed before the question was scheduled: ${safeErrorMessage(error)}`, retryWarningFromError(error)].filter(Boolean),
        error: safeErrorMessage(error),
        retry: retrySummaryFromError(error),
        post: answerPost,
        zernioResponse: null,
        targeting: error?.zernioTargeting || null,
        zernioSocialGate: error?.zernioSocialGate || answerGate,
      };
    }

    let questionScheduling = answerScheduling.failed
      ? {
          publishDate: questionPublishDate,
          scheduledDateTime: questionDateTime,
          scheduled: false,
          dryRun: Boolean(dryRun),
          duplicatePrevented: false,
          failed: true,
          statusCode: 424,
          profile: { id: null, name: profileName },
          warnings: ["Quiz question was not scheduled because the answer post failed pre-question. This prevents an unanswered public quiz."],
          error: "answer-scheduling-failed-before-question",
          post: questionPost,
          zernioResponse: null,
          targeting: null,
          zernioSocialGate: questionGate,
        }
      : questionSlotClaim.duplicatePrevented
        ? slotDuplicatePostResult({
            publishDate: questionPublishDate,
            scheduledDateTime: questionDateTime,
            dryRun: false,
            profileName,
            reason: questionSlotClaim.reason,
          })
        : await scheduleToZernio({
            post: questionPost,
            scheduledDateTime: questionDateTime,
            profileName,
            accountId,
            dryRun,
            apiKey,
            laneKey: "quiz-question",
            idempotencySeed: questionSlotClaim.key || "", slotClaim: questionSlotClaim,
          });

    if (questionScheduling.scheduled || answerScheduling.scheduled) {
      const runtimeQuiz = parseQuizQuestionCard(questionPost.content);
      const runtimeCorrect = parseQuizCorrectAnswer(answerPost.content, runtimeQuiz.options);
      recordQuizSchedule({
        topic: generated.topic,
        format,
        questionDateTime,
        answerDateTime,
        questionTitle: questionPost.title,
        answerTitle: answerPost.title,
        question: runtimeQuiz.question,
        options: runtimeQuiz.options,
        correctAnswer: runtimeCorrect,
      });
      recordEditorialEvent({
        pipeline: "zernio",
        lane: "quiz",
        audienceIntent: QUIZ_CONFIG.audienceIntent,
        angle: generated.topic,
        scheduledDateTime: questionDateTime,
        text: `${questionPost.content}

${answerPost.content}`,
        meta: { contentType: "quiz-pair", answerScheduled: Boolean(answerScheduling.scheduled) },
      });
    }

    if (questionSlotClaim.claimed && (questionScheduling.scheduled || questionScheduling.duplicatePrevented)) {
      await completeScheduleSlot(questionSlotClaim, {
        lane: "quiz",
        part: "question",
        scheduledDateTime: questionDateTime,
        topic: generated.topic,
        title: questionPost.title,
        duplicatePrevented: Boolean(questionScheduling.duplicatePrevented),
        scheduleVerification: questionScheduling.scheduleVerification || null,
      });
    } else {
      await releaseScheduleSlot(questionSlotClaim);
    }

    if (answerSlotClaim.claimed && (answerScheduling.scheduled || answerScheduling.duplicatePrevented)) {
      await completeScheduleSlot(answerSlotClaim, {
        lane: "quiz",
        part: "answer",
        scheduledDateTime: answerDateTime,
        topic: generated.topic,
        title: answerPost.title,
        duplicatePrevented: Boolean(answerScheduling.duplicatePrevented),
        scheduleVerification: answerScheduling.scheduleVerification || null,
      });
    } else {
      await releaseScheduleSlot(answerSlotClaim);
    }

    info("zernio.quiz.complete", {
      questionDateTime,
      answerDateTime,
      dryRun: questionScheduling.dryRun || answerScheduling.dryRun,
      topic: generated.topic,
      questionHash: contentHash(questionPost.content),
      answerHash: contentHash(answerPost.content),
    });

    return {
      ok: !answerScheduling.failed,
      partialFailure: Boolean(answerScheduling.failed),
      lane: "quiz",
      topic: generated.topic,
      dryRun: questionScheduling.dryRun || answerScheduling.dryRun,
      warnings: [...new Set([...artworkWarnings, ...(questionScheduling.warnings || []), ...(answerScheduling.warnings || [])].filter(Boolean))],
      question: {
        publishDate: questionPublishDate,
        scheduledDateTime: questionDateTime,
        scheduled: questionScheduling.scheduled,
        duplicatePrevented: Boolean(questionScheduling.duplicatePrevented),
        scheduleVerification: questionScheduling.scheduleVerification || null,
        profile: questionScheduling.profile,
        warnings: questionScheduling.warnings || [],
        post: questionPost,
        zernioResponse: questionScheduling.zernioResponse,
        targeting: questionScheduling.targeting || null,
        zernioSocialGate: questionGate,
      },
      answer: {
        publishDate: answerPublishDate,
        scheduledDateTime: answerDateTime,
        scheduled: answerScheduling.scheduled,
        duplicatePrevented: Boolean(answerScheduling.duplicatePrevented),
        scheduleVerification: answerScheduling.scheduleVerification || null,
        profile: answerScheduling.profile,
        warnings: answerScheduling.warnings || [],
        post: answerPost,
        zernioResponse: answerScheduling.zernioResponse,
        targeting: answerScheduling.targeting || null,
        failed: Boolean(answerScheduling.failed),
        error: answerScheduling.error || null,
        zernioSocialGate: answerGate,
      },
    };
  } catch (error) {
    await releaseScheduleSlot(questionSlotClaim);
    await releaseScheduleSlot(answerSlotClaim);
    throw error;
  }
}

export async function buildAndScheduleDailyLane(laneKey, options = {}) {
  return withTaskRepairBudget(() => buildAndScheduleDailyLaneImpl(laneKey, options), { repairs: 4, recoveries: 4 });
}

export async function buildAndScheduleWeeklyMiniSeries(options = {}) {
  return withTaskRepairBudget(() => buildAndScheduleWeeklyMiniSeriesImpl(options), { repairs: 24, recoveries: 4 });
}

export async function buildAndScheduleEbookWeekly(options = {}) {
  return withTaskRepairBudget(() => buildAndScheduleEbookWeeklyImpl(options), { repairs: 12, recoveries: 4 });
}

export async function buildAndScheduleQuizSeries(options = {}) {
  return withTaskRepairBudget(() => buildAndScheduleQuizSeriesImpl(options), { repairs: 8, recoveries: 4 });
}
