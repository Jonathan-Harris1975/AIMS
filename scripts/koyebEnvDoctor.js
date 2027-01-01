#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { productionHeadroomOriginAllowed } from "../services/shared/utils/headroomOrigin.js";

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_REFERENCE_PATTERN = /^\{\{\s*secret\.([A-Za-z0-9_-]+)\s*\}\}$/;
const LOOSE_SECRET_REFERENCE_PATTERN = /^\{\{\s*secret\.([^}]+?)\s*\}\}$/;
const BLOTATO_TEMPLATE_UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const BLOTATO_DEFAULT_TEMPLATE_PATH =
  "/base/v2/ai-story-video/5903fe43-514d-40ee-a060-0d6628c5f8fd/v1";

const NUMERIC_ENVS = new Set([
  "PHASE3_AUTOPUBLISH_MIN_SCORE",
  "PHASE3_SOURCE_MIN_CHARS",
  "PHASE3_MAX_SENTENCE_WORDS",
  "PHASE3_MAX_PODCAST_SENTENCE_WORDS",
  "BLOTATO_VIDEO_POLL_ATTEMPTS",
  "BLOTATO_VIDEO_POLL_INTERVAL_MS",
  "BLOTATO_VIDEO_POLL_MAX_DURATION_MS",
  "BLOTATO_POST_POLL_ATTEMPTS",
  "BLOTATO_POST_POLL_INTERVAL_MS",
  "BLOTATO_TIMEOUT_MS",
  "BLOTATO_NEWS_SHORT_MAX_TOKENS",
  "BLOTATO_FACEBOOK_PAGE_ID",
  "BLOTATO_FACEBOOK_ACCOUNT_ID",
  "BLOTATO_TIKTOK_ACCOUNT_ID",
  "BLOTATO_NEWS_DURATION_SECONDS",
  "BLOTATO_NEWS_MIN_SCRIPT_WORDS",
  "BLOTATO_NEWS_TARGET_SCRIPT_WORDS",
  "BLOTATO_NEWS_MAX_SCRIPT_WORDS",
  "BLOTATO_NEWS_MIN_SCENE_WORDS",
  "BLOTATO_RENDERED_QA_THRESHOLD",
  "BLOTATO_RENDERED_QA_FRAMES",
  "BLOTATO_RENDERED_MIN_SECONDS",
  "BLOTATO_RENDERED_MAX_SECONDS",
  "BLOTATO_RENDERED_QA_MAX_BYTES",
  "BLOTATO_RENDERED_QA_DOWNLOAD_TIMEOUT_MS",
  "ARTWORK_IMAGE_MODEL_MAX_ESCALATIONS",
  "ARTWORK_IMAGE_MODEL_MAX_ATTEMPTS",
  "AI_MAX_RETRIES",
  "AI_MAX_TOKENS",
  "AI_RETRY_BASE_MS",
  "AI_TEMPERATURE",
  "AI_TIMEOUT",
  "AI_TOP_P",
  "AI_EMPTY_COMPLETION_RETRIES_PER_PROVIDER",
  "HEADROOM_TIMEOUT_MS",
  "HEADROOM_FAILURE_THRESHOLD",
  "HEADROOM_CIRCUIT_OPEN_MS",
  "HEADROOM_MIN_INPUT_CHARS",
  "HEADROOM_TARGET_RATIO",
  "HEADROOM_PROTECT_RECENT",
  "HEADROOM_MIN_TOKENS",
  "ARTWORK_VISUAL_QA_THRESHOLD",
  "PODCAST_TARGET_MINUTES",
  "PODCAST_MAX_MINUTES",
  "BLOTATO_VIDEO_SCENE_COUNT",
  "BLOTATO_API_RETRY_ATTEMPTS",
  "BLOTATO_API_RETRY_MAX_MS",
  "BLOTATO_KEEPALIVE_INTERVAL_MS",
  "BLOTATO_PUBLISH_STAGGER_MS",
  "BLOTATO_SCRIPT_TIMEOUT_MS",
  "COMMS_HUB_MAX_WEBHOOK_BYTES",
  "COMMS_HUB_JOTFORM_TIMEOUT_MS",
  "COMMS_HUB_D1_TIMEOUT_MS",
  "COMMS_HUB_PROVIDER_RETRY_ATTEMPTS",
  "COMMS_HUB_PROVIDER_RETRY_BASE_MS",
  "COMMS_HUB_PROVIDER_RETRY_MAX_MS",
  "COMMS_HUB_ARCHIVE_POLL_MS",
  "COMMS_HUB_ARCHIVE_BATCH_SIZE",
  "COMMS_HUB_ARCHIVE_LEASE_MS",
  "COMMS_HUB_ARCHIVE_MAX_ATTEMPTS",
  "COMMS_HUB_MONTH_END_ARCHIVE_POLL_MS",
  "COMMS_HUB_MONTH_END_ARCHIVE_BATCH_SIZE",
  "COMMS_HUB_ZERNIO_WEBHOOK_RECONCILE_INTERVAL_MS",
  "COMMS_HUB_RUNTIME_SUPERVISOR_MAX_RETRY_MS",
  "COMMS_HUB_RUNTIME_SUPERVISOR_RETRY_MS",
]);

