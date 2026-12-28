import { commsProviderAttemptOutcome, commsProviderRoutingShadow, commsProviderRoutingShadowEnabled, commsProviderRoutingShadowRoutes } from "./commsProviderRoutingShadow.js";
import { createAuditCapacityQueue } from "./auditCapacity.js";
import { claimRepairAction, currentTaskRepairBudget } from "./taskRepairBudget.js";
import { prepareRepairRequest } from "./repairHistory.js";
// ============================================================
// 🧠 services/shared/utils/ai-service.js
// Resilient AI requester (OpenRouter) — ai-config–driven
// ============================================================

import aiConfig from "./ai-config.js";
import { safeRouteLog } from "../../../logger.js";
import { info, warn, error as logError } from "../../../logger.js";
import { recordProviderOutcome } from "./operationalExcellence.js";
import { compressForOpenRouter } from "./headroom.js";

function getOpenRouterBaseUrl() {
  return process.env.OPENROUTER_BASE_URL || process.env.OPENROUTER_API_BASE || "https://openrouter.ai/api/v1";
}

function getOpenRouterChatEndpoint() {
  return `${getOpenRouterBaseUrl().replace(/\/+$/, "")}/chat/completions`;
}
function finiteEnvNumber(name, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const raw = process.env[name];
  const value = raw === undefined || raw === null || raw === "" ? Number(fallback) : Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    return Number(fallback);
  }
  return value;
}

const DEFAULT_MAX_TOKENS = finiteEnvNumber("AI_MAX_TOKENS", 4096, { min: 1, integer: true });
const DEFAULT_TEMPERATURE = finiteEnvNumber("AI_TEMPERATURE", aiConfig?.commonParams?.temperature ?? 0.7, { min: 0, max: 2 });
const DEFAULT_TIMEOUT_MS = finiteEnvNumber("AI_TIMEOUT", aiConfig?.commonParams?.timeout ?? 90000, { min: 1, integer: true });
const DEFAULT_TOP_P = finiteEnvNumber("AI_TOP_P", aiConfig?.commonParams?.top_p ?? 0.9, { min: 0, max: 1 });
// Retries are deliberately configurable for latency and reliability. This is
// an operational attempt limit, not a monetary spend cut-off.
const MAX_RETRIES = finiteEnvNumber("AI_MAX_RETRIES", 1, { min: 0, max: 1, integer: true });
const RETRY_BASE_MS = finiteEnvNumber("AI_RETRY_BASE_MS", 750, { min: 0, integer: true });
const EMPTY_COMPLETION_RETRIES_PER_PROVIDER = finiteEnvNumber("AI_EMPTY_COMPLETION_RETRIES_PER_PROVIDER", 1, { min: 0, integer: true });
const __aiRouteCallsBySession = new Map();
const __lastSuccessProvider = new Map();
const PODCAST_PROSE_ROUTES = new Set(["scriptIntro", "scriptMain", "scriptOutro"]);
const taskPodcastPortable = new WeakMap();
const __loggedCredentialSources = new Set();

function __sid(sessionIdLike) {
  if (!sessionIdLike) return "unknown";
  if (typeof sessionIdLike === "object") return sessionIdLike.sessionId || "unknown";
  return String(sessionIdLike);
}

function __record(sessionId, routeName, provider, model) {
  const sid = __sid(sessionId);
  if (!__aiRouteCallsBySession.has(sid)) __aiRouteCallsBySession.set(sid, []);
  __aiRouteCallsBySession.get(sid).push({ routeName, provider, model });
}

function __maybePrintSummary(sessionId, routeName) {
  const isEnd = routeName === "scriptOutro" || routeName === "generateComposedEpisode";
  if (!isEnd) return;
  const sid = __sid(sessionId);
  const calls = __aiRouteCallsBySession.get(sid) || [];
  if (!calls.length) return;
  const header = `🧠 Script Generator Summary — ${sid}`;
  const sep = "────────────────────────────────────────────";
  const lines = calls.map(({ routeName, provider }) => `${routeName.padEnd(18)}→ ${provider}`);
  info([header, sep, ...lines, sep, `Total Calls: ${calls.length}`].join("\n"));
  __aiRouteCallsBySession.delete(sid);
}

function resolveRouteKey(routeName) {
  if (aiConfig.routeModels[routeName]) return routeName;
  if (routeName && routeName.startsWith("scriptMain-")) return "scriptMain";
  return routeName;
}

function getProviderChainForRoute(routeKey) {
  const chain = aiConfig?.routeModels?.[routeKey];
  if (!Array.isArray(chain) || chain.length === 0) throw new Error(`No model route defined for: ${routeKey}`);
  // Do not let one successful expensive fallback silently become the next
  // request's primary. Operators may temporarily opt in during an incident.
  if (parseBoolean(process.env.AI_STICKY_PROVIDER_ROUTING, false) !== true) return chain;
  const cached = __lastSuccessProvider.get(routeKey);
  if (cached && chain.includes(cached)) return [cached, ...chain.filter((provider) => provider !== cached)];
  return chain;
}

