import test from "node:test";
import assert from "node:assert/strict";
import { parseEnvLines, validateEnvEntries, validateEnvObject, validateEnvFile } from "../scripts/koyebEnvDoctor.js";

test("koyeb env doctor accepts Koyeb bulk-edit secret references", () => {
  const { entries } = parseEnvLines("BLOTATO_API_KEY={{ secret.BLOTATO_API_KEY }}\n");

  assert.deepEqual(validateEnvEntries(entries), []);
});

test("koyeb env doctor accepts compact CLI secret references", () => {
  const { entries } = parseEnvLines("BLOTATO_API_KEY={{secret.BLOTATO_API_KEY}}\n");

  assert.deepEqual(validateEnvEntries(entries), []);
});

test("koyeb env doctor accepts hyphenated Koyeb secret names", () => {
  const { entries } = parseEnvLines("D1_API_KEY={{ secret.CF-database-hive-API }}\n");

  assert.deepEqual(validateEnvEntries(entries), []);
});

test("koyeb env doctor rejects invalid secret names", () => {
  const { entries } = parseEnvLines("BLOTATO_API_KEY={{ secret.BLOTATO/API/KEY }}\n");
  const errors = validateEnvEntries(entries);

  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Invalid Koyeb secret reference/i);
});

test("koyeb env doctor rejects truncated Blotato template ids", () => {
  const { entries } = parseEnvLines(
    "BLOTATO_NEWS_TEMPLATE_ID=/base/v2/ai-story-video/5903fe43-514d-40ee-a060-0d662...\n"
  );
  const errors = validateEnvEntries(entries);

  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /truncated/i);
});


test("koyeb env doctor rejects generic truncated env values", () => {
  const { entries } = parseEnvLines("PODCAST_RSS_FEED_URL=https://podcast-rss-feeds.jonathan-harris.online/turing-...\n");
  const errors = validateEnvEntries(entries);

  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /truncated/i);
});

test("koyeb env doctor rejects malformed URL hostnames", () => {
  const { entries } = parseEnvLines("R2_PUBLIC_BASE_URL_META_SYSTEM=https://pub-f1af4f)6cf4c14d58abaf43112176431b.r2.dev\n");
  const errors = validateEnvEntries(entries);

  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /invalid URL hostname/i);
});