const POSITIVE_INTEGER_ENVS = new Set([
  "PHASE3_SOURCE_MIN_CHARS",
  "PHASE3_MAX_SENTENCE_WORDS",
  "PHASE3_MAX_PODCAST_SENTENCE_WORDS",
  "BLOTATO_VIDEO_POLL_ATTEMPTS",
  "BLOTATO_VIDEO_POLL_INTERVAL_MS",
  "BLOTATO_VIDEO_POLL_MAX_DURATION_MS",
  "BLOTATO_POST_POLL_ATTEMPTS",
  "BLOTATO_POST_POLL_INTERVAL_MS",
  "BLOTATO_TIMEOUT_MS",
  "BLOTATO_NEWS_SHORT_MAX_TOKENS",
  "BLOTATO_FACEBOOK_PAGE_ID",
  "BLOTATO_FACEBOOK_ACCOUNT_ID",
  "BLOTATO_TIKTOK_ACCOUNT_ID",
  "BLOTATO_NEWS_DURATION_SECONDS",
  "BLOTATO_NEWS_MIN_SCRIPT_WORDS",
  "BLOTATO_NEWS_TARGET_SCRIPT_WORDS",
  "BLOTATO_NEWS_MAX_SCRIPT_WORDS",
  "BLOTATO_NEWS_MIN_SCENE_WORDS",
  "BLOTATO_RENDERED_QA_THRESHOLD",
  "BLOTATO_RENDERED_QA_FRAMES",
  "BLOTATO_RENDERED_MIN_SECONDS",
  "BLOTATO_RENDERED_MAX_SECONDS",
  "BLOTATO_RENDERED_QA_MAX_BYTES",
  "BLOTATO_RENDERED_QA_DOWNLOAD_TIMEOUT_MS",
  "AI_MAX_TOKENS",
  "AI_TIMEOUT",
  "HEADROOM_TIMEOUT_MS",
  "HEADROOM_FAILURE_THRESHOLD",
  "HEADROOM_CIRCUIT_OPEN_MS",
  "HEADROOM_MIN_INPUT_CHARS",
  "HEADROOM_MIN_TOKENS",
  "ARTWORK_VISUAL_QA_THRESHOLD",
  "ARTWORK_VISUAL_QA_MAX_REGENERATIONS",
  "PODCAST_TARGET_MINUTES",
  "PODCAST_MAX_MINUTES",
  "BLOTATO_VIDEO_SCENE_COUNT",
  "BLOTATO_API_RETRY_ATTEMPTS",
  "BLOTATO_API_RETRY_MAX_MS",
  "BLOTATO_KEEPALIVE_INTERVAL_MS",
  "BLOTATO_PUBLISH_STAGGER_MS",
  "BLOTATO_SCRIPT_TIMEOUT_MS",
  "COMMS_HUB_MAX_WEBHOOK_BYTES",
  "COMMS_HUB_JOTFORM_TIMEOUT_MS",
  "COMMS_HUB_D1_TIMEOUT_MS",
  "COMMS_HUB_PROVIDER_RETRY_ATTEMPTS",
  "COMMS_HUB_PROVIDER_RETRY_BASE_MS",
  "COMMS_HUB_PROVIDER_RETRY_MAX_MS",
  "COMMS_HUB_ARCHIVE_POLL_MS",
  "COMMS_HUB_ARCHIVE_BATCH_SIZE",
  "COMMS_HUB_ARCHIVE_LEASE_MS",
  "COMMS_HUB_ARCHIVE_MAX_ATTEMPTS",
  "COMMS_HUB_MONTH_END_ARCHIVE_POLL_MS",
  "COMMS_HUB_MONTH_END_ARCHIVE_BATCH_SIZE",
  "COMMS_HUB_ZERNIO_WEBHOOK_RECONCILE_INTERVAL_MS",
  "COMMS_HUB_RUNTIME_SUPERVISOR_MAX_RETRY_MS",
  "COMMS_HUB_RUNTIME_SUPERVISOR_RETRY_MS",
]);