function isLocallyBlockedModel(value) {
  const model = String(value || "").trim();
  const configured = process.env.AI_MODEL_BLOCKLIST;
  const patterns = parseCsv(configured === undefined ? "deepseek/*" : configured);
  // This model family was explicitly retired from the AIMS policy. Keep this
  // deny rule independent of Koyeb overrides so a stale secret cannot revive it.
  if (/^anthropic\/claude-fable(?:[-:]|$)/i.test(model)) return true;
  // Claude Opus 5 is retired from AIMS routing. Keep this hard block independent
  // of deployment aliases and test overrides so a stale Koyeb value cannot revive it.
  if (/^anthropic\/claude-opus-5(?:[.:/-]|$)/i.test(model)) return true;
  return patterns.some((pattern) => {
    const cleaned = pattern.toLowerCase();
    const candidate = model.toLowerCase();
    return cleaned.endsWith("*")
      ? candidate.startsWith(cleaned.slice(0, -1))
      : candidate === cleaned;
  });
}

function looksLikeTemplatePlaceholder(value) {
  return /^\s*\{\{\s*secret\.[^}]+\}\}\s*$/i.test(String(value || ""));
}

function firstEnvValue(names = []) {
  let firstPlaceholder;
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value !== null && String(value).trim()) {
      const trimmed = String(value).trim();
      if (looksLikeTemplatePlaceholder(trimmed)) {
        if (!firstPlaceholder) firstPlaceholder = { name, value: trimmed };
        continue;
      }
      return { name, value: trimmed };
    }
  }
  return firstPlaceholder || { name: undefined, value: undefined };
}

function getProviderConfig(providerId) {
  const conf = aiConfig?.models?.[providerId];
  if (!conf) return null;

  const resolvedModel = firstEnvValue(Array.isArray(conf.modelEnvNames) ? conf.modelEnvNames : []);
  const resolvedKey = firstEnvValue(Array.isArray(conf.keyEnvNames) ? conf.keyEnvNames : []);
  const configuredModel = resolvedModel.value || conf.name;
  // Canonicalise dated 5.6 aliases and legacy Sol overrides for the Luna trial.
  // Keep GPT-6 model selections within their own generation.
  const model = /^openai\/gpt-5\.6-(?:sol|luna)(?:-\d{8})?$/i.test(String(configuredModel || ""))
    ? "openai/gpt-5.6-luna"
    : /^openai\/gpt-6-sol(?:-\d{8})?$/i.test(String(configuredModel || ""))
      ? "openai/gpt-6-luna" : configuredModel;
  const apiKey = resolvedKey.value || conf.apiKey;

  // The local blocklist is for deliberate provider/model exclusions. Model
  // retirement is reviewed through the OpenRouter council evidence instead of
  // being hard-coded here, so current models cannot remain falsely retired.
  if (isLocallyBlockedModel(model)) return null;
  if ((providerId === "openrouterFreePrimary" || providerId.startsWith("auditFree")) && model && model.toLowerCase() !== "openrouter/free" && !model.toLowerCase().endsWith(":free")) return null;
  if (!model || !apiKey) return null;
  if (looksLikeTemplatePlaceholder(model) || looksLikeTemplatePlaceholder(apiKey)) return null;

  return {
    ...conf,
    providerId,
    name: model,
    apiKey,
    modelEnv: resolvedModel.name || conf.modelEnv,
    apiKeyEnv: resolvedKey.name || conf.apiKeyEnv,
  };
}

function maskSecretishText(value = "") {
  return String(value)
    .replace(/sk-or-[A-Za-z0-9_-]{8,}/g, "sk-or-***")
    .replace(/github_pat_[A-Za-z0-9_]+/g, "github_pat_***")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, "Bearer ***")
    .replace(/\{\{\s*secret\.[^}]+\}\}/gi, "{{ secret.*** }}");
}

function safeSnippet(value = "", max = 700) {
  const text = maskSecretishText(value).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function parseBoolean(value, fallback = undefined) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const normalised = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on", "y"].includes(normalised)) return true;
  if (["0", "false", "no", "off", "n"].includes(normalised)) return false;
  return fallback;
}

