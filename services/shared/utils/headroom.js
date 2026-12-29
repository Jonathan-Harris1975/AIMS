// ============================================================
// services/shared/utils/headroom.js
// Fail-open Headroom compression for eligible OpenRouter chat calls.
// ============================================================

import { info, warn } from "../../../logger.js";
import { headroomConfigurationIssue } from "./headroomOrigin.js";

const DEFAULT_ROUTES = Object.freeze([
  "intro",
  "main",
  "outro",
  "scriptIntro",
  "scriptMain",
  "scriptMainSynthesis",
  "scriptOutro",
  "compose",
  "ebookManuscript",
  "editorialPass",
  "editAndFormat",
  "metadata",
  "podcastHelper",
  "seoKeywords",
  "artworkPrompt",
  "targetedRepair", "newsletterTargetedRepair",
  "rssRelevance",
  "rssRewrite",
  "rssRewriteFirstPass",
  "rssShortTitle",
  "blogWeekly",
  "blogSocial",
  "onBrandAudit",
  "auditForensic",
  "auditEvidenceReview",
  "auditFinalReport",
  "zernioDaily",
  "zernioMiniSeriesResearch",
  "zernioMiniSeriesTheme",
  "zernioMiniSeriesPost",
  "zernioQuiz",
  "zernioEbook",
  "zernioPodcastPromo",
  "blotatoNewsShort",
  "newsletterCompose",
  "newsletterSubject",
  "newsletterSelfImprove",
  "newsletterFactCheck",
  "newsletterVoiceReview",
  "newsletterAudienceReview",
  "newsletterCouncilChair",
  "newsletterHeroPrompt",
  "commsHubTriage",
  "commsHubModeration",
  "commsHubSummary",
  "commsHubDraft",
  "commsHubDraftContact",
  "commsHubDraftContribute",
  "commsHubDraftPodcast",
  "commsHubDraftSocial",
  "commsHubFollowUp",
  "commsHubDraftComplex",
  "commsHubOutreachPitch",
  "commsHubOutreachReply",
  "commsHubOutreachArticle",
  "commsHubOutreachArticleReview",
  "commsHubBookFeatureResearch",
]);

// KDP draft grounding uses exact quotations from the supplied book and source text.
// Shadow critique contains private correspondence; never send it to compression,
// even when an operator explicitly enables the route in HEADROOM_ROUTES.
const HARD_BYPASS_ROUTES = new Set(["artworkVisualQa", "blotatoVisualQa", "blotatoAudioQa", "artworkImage", "kdpResearchDraft",
  "kdpResearchCritic", "kdpResearchPaidFallback", "commsHubShadowPrimary", "commsHubShadowBackup", "commsHubShadowFallback"]);
let warnedMissingBaseUrl = false;
let consecutiveFailures = 0;
let circuitOpenUntil = 0;

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const normalised = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on", "y"].includes(normalised)) return true;
  if (["0", "false", "no", "off", "n"].includes(normalised)) return false;
  return fallback;
}

function finiteNumber(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

function parseCsv(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function getEligibleRoutes() {
  const configured = parseCsv(process.env.HEADROOM_ROUTES);
  return new Set(configured.length ? [...configured, ...(configured.includes("targetedRepair") ? ["newsletterTargetedRepair"] : [])] : DEFAULT_ROUTES);
}

function getCompressEndpoint() {
  const base = String(process.env.HEADROOM_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!base) return "";
  if (/\/v1\/compress$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return `${base}/compress`;
  return `${base}/v1/compress`;
}

function cleanSecret(value) {
  const text = String(value || "").trim();
  return /^\{\{\s*secret\.[^}]+\}\}$/i.test(text) ? "" : text;
}

function getBearerToken() {
  // HEADROOM_PROXY_TOKEN is the server-side auth contract for remote /v1/compress.
  // HEADROOM_API_KEY remains a backwards-compatible client alias only.
  return cleanSecret(process.env.HEADROOM_PROXY_TOKEN) || cleanSecret(process.env.HEADROOM_API_KEY);
}

function textCharacterCount(messages = []) {
  let total = 0;
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === "string") total += content.length;
    else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === "string") total += part.length;
        else if (part?.type === "text" && typeof part.text === "string") total += part.text.length;
      }
    }
  }
  return total;
}

function isTextOnly(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  return messages.every((message) => {
    if (!message || typeof message !== "object" || typeof message.role !== "string") return false;
    if (typeof message.content === "string") return true;
    if (!Array.isArray(message.content)) return false;
    return message.content.every(
      (part) => typeof part === "string" || (part && part.type === "text" && typeof part.text === "string")
    );
  });
}

function systemMessagesPreserved(original, candidate) {
  for (let i = 0; i < original.length; i += 1) {
    if (original[i]?.role !== "system") continue;
    if (JSON.stringify(original[i]) !== JSON.stringify(candidate[i])) return false;
  }
  return true;
}