const NON_NEGATIVE_INTEGER_ENVS = new Set([
  "AI_RETRY_BASE_MS",
  "ARTWORK_VISUAL_QA_MAX_REGENERATIONS",
  "AI_EMPTY_COMPLETION_RETRIES_PER_PROVIDER",
  "HEADROOM_PROTECT_RECENT",
]);

const BOOLEAN_ENVS = new Set([
  "ALLOW_EPHEMERAL_STATE",
  "BLOTATO_YOUTUBE_NOTIFY_SUBSCRIBERS",
  "BLOTATO_INSTAGRAM_SHARE_TO_FEED",
  "BLOTATO_RSS_PREFER_R2",
  "ZERNIO_VALIDATE_TARGET_ACCOUNTS",
  "BLOTATO_TEMPLATE_VERIFY",
  "BLOTATO_TEMPLATE_AUTO_DISCOVERY",
  "BLOTATO_NEWS_JSON_RESPONSE_FORMAT",
  "BLOTATO_RENDERED_QA_ENABLED",
  "BLOTATO_RENDERED_QA_REQUIRED",
  "ARTWORK_IMAGE_MODEL_ESCALATION_ENABLED",
  "ARTWORK_IMAGE_MODEL_FALLBACK_ENABLED",
  "ARTWORK_VISUAL_QA_ENABLED",
  "ARTWORK_VISUAL_QA_REQUIRED",
  "ARTWORK_IMAGE_CONFIG_ENABLED",
  "HEADROOM_ENABLED",
  "HEADROOM_REQUIRED",
  "HEADROOM_COMPRESS_ALLOW_REMOTE",
  "HEADROOM_COMPRESS_USER_MESSAGES",
  "HEADROOM_COMPRESS_SYSTEM_MESSAGES",
  "HEADROOM_LOG_SAVINGS",
  "HEADROOM_STATELESS",
  "HEADROOM_TELEMETRY",
  "BLOTATO_STEP0_PREFLIGHT_ENABLED",
  "BLOTATO_PREFLIGHT_REQUIRE_LISTED_ACCOUNTS",
  "BLOTATO_PREFLIGHT_REQUIRE_LISTED_SUBACCOUNTS",
  "BLOTATO_KEEPALIVE_ENABLED",
  "BLOTATO_PUBLISH_SEQUENTIAL",
  "BLOTATO_REQUIRE_ALL_CHANNELS",
  "BLOTATO_ALLOW_PUBLIC_PUBLISH_HOOKS",
  "CLOUDFLARE_PURGE_ALLOW_PUBLIC",
  "BLOTATO_TIKTOK_DISABLED_COMMENTS",
  "BLOTATO_TIKTOK_DISABLED_DUET",
  "BLOTATO_TIKTOK_DISABLED_STITCH",
  "BLOTATO_TIKTOK_IS_BRANDED_CONTENT",
  "BLOTATO_TIKTOK_IS_YOUR_BRAND",
  "BLOTATO_TIKTOK_IS_AI_GENERATED",
  "COMMS_HUB_ENABLED",
  "COMMS_HUB_ARCHIVE_WORKER_ENABLED",
  "COMMS_HUB_MONTH_END_ARCHIVE_ENABLED",
  "COMMS_HUB_ZERNIO_WEBHOOK_RECONCILE_ENABLED",
  "COMMS_HUB_RUNTIME_SUPERVISOR_ENABLED",
]);