function parseCsv(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function getOpenRouterProviderOptions({ response_format, routeKey } = {}) {
  const provider = {};
  const sortBy = String(process.env.OPENROUTER_SORT_BY || "").trim().toLowerCase();
  if (["price", "throughput", "latency"].includes(sortBy)) {
    provider.sort = sortBy;
  }

  const order = parseCsv(process.env.OPENROUTER_PROVIDER_ORDER);
  if (order.length > 0) provider.order = order;

  const only = parseCsv(process.env.OPENROUTER_PROVIDER_ONLY);
  if (only.length > 0) provider.only = only;

  const ignore = parseCsv(process.env.OPENROUTER_PROVIDER_IGNORE);
  if (ignore.length > 0) provider.ignore = ignore;

  const fallbacks = parseBoolean(process.env.OPENROUTER_ENABLE_FALLBACKS);
  if (fallbacks !== undefined) provider.allow_fallbacks = fallbacks;

  const requireParametersOverride = parseBoolean(process.env.OPENROUTER_REQUIRE_PARAMETERS);
  const requireParametersForJson = parseBoolean(process.env.OPENROUTER_REQUIRE_PARAMETERS_FOR_JSON, true);
  const requireParameters = requireParametersOverride !== undefined
    ? requireParametersOverride
    : Boolean(response_format && requireParametersForJson);
  if (requireParameters) provider.require_parameters = true;

  const isCommsHubRoute = String(routeKey || "").startsWith("commsHub");
  const commsDataCollection = String(process.env.COMMS_HUB_OPENROUTER_DATA_COLLECTION || "deny").trim().toLowerCase();
  const dataCollection = isCommsHubRoute
    ? commsDataCollection
    : String(process.env.OPENROUTER_DATA_COLLECTION || "").trim().toLowerCase();
  if (["allow", "deny"].includes(dataCollection)) provider.data_collection = dataCollection;

  if (isCommsHubRoute) {
    const zdrOnly = parseBoolean(process.env.COMMS_HUB_OPENROUTER_ZDR_ONLY, true) !== false;
    if (zdrOnly) provider.zdr = true;
  }

  if (/^commsHubShadow(?:Primary|Backup|Fallback)$/.test(String(routeKey || ""))) {
    provider.data_collection = "deny";
    provider.zdr = true;
    provider.allow_fallbacks = false;
    provider.require_parameters = true;
  }

  return Object.keys(provider).length ? provider : undefined;
}

// Flex is a route-specific opt-in, never a global model-family assumption.
// OpenRouter explicitly lists Flex for each of these configured models.
const FLEX_MODELS = new Set([
  "openai/gpt-6-luna", "openai/gpt-5.6-luna", "openai/gpt-5.6-sol", "openai/gpt-6.1-terra", "openai/gpt-6.1-sol",
  "google/gemini-2.5-flash-lite", "google/gemini-3.5-flash-lite-20260721", "google/gemini-3.5-flash-lite",
]);
const FLEX_ROUTES = new Set([
  "intro", "main", "outro", "scriptIntro", "scriptMain", "scriptMainSynthesis", "scriptOutro",
  "compose", "editorialPass", "editAndFormat", "metadata", "podcastHelper", "seoKeywords", "targetedRepair",
  "newsletterCompose", "newsletterSubject", "newsletterSelfImprove", "newsletterFactCheck", "newsletterTargetedRepair",
  "newsletterVoiceReview", "newsletterAudienceReview", "newsletterCouncilChair", "newsletterHeroPrompt",
  "blogWeekly", "blogSocial",
  "zernioDaily", "zernioMiniSeriesResearch", "zernioMiniSeriesTheme", "zernioMiniSeriesPost",
  "zernioQuiz", "zernioEbook", "zernioPodcastPromo",
  "blotatoNewsShort",
  "rssRewriteFirstPass", "rssRelevance", "rssRewrite", "rssShortTitle",
  "ebookManuscript",
]);
export function getServiceTier(routeKey, model) {
  const value = String(process.env.OPENROUTER_SERVICE_TIER || "").trim().toLowerCase();
  const enabled = String(process.env.OPENROUTER_SCHEDULED_FLEX_ENABLED || "").toLowerCase() === "true";
  // Comms Hub must never request Flex, including outreach.
  if (/^commsHub/i.test(String(routeKey || ""))) return "default";
  const background = /^(audit|kdp)/i.test(String(routeKey || "")) ||
    ["onBrandAudit", "artworkVisualQa", "blotatoVisualQa", "blotatoAudioQa"].includes(routeKey);
  if ((enabled || value === "flex") && (FLEX_ROUTES.has(routeKey) || background) && (FLEX_MODELS.has(model) || FLEX_MODELS.has(String(model).replace(/[-:]\d{8}$/, "")))) return "flex";
  if (value === "flex") return "default";
  if (["auto", "default", "priority"].includes(value)) return value;
  return undefined;
}

// Reasoning-capable models can spend part of max_tokens on
// internal "reasoning" tokens before writing any visible content. If
// max_tokens is tight, the reasoning step can consume the entire budget and
// the API returns HTTP 200 with a *successful* response whose message.content
// is simply "" (usage.completion_tokens still shows the reasoning spend).
// Capping reasoning effort keeps headroom free for the actual answer.
function getReasoningOptions() {
  const raw = String(process.env.OPENROUTER_REASONING_EFFORT || "low").trim().toLowerCase();
  if (!raw || raw === "none" || raw === "off") return undefined;
  if (["minimal", "low", "medium", "high"].includes(raw)) return { effort: raw };
  const maxTokens = Number(raw);
  if (Number.isFinite(maxTokens) && maxTokens > 0) return { max_tokens: maxTokens };
  return { effort: "low" };
}

function shouldLogUsage() {
  return parseBoolean(process.env.AI_USAGE_LOG_ENABLED, true) !== false;
}

function getSpendLogFields({ providerPosition }) {
  return { providerPosition, fallbackUsed: providerPosition > 1, spendControlMode: "advisory", spendRuntimeBlocking: false };
}

function parseRetryAfterMs(value) {
  const raw = String(value || "").trim();
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(0, Math.ceil(seconds * 1000));
  const dateMs = Date.parse(raw);
  if (!Number.isFinite(dateMs)) return 0;
  return Math.max(0, dateMs - Date.now());
}

function makeOpenRouterError(status, body, providerId, retryAfterHeader) {
  const err = new Error(`OpenRouter ${status} for provider ${providerId}: ${safeSnippet(body)}`);
  err.name = "AIProviderRequestError";
  err.status = status;
  err.providerId = providerId;
  err.bodySnippet = safeSnippet(body);
  err.retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  const numericStatus = Number(status);
  const transientHttp = [408, 409, 425, 429].includes(numericStatus) || numericStatus >= 500;
  err.nonRetryable = Number.isFinite(numericStatus) && !transientHttp;
  return err;
}

function isParameterCompatibilityError(error = {}) {
  const status = Number(error?.status || 0);
  if (![400, 404, 422].includes(status)) return false;
  const text = [error?.message, error?.bodySnippet].filter(Boolean).join(" ").toLowerCase();
  return /no endpoints found.*requested parameters|cannot handle.*parameters|unsupported parameter|response[_ ]format|structured output|output_config\.format\.schema|minitems|json schema/.test(text);
}

function isMandatoryReasoningError(error = {}) {
  if (Number(error?.status || 0) !== 400) return false;
  const text = [error?.message, error?.bodySnippet].filter(Boolean).join(" ").toLowerCase();
  return /reasoning.*mandatory|reasoning.*required|cannot disable reasoning|reasoning.*cannot be disabled/.test(text);
}

// A Google Vertex adapter has returned a provider-side 400 for a Zernio
// mini-series prompt whose outbound text messages are structurally valid.
// Avoid that endpoint *only after* this exact failure, and do not disable
// Headroom or change the approved model family.
export function isGoogleTextPartAdapterFailure(error, messages) {
  const detail = String(error?.bodySnippet || error?.message || "");
  if (Number(error?.status) !== 400
      || !/text content parts must carry a string/i.test(detail)
      || !/provider_name[^a-z]*google/i.test(detail)) return false;
  return Array.isArray(messages) && messages.length > 0 && messages.every(message =>
    message && typeof message.role === "string" && (
      typeof message.content === "string" ||
      (Array.isArray(message.content) && message.content.every(part =>
        typeof part === "string" || (part && part.type === "text" && typeof part.text === "string")
      ))
    ));
}

function extractMessageContent(json) {
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (typeof part?.text === "string") return part.text;
        return "";
      })
      .join("")
      .trim();
  }
  return "";
}