test("koyeb env doctor validates the narrowed Blotato/state env set", () => {
  const errors = validateEnvObject({
    PHASE3_AUTOPUBLISH_MIN_SCORE: "85",
    PHASE3_SOURCE_MIN_CHARS: "180",
    PHASE3_MAX_SENTENCE_WORDS: "34",
    PHASE3_MAX_PODCAST_SENTENCE_WORDS: "26",
    STATE_BACKEND: "auto",
    ALLOW_EPHEMERAL_STATE: "false",
    BLOTATO_DEFAULT_CHANNELS: "instagram,youtube",
    BLOTATO_YOUTUBE_PRIVACY_STATUS: "public",
    BLOTATO_YOUTUBE_NOTIFY_SUBSCRIBERS: "false",
    BLOTATO_INSTAGRAM_SHARE_TO_FEED: "true",
    BLOTATO_NEWS_TEMPLATE_ID: "/base/v2/ai-story-video/5903fe43-514d-40ee-a060-0d6628c5f8fd/v1",
    BLOTATO_TEMPLATE_ID_MODE: "path",
    BLOTATO_TEMPLATE_VERIFY: "true",
    BLOTATO_TEMPLATE_AUTO_DISCOVERY: "true",
    BLOTATO_NEWS_TEMPLATE_SEARCH: "AI Video with AI Voice,AI Story Video,AI Voice,Story Video",
    BLOTATO_USE_MANUAL_TEMPLATE_INPUTS: "false",
    BLOTATO_VIDEO_SCENE_COUNT: "7",
    BLOTATO_LOW_COST_IMAGE_MODEL_LABEL: "flux schnell",
    BLOTATO_LOW_COST_VIDEO_MODEL_LABEL: "framepack",
    BLOTATO_MAX_EXPECTED_CREDITS: "70",
    BLOTATO_VIDEO_FINAL_GRACE_MS: "15000",
    BLOTATO_VIDEO_POLL_PROGRESS_EVERY: "30",
    BLOTATO_NEWS_JSON_RESPONSE_FORMAT: "true",
    BLOTATO_API_RETRY_ATTEMPTS: "3",
    BLOTATO_API_RETRY_BASE_MS: "1000",
    BLOTATO_API_RETRY_MAX_MS: "12000",
    BLOTATO_REQUIRE_ALL_CHANNELS: "false",
    BLOTATO_TIKTOK_PRIVACY_LEVEL: "PUBLIC_TO_EVERYONE",
    BLOTATO_TIKTOK_DISABLED_COMMENTS: "false",
    BLOTATO_TIKTOK_DISABLED_DUET: "false",
    BLOTATO_TIKTOK_DISABLED_STITCH: "false",
    BLOTATO_TIKTOK_IS_BRANDED_CONTENT: "false",
    BLOTATO_TIKTOK_IS_YOUR_BRAND: "false",
    BLOTATO_TIKTOK_IS_AI_GENERATED: "true",
    BLOTATO_VIDEO_POLL_ATTEMPTS: "720",
    BLOTATO_VIDEO_POLL_INTERVAL_MS: "5000",
    BLOTATO_POST_POLL_ATTEMPTS: "120",
    BLOTATO_POST_POLL_INTERVAL_MS: "3000",
    BLOTATO_INSTAGRAM_ACCOUNT_ID: "48812",
    BLOTATO_YOUTUBE_ACCOUNT_ID: "37622",
    BLOTATO_API_KEY: "{{ secret.BLOTATO_API_KEY }}",
    BLOTATO_API_BASE: "https://backend.blotato.com/v2",
    BLOTATO_TIMEOUT_MS: "30000",
    BLOTATO_NEWS_SHORT_MAX_TOKENS: "2200",
    BLOTATO_NEWS_RSS_URL: "https://ai-news.jonathan-harris.online/feed.xml",
    BLOTATO_RSS_PREFER_R2: "true",
    BLOTATO_RSS_BUCKET_ALIAS: "rss",
    BLOTATO_RSS_JSON_KEY: "feed.json",
    BLOTATO_RSS_PICK_MODE: "latest",
  });

  assert.deepEqual(errors, []);
});

test("koyeb env doctor rejects invalid core AI and Headroom numeric values", () => {
  const errors = validateEnvObject({
    AI_MAX_RETRIES: "banana",
    AI_MAX_TOKENS: "0",
    AI_RETRY_BASE_MS: "-1",
    AI_TEMPERATURE: "3",
    AI_TIMEOUT: "0",
    AI_TOP_P: "1.5",
    HEADROOM_TIMEOUT_MS: "0",
    HEADROOM_FAILURE_THRESHOLD: "0",
    HEADROOM_CIRCUIT_OPEN_MS: "0",
    HEADROOM_MIN_INPUT_CHARS: "0",
    HEADROOM_TARGET_RATIO: "1.5",
    HEADROOM_PROTECT_RECENT: "-1",
  });

  assert.ok(errors.some((error) => error.key === "AI_MAX_RETRIES" && /numeric/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "AI_MAX_TOKENS" && /positive integer/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "AI_RETRY_BASE_MS" && /non-negative integer/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "AI_TEMPERATURE" && /between 0 and 2/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "AI_TIMEOUT" && /positive integer/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "AI_TOP_P" && /between 0 and 1/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "HEADROOM_TIMEOUT_MS" && /positive integer/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "HEADROOM_FAILURE_THRESHOLD" && /positive integer/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "HEADROOM_CIRCUIT_OPEN_MS" && /positive integer/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "HEADROOM_MIN_INPUT_CHARS" && /positive integer/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "HEADROOM_TARGET_RATIO" && /between 0.05 and 1/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "HEADROOM_PROTECT_RECENT" && /non-negative integer/i.test(error.message)));
});

test("koyeb env doctor allows bounded core AI retry counts including zero where runtime supports it", () => {
  const zeroRetries = validateEnvObject({ AI_MAX_RETRIES: "0" });
  assert.equal(zeroRetries.some((error) => error.key === "AI_MAX_RETRIES"), false);

  const valid = validateEnvObject({
    AI_MAX_RETRIES: "2",
    AI_RETRY_BASE_MS: "0",
    AI_EMPTY_COMPLETION_RETRIES_PER_PROVIDER: "0",
    HEADROOM_PROTECT_RECENT: "0",
  });
  assert.deepEqual(valid, []);
});