const URL_ENVS = new Set([
  "APP_URL",
  "BLOTATO_API_BASE",
  "BLOTATO_NEWS_RSS_URL",
  "BLOG_FALLBACK_IMAGE_URL",
  "BLOG_SOCIAL_FALLBACK_IMAGE_URL",
  "BLOG_SOCIAL_PUBLIC_BASE_URL",
  "BLOG_SOCIAL_PUBLIC_POSTS_BASE_URL",
  "FEED_URL",
  "GOOGLE_SHEET_ID",
  "ZERNIO_API_BASE_URL",
  "OPENROUTER_API_BASE",
  "OPENROUTER_BASE_URL",
  "OPENROUTER_SITE_URL",
  "HEADROOM_BASE_URL",
  "PODCAST_EPISODE_BASE_URL",
  "PODCAST_FALLBACK_IMAGE_URL",
  "PODCAST_FUNDING_URL",
  "PODCAST_IMAGE_URL",
  "PODCAST_INTRO_URL",
  "PODCAST_LINK",
  "PODCAST_OUTRO_URL",
  "PODCAST_RSS_FEED_URL",
  "PODCAST_TRANSCRIPT_HTML_BASE_URL",
  "R2_ENDPOINT",
  "R2_PUBLIC_BASE_URL_ART",
  "R2_PUBLIC_BASE_URL_AUDITS",
  "R2_PUBLIC_BASE_URL_BLOG",
  "R2_PUBLIC_BASE_URL_BLOG_IMAGES",
  "R2_PUBLIC_BASE_URL_BLOG_RSS",
  "R2_PUBLIC_BASE_URL_BRAND_ASSETS",
  "R2_PUBLIC_BASE_URL_CHUNKS",
  "R2_PUBLIC_BASE_URL_EDITED_AUDIO",
  "R2_PUBLIC_BASE_URL_MERGE",
  "R2_PUBLIC_BASE_URL_META",
  "R2_PUBLIC_BASE_URL_META_SYSTEM",
  "R2_PUBLIC_BASE_URL_PODCAST",
  "R2_PUBLIC_BASE_URL_PODCAST_RSS",
  "R2_PUBLIC_BASE_URL_RAW_TEXT",
  "R2_PUBLIC_BASE_URL_RSS",
  "R2_PUBLIC_BASE_URL_TRANSCRIPT",
  "R2_PUBLIC_BASE_URL_TRANSCRIPT_HTML",
  "R2_PUBLIC_BASE_URL_COMMS_HUB",
  "JOTFORM_API_BASE_URL",
  "SITE_BASE_URL",
]);
const VALID_BOOLEAN_VALUES = new Set(["1", "0", "true", "false", "yes", "no", "on", "off"]);
const VALID_STATE_BACKENDS = new Set(["auto", "r2", "local", "file", "filesystem"]);
const VALID_CHANNELS = new Set(["instagram", "youtube", "tiktok", "facebook", "linkedin", "threads", "twitter"]);
const VALID_YOUTUBE_PRIVACY = new Set(["public", "private", "unlisted"]);
const VALID_RSS_PICK_MODES = new Set(["latest", "random"]);
const VALID_HEADROOM_MODES = new Set(["cache", "token"]);
const VALID_HEADROOM_SAVINGS_PROFILES = new Set(["coding", "balanced", "agent-90", "general"]);
const VALID_HEADROOM_KOMPRESS_BACKENDS = new Set(["disabled", "auto", "onnx", "onnx_cpu", "onnx_coreml", "pytorch", "pytorch_mps", "cpu", "coreml", "mps", "torch", "torch_mps"]);