async function callOpenRouter(args) {
  try {
    return await callOpenRouterAttempt(args);
  } catch (error) {
    if ((args.relaxedParameters && !args.preferredPortable) || args.signal?.aborted ||
        getServiceTier(args.routeKey, args.model) !== "flex" ||
        !(error?.code === "OPENROUTER_TIMEOUT" || [408, 429, 502, 503, 504].includes(Number(error?.status)))) throw error;
    // Preserve an operational record when Flex is unavailable so a later standard
    // response cannot hide that the lower-priority tier was requested and rejected.
    warn("ai.openrouter.flex_fallback", {
      routeKey: args.routeKey,
      provider: args.providerId,
      model: args.model,
      requestedServiceTier: "flex",
      fallbackServiceTier: "default",
      status: error?.status ?? null,
      code: error?.code ?? null,
    });
    // Same model, prompt, schema and privacy policy; one bounded standard attempt.
    return callOpenRouterAttempt({ ...args, standardTier: true });
  }
}

async function callOpenRouterAttempt({ routeKey, providerId, model, apiKey, messages, max_tokens, temperature, top_p,
  response_format, headers, timeoutMs, reasoning, signal, relaxedParameters = false, avoidGoogleVertex = false,
  onUsage, beforeProviderAttempt, standardTier = false }) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : Object.assign(new Error("OpenRouter request aborted"), { name: "AbortError", code: "AI_REQUEST_ABORTED" });
  }

  // OpenRouter still accepts max_tokens for compatibility, but the current
  // Chat Completions contract deprecates it in favour of max_completion_tokens.
  const payload = { model, messages, max_completion_tokens: max_tokens };
  // Provider privacy/routing controls are retained even during compatibility
  // relaxation. Relaxing optional model parameters must never relax Comms Hub
  // ZDR or data-collection policy.
  const providerOptions = getOpenRouterProviderOptions({ response_format: relaxedParameters ? undefined : response_format, routeKey });
  if (avoidGoogleVertex) {
    // Respect an explicit provider-only policy. In that case the caller's
    // normal fallback chain, not an unauthorised routing override, applies.
    const allowed = providerOptions?.only || [];
    if (allowed.length && !allowed.some(slug => !String(slug).startsWith("google-vertex"))) {
      const error = new Error("Configured provider-only policy prevents excluding failing Google Vertex");
      error.nonRetryable = true;
      error.code = "OPENROUTER_PROVIDER_ONLY_CONFLICT";
      throw error;
    }
    payload.provider = { ...(providerOptions || {}),
      ignore: [...new Set([...(providerOptions?.ignore || []), "google-vertex"])],
    };
  } else if (providerOptions) payload.provider = providerOptions;

  if (!relaxedParameters) {
    payload.temperature = temperature;
    payload.top_p = top_p;
    if (response_format) payload.response_format = response_format;


    const effectiveReasoning = reasoning === undefined ? getReasoningOptions() : reasoning;
    if (effectiveReasoning) payload.reasoning = effectiveReasoning;
  }

  // Schema compatibility must not silently re-enable expensive default reasoning.
  if (relaxedParameters && reasoning?.effort) payload.reasoning = reasoning;
  const serviceTier = standardTier ? "default" : getServiceTier(routeKey, model);
  if (serviceTier) payload.service_tier = serviceTier;
  if (serviceTier === "flex") {
    payload.provider = { ...payload.provider, require_parameters: true };
  }

  const reqHeaders = {
    "Content-Type": "application/json",
    "X-OpenRouter-Metadata": "enabled",
    Authorization: `Bearer ${apiKey}`,
    ...(aiConfig?.headers || {}),
    ...(headers || {}),
  };
  const baseTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  const flexTimeoutMs = finiteEnvNumber("OPENROUTER_FLEX_TIMEOUT_MS", 180000, { min: 1000, max: 300000, integer: true });
  const effectiveTimeoutMs = serviceTier === "flex" ? Math.max(baseTimeoutMs, flexTimeoutMs) : baseTimeoutMs;
  // An opt-in caller can durably reserve every actual HTTP attempt, including
  // compatibility, tier and provider fallbacks. A denied reservation must not
  // be reinterpreted as a reason to try a different provider.
  if (typeof beforeProviderAttempt === "function") {
    try { await beforeProviderAttempt({ routeKey, providerId, model, messages, max_tokens }); }
    catch (cause) {
      throw Object.assign(new Error(cause?.message || "Provider attempt reservation denied", { cause }),
        { code: "AI_PROVIDER_ATTEMPT_DENIED", nonRetryable: true });
    }
  }
  signal?.throwIfAborted();
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener?.("abort", onExternalAbort, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutMs);
  const startedAt = Date.now();
  try {
    const res = await fetch(getOpenRouterChatEndpoint(), { method: "POST", headers: reqHeaders, body: JSON.stringify(payload), signal: controller.signal });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const failure = makeOpenRouterError(res.status, text, providerId, res.headers?.get?.("retry-after"));
      if (!avoidGoogleVertex && /^zernioMiniSeries/.test(String(routeKey || ""))
          && isGoogleTextPartAdapterFailure(failure, messages)) {
        warn("ai.openrouter.google_vertex_adapter_rejected", {
          routeKey, providerId, model, action: "retry-once-excluding-google-vertex",
        });
        return callOpenRouterAttempt({ routeKey, providerId, model, apiKey, messages,
          max_tokens, temperature, top_p, response_format, headers, timeoutMs,
          reasoning, signal, relaxedParameters, avoidGoogleVertex: true, onUsage, beforeProviderAttempt, standardTier });
      }
      throw failure;
    }
    const json = await res.json();
    const usage = json?.usage || null;
    // Account for every returned attempt before empty-content or caller validation.
    onUsage?.({ usage, model: json?.model || model, responseId: json?.id,
      finishReason: json?.choices?.[0]?.finish_reason || null,
      durationMs: Date.now() - startedAt, requestedServiceTier: serviceTier, serviceTier: json?.service_tier ?? null });
    const content = extractMessageContent(json);

    if (!content) {
      const finishReason = json?.choices?.[0]?.finish_reason;
      const reasonNote =
        finishReason === "length"
          ? "the model's reasoning consumed the entire completion-token budget before producing visible output"
          : "the model returned no visible completion content";
      const emptyErr = new Error(
        `OpenRouter returned an empty completion for provider ${providerId} (model ${model}): ${reasonNote} ` +
          `[finish_reason=${finishReason || "unknown"}, completion_tokens=${usage?.completion_tokens ?? "unknown"}]`
      );
      emptyErr.name = "AIEmptyCompletionError";
      emptyErr.providerId = providerId;
      emptyErr.status = "empty_completion";
      emptyErr.nonRetryable = false;
      throw emptyErr;
    }

    if (json?.choices?.[0]?.finish_reason === "length" && response_format) {
      const error = new Error(`OpenRouter truncated structured output for ${providerId} at ${max_tokens} completion tokens`);
      error.code = "AI_TRUNCATED_COMPLETION";
      error.status = "truncated_completion";
      error.nonRetryable = false;
      throw error;
    }

    return {
      content,
      finishReason: json?.choices?.[0]?.finish_reason || null,
      usage,
      id: json?.id,
      model: json?.model || model,
      modelReported: typeof json?.model === "string" && json.model.length > 0,
      serviceTier: json?.service_tier ?? null,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : Object.assign(new Error("OpenRouter request aborted"), { name: "AbortError", code: "AI_REQUEST_ABORTED" });
    }
    if (timedOut || err?.name === "AbortError") {
      const timeoutErr = new Error(`OpenRouter request timed out after ${effectiveTimeoutMs}ms for provider ${providerId}`);
      timeoutErr.code = "OPENROUTER_TIMEOUT";
      timeoutErr.providerId = providerId;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener?.("abort", onExternalAbort);
  }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(signal.reason instanceof Error ? signal.reason : Object.assign(new Error("AI request aborted"), { name: "AbortError", code: "AI_REQUEST_ABORTED" }));
    return;
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener?.("abort", onAbort);
    resolve();
  }, ms);
  function onAbort() {
    clearTimeout(timer);
    reject(signal.reason instanceof Error ? signal.reason : Object.assign(new Error("AI request aborted"), { name: "AbortError", code: "AI_REQUEST_ABORTED" }));
  }
  signal?.addEventListener?.("abort", onAbort, { once: true });
});