function shapePreserved(original, candidate) {
  if (!isTextOnly(candidate) || candidate.length !== original.length) return false;
  for (let i = 0; i < original.length; i += 1) {
    if (!candidate[i] || typeof candidate[i] !== "object") return false;
    if (candidate[i].role !== original[i].role) return false;

    const originalMetadata = { ...original[i] };
    const candidateMetadata = { ...candidate[i] };
    delete originalMetadata.content;
    delete candidateMetadata.content;
    if (JSON.stringify(originalMetadata) !== JSON.stringify(candidateMetadata)) return false;
  }
  return systemMessagesPreserved(original, candidate);
}

function makeExternalAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("AI request aborted");
  err.name = "AbortError";
  err.code = "AI_REQUEST_ABORTED";
  return err;
}

async function fetchWithTimeout(url, options, { timeoutMs, signal } = {}) {
  if (signal?.aborted) throw makeExternalAbortError(signal);

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener?.("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (signal?.aborted) throw makeExternalAbortError(signal);
    if (timedOut || error?.name === "AbortError") {
      const timeoutError = new Error(`Headroom compression timed out after ${timeoutMs}ms`);
      timeoutError.code = "HEADROOM_TIMEOUT";
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

function skip(reason, messages, extra = {}) {
  return {
    messages,
    compressed: false,
    skipped: true,
    reason,
    tokensBefore: null,
    tokensAfter: null,
    tokensSaved: 0,
    compressionRatio: 1,
    ...extra,
  };
}

function circuitIsOpen() {
  return circuitOpenUntil > Date.now();
}

function recordSuccess() {
  consecutiveFailures = 0;
  circuitOpenUntil = 0;
}

function getFailureThreshold() {
  return Math.floor(finiteNumber(process.env.HEADROOM_FAILURE_THRESHOLD, 3, { min: 1 }));
}

function getCircuitOpenMs() {
  return Math.floor(finiteNumber(process.env.HEADROOM_CIRCUIT_OPEN_MS, 30_000, { min: 100 }));
}

function recordFailure() {
  consecutiveFailures += 1;
  if (consecutiveFailures >= getFailureThreshold()) {
    circuitOpenUntil = Date.now() + getCircuitOpenMs();
    consecutiveFailures = 0;
  }
}

function resetCircuit() {
  consecutiveFailures = 0;
  circuitOpenUntil = 0;
  warnedMissingBaseUrl = false;
}

export async function compressForOpenRouter({ routeName, routeKey, model, messages, signal } = {}) {
  const original = Array.isArray(messages) ? messages : [];
  if (!parseBoolean(process.env.HEADROOM_ENABLED, false)) return skip("disabled", original);
  if (signal?.aborted) throw makeExternalAbortError(signal);

  const effectiveRoute = routeKey || routeName;
  if (HARD_BYPASS_ROUTES.has(effectiveRoute) || HARD_BYPASS_ROUTES.has(routeName)) {
    return skip("hard-bypass-route", original);
  }
  const eligibleRoutes = getEligibleRoutes();
  if (!eligibleRoutes.has(effectiveRoute) && !eligibleRoutes.has(routeName)) {
    return skip("route-not-enabled", original);
  }
  if (!isTextOnly(original)) return skip("non-text-or-multimodal", original);
  // System/developer instructions are immutable, so a prompt containing only
  // those roles has no eligible text to compress. Avoid a needless proxy call.
  if (!original.some((message) => !["system", "developer"].includes(message.role) &&
    (typeof message.content === "string" ? message.content.trim().length > 0 :
      message.content.some((part) => (typeof part === "string" ? part : part.text).trim().length > 0)))) {
    return skip("no-compressible-content", original);
  }

  const minChars = Math.floor(finiteNumber(process.env.HEADROOM_MIN_INPUT_CHARS, 1000, { min: 1 }));
  const inputChars = textCharacterCount(original);
  if (inputChars < minChars) return skip("below-minimum-input", original, { inputChars });
  if (circuitIsOpen()) return skip("circuit-open", original, { inputChars });

  const endpoint = getCompressEndpoint();
  if (!endpoint) {
    if (!warnedMissingBaseUrl) {
      warnedMissingBaseUrl = true;
      warn("ai.headroom.unconfigured", { reason: "HEADROOM_ENABLED=true but HEADROOM_BASE_URL is empty" });
    }
    return skip("missing-base-url", original, { inputChars });
  }

  const timeoutMs = Math.floor(finiteNumber(process.env.HEADROOM_TIMEOUT_MS, 5000, { min: 100 }));
  const targetRatio = finiteNumber(process.env.HEADROOM_TARGET_RATIO, 0.70, { min: 0.05, max: 1 });
  const protectRecent = Math.floor(finiteNumber(process.env.HEADROOM_PROTECT_RECENT, 1, { min: 0 }));
  const token = getBearerToken();
  const configurationIssue = headroomConfigurationIssue(process.env, endpoint, token);
  if (configurationIssue) return skip(configurationIssue, original, { inputChars });
  const headers = { "Content-Type": "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers["X-Headroom-Proxy-Token"] = token;
  }

  const body = {
    messages: original,
    model: String(model || "").trim(),
    config: {
      compress_user_messages: parseBoolean(process.env.HEADROOM_COMPRESS_USER_MESSAGES, true),
      target_ratio: targetRatio,
      protect_recent: protectRecent,
      protect_analysis_context: true,
    },
  };

  if (!body.model) return skip("missing-model", original, { inputChars });

  const startedAt = Date.now();
  try {
    const response = await fetchWithTimeout(
      endpoint,
      { method: "POST", headers, body: JSON.stringify(body), redirect: "error" },
      { timeoutMs, signal }
    );

    if (!response.ok) {
      recordFailure();
      const text = await response.text().catch(() => "");
      warn("ai.headroom.fail_open", {
        routeName,
        routeKey: effectiveRoute,
        model,
        status: response.status,
        detail: String(text || "").replace(/\s+/g, " ").slice(0, 300),
      });
      return skip("http-error", original, { status: response.status, inputChars, durationMs: Date.now() - startedAt });
    }

    const result = await response.json();
    if (result?.compression_skipped) {
      recordSuccess();
      const durationMs = Date.now() - startedAt;
      const reason = result?.skip_reason || "headroom-skipped";
      info("ai.headroom.verified", {
        routeName,
        routeKey: effectiveRoute,
        model,
        status: "responded",
        outcome: "skipped",
        reason,
        durationMs,
      });
      return skip(reason, original, { inputChars, durationMs });
    }

    const candidate = result?.messages;
    const tokensBefore = Number(result?.tokens_before);
    const tokensAfter = Number(result?.tokens_after);
    const tokensSaved = Number(result?.tokens_saved);
    const compressionRatio = Number(result?.compression_ratio);

    if (!shapePreserved(original, candidate)) {
      recordFailure();
      warn("ai.headroom.rejected", { routeName, routeKey: effectiveRoute, model, reason: "message-shape-or-system-changed" });
      return skip("unsafe-message-change", original, { inputChars, durationMs: Date.now() - startedAt });
    }

    if (!Number.isFinite(tokensBefore) || !Number.isFinite(tokensAfter) || !Number.isFinite(tokensSaved)) {
      recordFailure();
      warn("ai.headroom.rejected", { routeName, routeKey: effectiveRoute, model, reason: "missing-token-metrics" });
      return skip("missing-token-metrics", original, { inputChars, durationMs: Date.now() - startedAt });
    }

    recordSuccess();
    info("ai.headroom.verified", {
      routeName,
      routeKey: effectiveRoute,
      model,
      status: "responded",
      outcome: tokensSaved > 0 && tokensAfter < tokensBefore ? "compressed" : "no-savings",
      tokensSaved: tokensSaved > 0 ? tokensSaved : 0,
      durationMs: Date.now() - startedAt,
    });
    if (tokensSaved <= 0 || tokensAfter >= tokensBefore) {
      return skip("no-token-saving", original, {
        inputChars,
        tokensBefore,
        tokensAfter,
        tokensSaved: 0,
        compressionRatio: Number.isFinite(compressionRatio) ? compressionRatio : 1,
        durationMs: Date.now() - startedAt,
      });
    }

    const outcome = {
      messages: candidate,
      compressed: true,
      skipped: false,
      reason: null,
      inputChars,
      tokensBefore,
      tokensAfter,
      tokensSaved,
      compressionRatio: Number.isFinite(compressionRatio) ? compressionRatio : tokensAfter / tokensBefore,
      transformsApplied: Array.isArray(result?.transforms_applied) ? result.transforms_applied : [],
      durationMs: Date.now() - startedAt,
    };

    if (parseBoolean(process.env.HEADROOM_LOG_SAVINGS, true)) {
      info("ai.headroom.compressed", {
        routeName,
        routeKey: effectiveRoute,
        model,
        tokensBefore: outcome.tokensBefore,
        tokensAfter: outcome.tokensAfter,
        tokensSaved: outcome.tokensSaved,
        compressionRatio: outcome.compressionRatio,
        durationMs: outcome.durationMs,
      });
    }

    return outcome;
  } catch (error) {
    if (signal?.aborted) throw makeExternalAbortError(signal);
    recordFailure();
    warn("ai.headroom.fail_open", {
      routeName,
      routeKey: effectiveRoute,
      model,
      code: error?.code,
      error: error?.message || String(error),
    });
    return skip(error?.code === "HEADROOM_TIMEOUT" ? "timeout" : "compression-error", original, {
      inputChars,
      durationMs: Date.now() - startedAt,
    });
  }
}

export const __headroomTestHooks = {
  DEFAULT_ROUTES,
  HARD_BYPASS_ROUTES,
  getCompressEndpoint,
  isTextOnly,
  shapePreserved,
  textCharacterCount,
  getFailureThreshold,
  getCircuitOpenMs,
  resetCircuit,
};

export default { compressForOpenRouter };