function clean(value) {
  return String(value ?? "").trim();
}

function isCommentOrBlank(line) {
  const trimmed = clean(line);
  return !trimmed || trimmed.startsWith("#");
}

export function parseEnvLines(raw) {
  const entries = [];
  const errors = [];
  const seen = new Map();

  String(raw || "")
    .split(/\r?\n/)
    .forEach((line, index) => {
      const lineNumber = index + 1;
      if (isCommentOrBlank(line)) return;

      const eqIndex = line.indexOf("=");
      if (eqIndex < 1) {
        errors.push({ line: lineNumber, key: null, message: "Env line must use KEY=VALUE format" });
        return;
      }

      const key = line.slice(0, eqIndex).trim();
      const value = line.slice(eqIndex + 1).trim();
      entries.push({ line: lineNumber, key, value, raw: line });

      if (!ENV_KEY_PATTERN.test(key)) {
        errors.push({ line: lineNumber, key, message: `Invalid env key: ${key}` });
      }

      if (seen.has(key)) {
        errors.push({ line: lineNumber, key, message: `Duplicate env key also seen on line ${seen.get(key)}` });
      } else {
        seen.set(key, lineNumber);
      }
    });

  return { entries, errors };
}

function validateNotTruncated({ key, value, line }, errors) {
  const raw = clean(value);
  if (!raw.includes("...")) return;

  errors.push({
    line,
    key,
    message:
      key === "BLOTATO_NEWS_TEMPLATE_ID"
        ? `${key} is truncated. Use the full value: ${BLOTATO_DEFAULT_TEMPLATE_PATH}`
        : `${key} appears truncated because it contains literal ...; use the verified full value`,
  });
}

function validateSecretReference({ key, value, line }, errors) {
  const cleaned = clean(value);
  if (!LOOSE_SECRET_REFERENCE_PATTERN.test(cleaned)) return;

  if (!SECRET_REFERENCE_PATTERN.test(cleaned)) {
    errors.push({
      line,
      key,
      message:
        `Invalid Koyeb secret reference for ${key}; use {{ secret.SECRET_NAME }} or {{secret.SECRET_NAME}} with letters, numbers, underscores or hyphens only`,
    });
  }
}