const queueAuditFinal = createAuditCapacityQueue();
export async function resilientRequest(routeName, options = {}) {
  if (resolveRouteKey(routeName) !== "auditFinalReport") return requestWithProviders(routeName, options);
  return queueAuditFinal(() => requestWithProviders(routeName, { ...options, maxRetries: 0 }), {
    signal: options.signal,
    wait: delay => sleep(delay, options.signal),
  });
}

async function requestWithProviders(routeName, {
  sessionId,
  section,
  messages,
  max_tokens = DEFAULT_MAX_TOKENS,
  temperature = DEFAULT_TEMPERATURE,
  top_p = DEFAULT_TOP_P,
  headers,
  response_format,
  timeoutMs,
  maxRetries,
  retryBaseMs,
  reasoning,
  signal,
  returnMetadata = false,
  validateContent,
  onUsage,
  beforeProviderAttempt,
} = {}) {
  const routeKey = resolveRouteKey(routeName);
  const repairRequest = prepareRepairRequest(routeKey, messages, { stage: section });
  messages = repairRequest.messages;
  const chain = getProviderChainForRoute(routeKey);
  const observeCommsRoute = commsProviderRoutingShadowEnabled()
    && commsProviderRoutingShadowRoutes.includes(routeKey) && typeof validateContent === "function"
    && ["json_object", "json_schema"].includes(response_format?.type)
    && hasStrictCommsRoutingPrivacy(routeKey, response_format)
    && parseBoolean(process.env.AI_STICKY_PROVIDER_ROUTING, false) !== true;
  const requestedMaxRetries = Number.isFinite(Number(maxRetries)) ? Number(maxRetries) : MAX_RETRIES;
  const effectiveMaxRetries = Math.min(1, Math.max(0, requestedMaxRetries));
  const effectiveRetryBaseMs = Number.isFinite(Number(retryBaseMs)) ? Number(retryBaseMs) : RETRY_BASE_MS;
  let lastErr;
  const attempted = [];
  const attemptedProviderTargets = new Set();

  const taskBudget = currentTaskRepairBudget();
  let configuredTargetsTried = 0;
  for (const providerId of chain) {
    const providerPosition = chain.indexOf(providerId) + 1;
    const provider = getProviderConfig(providerId);
    if (!provider) {
      attempted.push({ providerId, status: "misconfigured" });
      logError("ai.provider.misconfigured", { routeName, routeKey, providerId, modelEnvNames: aiConfig?.models?.[providerId]?.modelEnvNames, keyEnvNames: aiConfig?.models?.[
        providerId]?.keyEnvNames });
      continue;
    }

    const targetKey = `${provider.name}::${provider.apiKeyEnv || provider.providerId || providerId}`;
    if (attemptedProviderTargets.has(targetKey)) {
      attempted.push({ providerId, model: provider.name, status: "duplicate-alias-skipped" });
      continue;
    }
    attemptedProviderTargets.add(targetKey);
    if (configuredTargetsTried++ > 0) claimRepairAction("recoveries");

    try { safeRouteLog({ routeName, routeKey, provider: providerId, model: provider.name }); } catch {}
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : Object.assign(new Error("AI request aborted"), { name: "AbortError", code: "AI_REQUEST_ABORTED" });
    }
    const headroom = await compressForOpenRouter({ routeName, routeKey, model: provider.name, messages, signal });
    const providerMessages = headroom.messages;
    // Podcast sections use the same plain-text request profile. Reuse a proven
    // Flex shape within this task instead of spending one recovery per section.
    const portableKey = taskBudget && PODCAST_PROSE_ROUTES.has(routeKey) && !response_format
      && reasoning === undefined && !headers && getServiceTier(routeKey, provider.name) === "flex"
      ? JSON.stringify([getOpenRouterChatEndpoint(), providerId, targetKey, temperature, top_p,
        getReasoningOptions(), getOpenRouterProviderOptions({ routeKey })])
      : null;
    const learnedProfile = portableKey && taskPodcastPortable.get(taskBudget)?.get(portableKey);
    let compatibilityRelaxationUsed = Boolean(learnedProfile);
    let completionBudget = max_tokens;
    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
      if (attempt > 0) claimRepairAction("recoveries");
      const logReturnedUsage = (result, parameterMode) => {
        if (typeof onUsage === "function") {
          try {
            onUsage({
              model: result.model || provider.name,
              usage: result.usage || null,
              responseId: result.responseId,
              requestedServiceTier: result.requestedServiceTier,
              serviceTier: result.serviceTier,
              routeKey,
              provider: providerId,
            });
          } catch {}
        }
        if (shouldLogUsage()) {
          info("ai.request.usage", {
            taskRepairBudget: currentTaskRepairBudget()?.snapshot() || null,
            routeName,
            routeKey,
            provider: providerId,
            requestedModel: provider.name,
            returnedModel: result.model,
            durationMs: result.durationMs,
            requestedServiceTier: result.requestedServiceTier,
            serviceTier: result.serviceTier,
            parameterMode,
            sessionId: __sid(sessionId), section, attempt: attempt + 1,
            responseId: result.responseId, finishReason: result.finishReason,
            promptTokens: result.usage?.prompt_tokens,
            completionTokens: result.usage?.completion_tokens,
            totalTokens: result.usage?.total_tokens,
            cost: result.usage?.cost,
            reasoningTokens: result.usage?.completion_tokens_details?.reasoning_tokens,
            cachedInputTokens: result.usage?.prompt_tokens_details?.cached_tokens,
            ...getSpendLogFields({
              model: result.model || provider.name,
              assignmentEnv: provider.modelEnv,
              providerPosition,
            }),
            headroomCompressed: headroom.compressed,
            headroomTokensSaved: headroom.tokensSaved || 0,
            headroomReason: headroom.reason || null,
          });
        }
      };
      try {
        const result = await callOpenRouter({ routeKey, providerId, model: provider.name, apiKey: provider.apiKey, messages: providerMessages, max_tokens: completionBudget, temperature, top_p,
           response_format, headers, timeoutMs, reasoning: learnedProfile?.mandatoryReasoning ? { effort: "low" } : reasoning,
           signal, relaxedParameters: compatibilityRelaxationUsed, preferredPortable: Boolean(learnedProfile),
           beforeProviderAttempt, onUsage: result => logReturnedUsage(result, compatibilityRelaxationUsed ? "relaxed" : "standard") });
        if (typeof validateContent === "function") await validateContent(result.content, { routeName, routeKey, providerId, model: result.model || provider.name });
        const keyEnv = provider.apiKeyEnv || "provider-config";
        const credentialSource = `${providerId}:${keyEnv}`;
        if (!__loggedCredentialSources.has(credentialSource)) {
          __loggedCredentialSources.add(credentialSource);
          info("ai.credential.verified", {
            repo: "AIMS",
            providerId,
            model: result.model || provider.name,
            keyEnv,
            status: "used-successfully",
          });
        }
        recordProviderOutcome({ routeKey, provider: providerId, ok: true, durationMs: result.durationMs, status: "success" });
        if (observeCommsRoute && !compatibilityRelaxationUsed) {
          commsProviderRoutingShadow.record({ routeKey, provider: providerId, model: provider.name,
            outcome: result.modelReported && result.model === provider.name ? "accepted" : "other_failure",
            durationMs: result.durationMs, responseCostUsd: result.usage?.cost });
        }
        __record(sessionId, routeName, providerId, result.model || provider.name);
        __lastSuccessProvider.set(routeKey, providerId);
        __maybePrintSummary(sessionId, routeName);
        repairRequest.complete(result.content, "returned");
        return returnMetadata ? {
          content: result.content,
          finishReason: result.finishReason,
          providerId,
          model: result.model || provider.name,
          durationMs: result.durationMs,
          usage: result.usage || null,
          serviceTier: result.serviceTier || null,
          routeKey,
          headroom: {
            compressed: headroom.compressed,
            tokensBefore: headroom.tokensBefore,
            tokensAfter: headroom.tokensAfter,
            tokensSaved: headroom.tokensSaved || 0,
            compressionRatio: headroom.compressionRatio,
            reason: headroom.reason,
          },
        } : result.content;
      } catch (err) {
        lastErr = err;
        if (err?.code === "AI_PROVIDER_ATTEMPT_DENIED") { repairRequest.complete(null, "failed"); throw err; }
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : err;
        }

        if (observeCommsRoute && !compatibilityRelaxationUsed) {
          commsProviderRoutingShadow.record({ routeKey, provider: providerId, model: provider.name,
            outcome: commsProviderAttemptOutcome(err) });
        }

        // Provider routing can select an endpoint that supports the model but
        // not one of the optional request parameters. Retry the same model
        // once with the portable core payload before abandoning it. The
        // prompts still require JSON, and deterministic parsers/validators
        // remain the final authority.
        if (!compatibilityRelaxationUsed && (isParameterCompatibilityError(err) || isMandatoryReasoningError(err))) {
          claimRepairAction("recoveries");
          compatibilityRelaxationUsed = true;
          info("ai.request.parameter_relaxation", {
            routeName,
            routeKey,
            provider: providerId,
            model: provider.name,
            status: err?.status || null,
          });
          try {
            const relaxed = await callOpenRouter({
              routeKey,
              providerId,
              model: provider.name,
              apiKey: provider.apiKey,
              messages: providerMessages,
              max_tokens: completionBudget,
              response_format,
              reasoning: isMandatoryReasoningError(err) ? { effort: "low" } : reasoning,
              headers,
              timeoutMs,
              signal,
              relaxedParameters: true,
              beforeProviderAttempt,
              onUsage: result => logReturnedUsage(result, "relaxed"),
            });
            if (typeof validateContent === "function") await validateContent(relaxed.content, { routeName, routeKey, providerId, model: relaxed.model || provider.name });
            if (portableKey && relaxed.serviceTier === "flex") {
              let profiles = taskPodcastPortable.get(taskBudget);
              if (!profiles) taskPodcastPortable.set(taskBudget, profiles = new Map());
              profiles.set(portableKey, { mandatoryReasoning: isMandatoryReasoningError(err) });
            }
            recordProviderOutcome({ routeKey, provider: providerId, ok: true, durationMs: relaxed.durationMs, status: "success-relaxed" });
            __record(sessionId, routeName, providerId, relaxed.model || provider.name);
            __lastSuccessProvider.set(routeKey, providerId);
            __maybePrintSummary(sessionId, routeName);
            repairRequest.complete(relaxed.content, "returned");
            return returnMetadata ? {
              content: relaxed.content,
              finishReason: relaxed.finishReason,
              providerId,
              model: relaxed.model || provider.name,
              durationMs: relaxed.durationMs,
              usage: relaxed.usage || null,
              serviceTier: relaxed.serviceTier || null,
              routeKey,
              parameterMode: "relaxed",
              headroom: {
                compressed: headroom.compressed,
                tokensBefore: headroom.tokensBefore,
                tokensAfter: headroom.tokensAfter,
                tokensSaved: headroom.tokensSaved || 0,
                compressionRatio: headroom.compressionRatio,
                reason: headroom.reason,
              },
            } : relaxed.content;
          } catch (relaxedError) {
            lastErr = relaxedError;
            if (relaxedError?.code === "AI_PROVIDER_ATTEMPT_DENIED") { repairRequest.complete(null, "failed"); throw relaxedError; }
            if (signal?.aborted) {
              throw signal.reason instanceof Error ? signal.reason : relaxedError;
            }
            err = relaxedError;
          }
        }

        recordProviderOutcome({ routeKey, provider: providerId, ok: false, durationMs: 0, status: err?.status || err?.code || "failed" });
        attempted.push({ providerId, model: provider.name, attempt: attempt + 1, status: err?.status || err?.code || "failed", message: safeSnippet(err?.message || String(err), 500) });
        // A request that has already consumed the full timeout window should
        // fail over to the next configured provider instead of repeating the
        // same slow target for another full timeout cycle.
        if (err?.code === "AI_TRUNCATED_COMPLETION" || err?.status === "empty_completion") {
          completionBudget = Math.min(Math.max(completionBudget * 2, completionBudget + 2048), 32768);
        }
        const timedOut = err?.code === "OPENROUTER_TIMEOUT";
        const emptyCompletion = err?.status === "empty_completion";
        const invalidCompletion = err?.status === "invalid_completion" || err?.code === "AI_INVALID_STRUCTURED_OUTPUT";
        const emptyCompletionBudgetExhausted = emptyCompletion && attempt >= EMPTY_COMPLETION_RETRIES_PER_PROVIDER;
        // Comms Hub's free providers are opportunistic capacity. A shared-pool
        // rate limit or an endpoint/data-policy mismatch should immediately
        // advance to the next configured model rather than making a website
        // visitor wait through retries that cannot improve this request.
        const commsFreeUnavailable = String(routeKey || "").startsWith("commsHub")
          && String(providerId || "").startsWith("commsFree")
          && [404, 429].includes(Number(err?.status));
        const retryable = !timedOut && !invalidCompletion && !emptyCompletionBudgetExhausted && !commsFreeUnavailable && !err?.nonRetryable && attempt < effectiveMaxRetries;
        const exponentialWait = effectiveRetryBaseMs * Math.pow(2, attempt);
        const jitter = Math.floor(exponentialWait * (0.15 * Math.random()));
        const localWait = exponentialWait + jitter;
        // OpenRouter explicitly asks raw-fetch clients to honour Retry-After on
        // 429/503. Cap the sleep so a malformed provider header cannot stall a job forever.
        const wait = Math.min(120_000, Math.max(localWait, Number(err?.retryAfterMs || 0)));
        const failover = timedOut || invalidCompletion || emptyCompletionBudgetExhausted || commsFreeUnavailable;
        logError(failover ? "ai.request.provider_failover" : "ai.request.retry", {
          routeName,
          routeKey,
          provider: providerId,
          attempt: attempt + 1,
          wait: retryable ? wait : 0,
          retryable,
          failover,
          failoverReason: timedOut
            ? "timeout"
            : invalidCompletion
              ? "invalid_completion"
              : emptyCompletionBudgetExhausted
                ? "empty_completion_budget_exhausted"
                : commsFreeUnavailable
                  ? "free_provider_unavailable"
                  : undefined,
          status: err?.status,
          message: safeSnippet(err?.message || String(err), 500),
        });
        if (!retryable) break;
        await sleep(wait, signal);
      }
    }
  }

  __maybePrintSummary(sessionId, routeName);
  const err = lastErr || new Error(`All providers failed for route: ${routeKey}`);
  err.routeKey = routeKey;
  err.attemptedProviders = attempted;
  repairRequest.complete(null, "failed");
  throw err;
}