test("koyeb env doctor reports out-of-range podcast duration settings", () => {
  const errors = validateEnvObject({ PODCAST_TARGET_MINUTES: "10", PODCAST_MAX_MINUTES: "90" });
  assert.ok(errors.some((error) => error.key === "PODCAST_TARGET_MINUTES" && /between 30 and 70/i.test(error.message)));
  assert.ok(errors.some((error) => error.key === "PODCAST_MAX_MINUTES" && /between 60 and 70/i.test(error.message)));
});


test("koyeb env doctor requires a reachable Headroom configuration when enabled", () => {
  const missingBase = validateEnvObject({ HEADROOM_ENABLED: "true" });
  assert.ok(missingBase.some((error) => error.key === "HEADROOM_BASE_URL"));

  const missingToken = validateEnvObject({
    HEADROOM_ENABLED: "true",
    HEADROOM_BASE_URL: "http://headroom:8787",
  });
  assert.ok(missingToken.some((error) => error.key === "HEADROOM_PROXY_TOKEN"));

  const configured = validateEnvObject({
    HEADROOM_ENABLED: "true",
    HEADROOM_BASE_URL: "http://headroom:8787",
    HEADROOM_PROXY_TOKEN: "{{ secret.HEADROOM_PROXY_TOKEN }}",
    HEADROOM_TARGET_RATIO: "0.30",
  });
  assert.deepEqual(configured, []);
});


test("koyeb env doctor rejects required Headroom when compression is disabled", () => {
  const errors = validateEnvObject({
    HEADROOM_ENABLED: "false",
    HEADROOM_REQUIRED: "true",
  });
  assert.ok(errors.some((error) => error.key === "HEADROOM_REQUIRED" && /requires HEADROOM_ENABLED=true/i.test(error.message)));
});

test("production Koyeb Headroom preflight enforces the same private origin and dedicated credential as runtime", () => {
  const env = { HEADROOM_ENABLED: "true", HEADROOM_BASE_URL: "http://headroom.zeroth-kara.internal:8787",
    HEADROOM_PROXY_TOKEN: "{{ secret.HEADROOM_PROXY_TOKEN }}", AIMS_API_KEY: "{{ secret.AIMS_API_KEY }}" };
  assert.deepEqual(validateEnvObject(env), []);
  assert.deepEqual(validateEnvObject({ ...env, HEADROOM_BASE_URL: "http://[::1]:8787" }), []);
  for (const base of ["https://headroom.example:8787", "http://hive.liable-loreen.internal:8787",
    "http://headroom.zeroth-kara.internal:8000", "http://headroom.zeroth-kara.internal:8787/admin",
    "http://headroom.zeroth-kara.internal:8787/?x=1"]) {
    assert.ok(validateEnvObject({ ...env, HEADROOM_BASE_URL: base }).some(e => e.key === "HEADROOM_BASE_URL"));
  }
  assert.ok(validateEnvObject({ ...env, HEADROOM_PROXY_TOKEN: "", HEADROOM_API_KEY: "legacy" })
    .some(e => e.key === "HEADROOM_PROXY_TOKEN"));
  assert.ok(validateEnvObject({ ...env, HEADROOM_PROXY_TOKEN: "{{secret.AIMS_API_KEY}}" })
    .some(e => e.key === "HEADROOM_PROXY_TOKEN"));
  assert.ok(validateEnvObject({ ...env, AIMS_API_KEY: "same", HEADROOM_PROXY_TOKEN: "same" })
    .some(e => e.key === "HEADROOM_PROXY_TOKEN"));
  assert.deepEqual(validateEnvObject({ ...env, NODE_ENV: "development", HEADROOM_BASE_URL: "https://headroom.example:8787",
    HEADROOM_PROXY_TOKEN: "", HEADROOM_API_KEY: "legacy" }), []);
});

test("the existing private companion environment template passes Koyeb doctor", async () => {
  const { errors } = await validateEnvFile(new URL("../config/headroom.koyeb.env.template", import.meta.url));
  assert.deepEqual(errors, []);
});