function validateNumber({ key, value, line }, errors) {
  if (!NUMERIC_ENVS.has(key)) return;
  const raw = clean(value);
  if (!raw) return;
  const number = Number(raw);

  if (!Number.isFinite(number)) {
    errors.push({ line, key, message: `${key} must be numeric` });
    return;
  }

  if (POSITIVE_INTEGER_ENVS.has(key) && (!Number.isInteger(number) || number <= 0)) {
    errors.push({ line, key, message: `${key} must be a positive integer` });
  }

  if (NON_NEGATIVE_INTEGER_ENVS.has(key) && (!Number.isInteger(number) || number < 0)) {
    errors.push({ line, key, message: `${key} must be a non-negative integer` });
  }

  if (key === "AI_TEMPERATURE" && (number < 0 || number > 2)) {
    errors.push({ line, key, message: `${key} must be between 0 and 2` });
  }

  if (key === "AI_TOP_P" && (number < 0 || number > 1)) {
    errors.push({ line, key, message: `${key} must be between 0 and 1` });
  }

  if (key === "HEADROOM_TIMEOUT_MS" && number < 100) {
    errors.push({ line, key, message: `${key} must be at least 100` });
  }

  if (key === "HEADROOM_CIRCUIT_OPEN_MS" && number < 100) {
    errors.push({ line, key, message: `${key} must be at least 100` });
  }

  if (key === "HEADROOM_TARGET_RATIO" && (number < 0.05 || number > 1)) {
    errors.push({ line, key, message: `${key} must be between 0.05 and 1` });
  }

  if (key === "PHASE3_AUTOPUBLISH_MIN_SCORE" && (number < 0 || number > 100)) {
    errors.push({ line, key, message: `${key} must be between 0 and 100` });
  }

  if (key === "BLOTATO_NEWS_DURATION_SECONDS" && (number < 35 || number > 55)) {
    errors.push({ line, key, message: `${key} must be between 35 and 55` });
  }

  if (key === "PODCAST_TARGET_MINUTES" && (number < 30 || number > 70)) {
    errors.push({ line, key, message: `${key} must be between 30 and 70` });
  }
  if (key === "PODCAST_MAX_MINUTES" && (number < 60 || number > 70)) {
    errors.push({ line, key, message: `${key} must be between 60 and 70` });
  }

  if (["BLOTATO_RENDERED_QA_THRESHOLD", "ARTWORK_VISUAL_QA_THRESHOLD"].includes(key) && (number < 1 || number > 100)) {
    errors.push({ line, key, message: `${key} must be between 1 and 100` });
  }

  if (key === "ARTWORK_IMAGE_MODEL_MAX_ATTEMPTS" && (number < 1 || number > 3)) {
    errors.push({ line, key, message: `${key} must be between 1 and 3` });
  }
  if (key === "ARTWORK_IMAGE_MODEL_MAX_ESCALATIONS" && (number < 0 || number > 2)) {
    errors.push({ line, key, message: `${key} must be between 0 and 2` });
  }

  if (key === "BLOTATO_RENDERED_QA_FRAMES" && (number < 4 || number > 12)) {
    errors.push({ line, key, message: `${key} must be between 4 and 12` });
  }

  if (["BLOTATO_RENDERED_MIN_SECONDS", "BLOTATO_RENDERED_MAX_SECONDS"].includes(key) && (number < 30 || number > 60)) {
    errors.push({ line, key, message: `${key} must be between 30 and 60` });
  }

  if (["BLOTATO_NEWS_MIN_SCRIPT_WORDS", "BLOTATO_NEWS_TARGET_SCRIPT_WORDS", "BLOTATO_NEWS_MAX_SCRIPT_WORDS", "BLOTATO_NEWS_MIN_SCENE_WORDS"].includes(key) && (number < 60 || number > 180)) {
    errors.push({ line, key, message: `${key} must be between 60 and 180` });
  }
}

function validateBoolean({ key, value, line }, errors) {
  if (!BOOLEAN_ENVS.has(key)) return;
  if (!VALID_BOOLEAN_VALUES.has(clean(value).toLowerCase())) {
    errors.push({ line, key, message: `${key} must be a boolean-like value` });
  }
}

function validateImageModelStrategy({ key, value, line }, errors) {
  if (key !== "ARTWORK_IMAGE_MODEL_STRATEGY") return;
  if (!["existing-first", "quality-first", "existing-only"].includes(clean(value).toLowerCase())) {
    errors.push({ line, key, message: `${key} must be existing-first, quality-first, or existing-only` });
  }
}

function validateUrl({ key, value, line }, errors) {
  if (!URL_ENVS.has(key)) return;
  const raw = clean(value);
  if (!raw) return;

  try {
    const parsed = new URL(raw);
    if (!/^https?:$/.test(parsed.protocol)) {
      errors.push({ line, key, message: `${key} must use http or https` });
    }

    if (parsed.hostname && !/^[A-Za-z0-9.-]+$/.test(parsed.hostname)
        && !(key === "HEADROOM_BASE_URL" && parsed.hostname === "[::1]")) {
      errors.push({ line, key, message: `${key} has an invalid URL hostname` });
    }
  } catch {
    errors.push({ line, key, message: `${key} must be a valid URL` });
  }
}