function hasStrictCommsRoutingPrivacy(routeKey, response_format = { type: "json_object" }) {
  const options = getOpenRouterProviderOptions({ routeKey, response_format });
  return options?.zdr === true && options.data_collection === "deny" && options.require_parameters === true;
}

export function getCommsProviderRoutingShadow() {
  if (!commsProviderRoutingShadowEnabled()) return { state: "disabled", changesRouting: false, routes: [] };
  const sticky = parseBoolean(process.env.AI_STICKY_PROVIDER_ROUTING, false) === true;
  return { state: "observe_only", changesRouting: false,
    routes: commsProviderRoutingShadowRoutes.map(routeKey => commsProviderRoutingShadow.assess(routeKey,
      (aiConfig.routeModels[routeKey] ?? []).slice(0, 2).map(provider => ({ provider, model: getProviderConfig(provider)?.name })),
      { strictPrivacy: hasStrictCommsRoutingPrivacy(routeKey), sticky })) };
}

export function getProviderDiagnosticsForRoute(routeName) {
  const routeKey = resolveRouteKey(routeName);
  const chain = getProviderChainForRoute(routeKey);

  return {
    routeName,
    routeKey,
    configuredProviders: chain.map((providerId) => {
      const conf = aiConfig?.models?.[providerId] || {};
      const resolvedModel = firstEnvValue(Array.isArray(conf.modelEnvNames) ? conf.modelEnvNames : []);
      const resolvedKey = firstEnvValue(Array.isArray(conf.keyEnvNames) ? conf.keyEnvNames : []);
      const modelValue = resolvedModel.value || conf.name;
      const keyValue = resolvedKey.value || conf.apiKey;
      return {
        providerId,
        model: /^openai\/gpt-5\.6-(?:sol|luna)(?:-\d{8})?$/i.test(String(modelValue || ""))
          ? "openai/gpt-5.6-luna"
          : /^openai\/gpt-6-sol(?:-\d{8})?$/i.test(String(modelValue || ""))
            ? "openai/gpt-6-luna" : modelValue || undefined,
        modelEnv: resolvedModel.name || (Array.isArray(conf.modelEnvNames) ? conf.modelEnvNames.join("|") : undefined),
        apiKeyEnv: resolvedKey.name || (Array.isArray(conf.keyEnvNames) ? conf.keyEnvNames.join("|") : undefined),
        hasModel: Boolean(modelValue),
        hasApiKey: Boolean(keyValue),
        configured: Boolean(getProviderConfig(providerId)),
        unresolvedTemplate: looksLikeTemplatePlaceholder(modelValue) || looksLikeTemplatePlaceholder(keyValue),
      };
    }),
  };
}

export default { resilientRequest, getProviderDiagnosticsForRoute };