function validateTemplate({ key, value, line }, errors) {
  if (key !== "BLOTATO_NEWS_TEMPLATE_ID") return;
  const raw = clean(value);
  if (!raw) return;

  if (!BLOTATO_TEMPLATE_UUID_PATTERN.test(raw)) {
    errors.push({ line, key, message: `${key} must include a Blotato template UUID` });
    return;
  }

  if (raw.includes("/") && !raw.startsWith("/base/v2/")) {
    errors.push({
      line,
      key,
      message: `${key} must be either a bare Blotato template UUID or a full /base/v2/... template path`,
    });
  }
}

function validateEnum({ key, value, line }, errors) {
  const raw = clean(value).toLowerCase();
  if (!raw) return;

  if (key === "STATE_BACKEND" && !VALID_STATE_BACKENDS.has(raw)) {
    errors.push({ line, key, message: `${key} must be one of: ${[...VALID_STATE_BACKENDS].join(", ")}` });
  }

  if (key === "BLOTATO_YOUTUBE_PRIVACY_STATUS" && !VALID_YOUTUBE_PRIVACY.has(raw)) {
    errors.push({ line, key, message: `${key} must be one of: ${[...VALID_YOUTUBE_PRIVACY].join(", ")}` });
  }

  if (key === "BLOTATO_RSS_PICK_MODE" && !VALID_RSS_PICK_MODES.has(raw)) {
    errors.push({ line, key, message: `${key} must be one of: ${[...VALID_RSS_PICK_MODES].join(", ")}` });
  }

  if (key === "HEADROOM_MODE" && !VALID_HEADROOM_MODES.has(raw)) {
    errors.push({ line, key, message: `${key} must be one of: ${[...VALID_HEADROOM_MODES].join(", ")}` });
  }

  if (key === "HEADROOM_SAVINGS_PROFILE" && !VALID_HEADROOM_SAVINGS_PROFILES.has(raw)) {
    errors.push({ line, key, message: `${key} must be one of: ${[...VALID_HEADROOM_SAVINGS_PROFILES].join(", ")}` });
  }

  if (key === "HEADROOM_KOMPRESS_BACKEND" && !VALID_HEADROOM_KOMPRESS_BACKENDS.has(raw)) {
    errors.push({ line, key, message: `${key} is not a supported Headroom Kompress backend` });
  }

  if (key === "BLOTATO_DEFAULT_CHANNELS") {
    const channels = raw.split(",").map((item) => item.trim()).filter(Boolean);
    if (!channels.length) {
      errors.push({ line, key, message: `${key} must include at least one channel` });
      return;
    }

    const invalid = channels.filter((channel) => !VALID_CHANNELS.has(channel));
    if (invalid.length) {
      errors.push({ line, key, message: `${key} includes unsupported channel(s): ${invalid.join(", ")}` });
    }
  }
}

export function validateEnvEntries(entries) {
  const errors = [];

  for (const entry of entries) {
    if (clean(entry.value).includes("...")) {
      validateNotTruncated(entry, errors);
      continue;
    }

    validateSecretReference(entry, errors);
    validateNumber(entry, errors);
    validateBoolean(entry, errors);
    validateImageModelStrategy(entry, errors);
    validateUrl(entry, errors);
    validateTemplate(entry, errors);
    validateEnum(entry, errors);
  }

  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const headroomEnabled = ["1", "true", "yes", "on"].includes(clean(byKey.get("HEADROOM_ENABLED")?.value).toLowerCase());
  const headroomRequired = ["1", "true", "yes", "on"].includes(clean(byKey.get("HEADROOM_REQUIRED")?.value).toLowerCase());
  if (headroomRequired && !headroomEnabled) {
    errors.push({
      line: byKey.get("HEADROOM_REQUIRED")?.line ?? null,
      key: "HEADROOM_REQUIRED",
      message: "HEADROOM_REQUIRED=true requires HEADROOM_ENABLED=true",
    });
  }
  if (headroomEnabled) {
    const enabledEntry = byKey.get("HEADROOM_ENABLED");
    const baseUrl = clean(byKey.get("HEADROOM_BASE_URL")?.value);
    const production = !["development", "test"].includes(clean(byKey.get("NODE_ENV")?.value).toLowerCase());
    const dedicatedToken = clean(byKey.get("HEADROOM_PROXY_TOKEN")?.value);
    const proxyToken = dedicatedToken || clean(byKey.get("HEADROOM_API_KEY")?.value);
    const aimsToken = clean(byKey.get("AIMS_API_KEY")?.value);
    const secretIdentity = (value) => {
      const ref = SECRET_REFERENCE_PATTERN.exec(value);
      return ref ? `reference:${ref[1]}` : `literal:${value}`;
    };
    if (!baseUrl) {
      errors.push({ line: enabledEntry?.line ?? null, key: "HEADROOM_BASE_URL", message: "HEADROOM_BASE_URL is required when HEADROOM_ENABLED=true" });
    } else if (production) {
      if (!productionHeadroomOriginAllowed(baseUrl)) {
        errors.push({ line: enabledEntry?.line ?? null, key: "HEADROOM_BASE_URL", message: "Production Headroom must use the approved private companion origin on port 8787" });
      }
      if (!dedicatedToken || (aimsToken && secretIdentity(dedicatedToken) === secretIdentity(aimsToken))) {
        errors.push({ line: enabledEntry?.line ?? null, key: "HEADROOM_PROXY_TOKEN", message: "Production Headroom requires a dedicated HEADROOM_PROXY_TOKEN, not HEADROOM_API_KEY or AIMS_API_KEY" });
      }
    } else {
      try {
        const host = new URL(baseUrl).hostname.toLowerCase();
        const loopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
        if (!loopback && !proxyToken) {
          errors.push({ line: enabledEntry?.line ?? null, key: "HEADROOM_PROXY_TOKEN", message: "HEADROOM_PROXY_TOKEN (or HEADROOM_API_KEY) is required for a non-loopback Headroom service" });
        }
      } catch {
        // validateUrl reports malformed HEADROOM_BASE_URL values.
      }
    }
  }

  return errors;
}

export function validateEnvObject(env = process.env) {
  const entries = Object.entries(env).map(([key, value]) => ({ key, value, line: null, raw: `${key}=${value}` }));
  return validateEnvEntries(entries);
}

export async function validateEnvFile(filePath) {
  const raw = await readFile(filePath, "utf8");
  const parsed = parseEnvLines(raw);
  const validationErrors = validateEnvEntries(parsed.entries);
  return {
    entries: parsed.entries,
    errors: [...parsed.errors, ...validationErrors],
  };
}

function formatError(error) {
  const location = error.line ? `line ${error.line}` : "process.env";
  const key = error.key ? ` ${error.key}` : "";
  return `${location}${key}: ${error.message}`;
}

async function main() {
  const filePath = process.argv[2];
  const result = filePath
    ? await validateEnvFile(filePath)
    : { entries: Object.entries(process.env), errors: validateEnvObject(process.env) };

  if (result.errors.length) {
    console.error("❌ Koyeb env doctor found blocking env issue(s):");
    for (const err of result.errors) {
      console.error(` - ${formatError(err)}`);
    }
    process.exit(1);
  }

  console.log(`✅ Koyeb env doctor passed${filePath ? ` for ${filePath}` : ""}`);
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  main().catch((err) => {
    console.error("❌ Koyeb env doctor failed");
    console.error(err?.stack || err?.message || String(err));
    process.exit(1);
  });
}
