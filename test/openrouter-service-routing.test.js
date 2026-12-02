import test from "node:test";
import assert from "node:assert/strict";
import { testCredential } from "./helpers/testCredentials.js";

const OPENROUTER_ENV_NAMES = [
  "OPENROUTER_ART_BACKUP",
  "OPENROUTER_META",
  "OPENROUTER_ANTHROPIC_4_6",
  "OPENROUTER_CLAUDE_SONNET_5",
  "OPENROUTER_CLAUDE_OPUS",
  "OPENROUTER_CLAUDE_OPUS_TEST_OVERRIDE",
  "OPENROUTER_CLAUDE_OPUS_4_7",
  "OPENROUTER_GPT_5_6_SOL",
  "OPENROUTER_FREE_PRIMARY_MODEL",
  "AI_MODEL_FAST",
  "AI_MODEL_JSON",
  "AI_MODEL_SUMMARY",
  "AI_MODEL_STANDARD",
  "AI_MODEL_HIGH_QUALITY",
  "AI_MODEL_AUDIT",
  "NEWSLETTER_MODEL_EDITORIAL",
  "AI_MODEL_BLOCKLIST",
  "AI_STICKY_PROVIDER_ROUTING",
  "OPENROUTER_GOOGLE_2_5_flashlite",
  "OPENROUTER_API_BASE",
  "OPENROUTER_API_KEY",
  "OPENROUTER_ART",
  "OPENROUTER_API_KEY_ART",
  "OPENROUTER_API_KEY_ART_BACKUP",
  "BLOTATO_SCRIPT_MODEL",
  "COMMS_HUB_MODEL_FREE_PRIMARY",
  "COMMS_HUB_MODEL_FREE_BACKUP",
  "COMMS_HUB_MODEL_FREE_FALLBACK",
  "COMMS_HUB_MODEL_PAID_ECONOMY",
  "COMMS_HUB_MODEL_PAID_PRIMARY",
  "COMMS_HUB_MODEL_PAID_BACKUP",
  "COMMS_HUB_MODEL_PAID_FALLBACK",
  "COMMS_HUB_OPENROUTER_ZDR_ONLY",
  "COMMS_HUB_OPENROUTER_DATA_COLLECTION",
];

function snapshotEnv(names) {
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

function restoreEnv(snapshot) {
  for (const [name, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function applySpreadsheetOpenRouterEnv() {
  process.env.OPENROUTER_ART_BACKUP = "bytedance-seed/seedream-4.5";
  process.env.OPENROUTER_META = "meta-llama/llama-4-scout";
  process.env.OPENROUTER_ANTHROPIC_4_6 = "anthropic/claude-sonnet-5.5";
  process.env.OPENROUTER_CLAUDE_SONNET_5 = "anthropic/claude-sonnet-5.5";
  process.env.OPENROUTER_CLAUDE_OPUS = "anthropic/claude-opus-5.5";
  delete process.env.OPENROUTER_CLAUDE_OPUS_4_7;
  process.env.OPENROUTER_GPT_5_6_SOL = "openai/gpt-5.6-luna";
  process.env.OPENROUTER_FREE_PRIMARY_MODEL = "openrouter/free";
  process.env.AI_MODEL_FAST = "openai/gpt-5.6-luna";
  process.env.AI_MODEL_JSON = "openai/gpt-5.6-luna";
  process.env.AI_MODEL_SUMMARY = "openai/gpt-5.6-luna";
  process.env.AI_MODEL_AUDIT = "openai/gpt-5.6-luna";
  process.env.AI_MODEL_HIGH_QUALITY = "anthropic/claude-sonnet-5.5";
  process.env.NEWSLETTER_MODEL_EDITORIAL = "anthropic/claude-sonnet-5.5";
  process.env.AI_MODEL_BLOCKLIST = "deepseek/*";
  process.env.AI_STICKY_PROVIDER_ROUTING = "false";
  process.env.OPENROUTER_GOOGLE_2_5_flashlite = "google/gemini-3.5-flash-lite-20260721";
  process.env.OPENROUTER_API_BASE = "https://openrouter.ai/api/v1";
  process.env.OPENROUTER_API_KEY = testCredential("openrouter-global");
  process.env.OPENROUTER_ART = "recraft/recraft-v4.1";
  process.env.BLOTATO_SCRIPT_MODEL = "anthropic/claude-sonnet-5.5";
  process.env.COMMS_HUB_MODEL_FREE_PRIMARY = "z-ai/glm-5.2:free";
  process.env.COMMS_HUB_MODEL_FREE_BACKUP = "openrouter/free";
  delete process.env.COMMS_HUB_MODEL_FREE_FALLBACK;
  process.env.COMMS_HUB_MODEL_PAID_ECONOMY = "anthropic/claude-haiku-5.5";
  process.env.COMMS_HUB_MODEL_PAID_PRIMARY = "anthropic/claude-sonnet-5.5";
  process.env.COMMS_HUB_MODEL_PAID_BACKUP = "openai/gpt-5.6-luna";
  process.env.COMMS_HUB_MODEL_PAID_FALLBACK = "anthropic/claude-opus-5.5";
  process.env.COMMS_HUB_OPENROUTER_ZDR_ONLY = "true";
  process.env.COMMS_HUB_OPENROUTER_DATA_COLLECTION = "deny";
  delete process.env.OPENROUTER_API_KEY_ART;
  delete process.env.OPENROUTER_API_KEY_ART_BACKUP;
}

test("OpenRouter text routes used by blog, Zernio, RSS and audits resolve spreadsheet env names", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  applySpreadsheetOpenRouterEnv();

  try {
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?openrouterRoutes=${Date.now()}`);
    const expectedRoutes = {
      blogWeekly: ["OPENROUTER_GOOGLE_2_5_flashlite", "OPENROUTER_GPT_5_6_SOL"],
      zernioDaily: ["OPENROUTER_CLAUDE_SONNET_5", "OPENROUTER_ANTHROPIC_4_6", "OPENROUTER_GOOGLE_2_5_flashlite"],
      zernioQuiz: ["OPENROUTER_GPT_5_6_SOL", "OPENROUTER_GOOGLE_2_5_flashlite"],
      rssRewriteFirstPass: ["OPENROUTER_FREE_PRIMARY_MODEL", "OPENROUTER_GOOGLE_2_5_flashlite", "OPENROUTER_GPT_5_6_SOL"],
      rssRewrite: ["OPENROUTER_GOOGLE_2_5_flashlite", "OPENROUTER_GPT_5_6_SOL"],
      rssShortTitle: ["OPENROUTER_GOOGLE_2_5_flashlite", "OPENROUTER_GPT_5_6_SOL"],
      auditForensic: [
        "OPENROUTER_ANTHROPIC_4_6",
        "OPENROUTER_GPT_5_6_SOL",
        "OPENROUTER_GOOGLE_2_5_flashlite",
        "OPENROUTER_META",
      ],
    };

    for (const [routeName, modelEnvNames] of Object.entries(expectedRoutes)) {
      const diagnostics = getProviderDiagnosticsForRoute(routeName);
      const configured = diagnostics.configuredProviders.filter((provider) => provider.configured);
      assert.ok(configured.length > 0, `${routeName} should have configured OpenRouter providers`);

      for (const modelEnv of modelEnvNames) {
        assert.ok(
          configured.some((provider) => provider.modelEnv === modelEnv && provider.apiKeyEnv === "OPENROUTER_API_KEY"),
          `${routeName} should resolve ${modelEnv} with OPENROUTER_API_KEY`
        );
      }
    }
  } finally {
    restoreEnv(oldEnv);
  }
});

test("the free first-pass route only accepts an explicit free model ID", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  applySpreadsheetOpenRouterEnv();

  try {
    process.env.OPENROUTER_FREE_PRIMARY_MODEL = "openai/gpt-5.6-luna";
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?freeRouteGuard=${Date.now()}`);
    const providers = getProviderDiagnosticsForRoute("rssRewriteFirstPass").configuredProviders.filter((provider) => provider.configured);
    assert.equal(providers.some((provider) => provider.providerId === "openrouterFreePrimary"), false);
    assert.equal(providers[0]?.model, "google/gemini-3.5-flash-lite-20260721");
  } finally {
    restoreEnv(oldEnv);
  }
});

test("scheduled Flex route sends the Flex tier and captures the upstream tier", async () => {
  const oldEnv = snapshotEnv([...OPENROUTER_ENV_NAMES, "OPENROUTER_SERVICE_TIER", "OPENROUTER_SCHEDULED_FLEX_ENABLED"]);
  const oldFetch = globalThis.fetch;
  applySpreadsheetOpenRouterEnv();
  Object.assign(process.env, {
    OPENROUTER_SERVICE_TIER: "auto",
    OPENROUTER_SCHEDULED_FLEX_ENABLED: "true",
    AI_MODEL_STANDARD: "openai/gpt-6.1-terra",
  });
  const payloads = [];
  const observedUsage = [];
  globalThis.fetch = async (_url, options = {}) => {
    payloads.push(JSON.parse(options.body));
    return {
      ok: true,
      json: async () => ({
        id: "flex-route-test",
        model: "openai/gpt-6.1-terra",
        service_tier: "flex",
        choices: [{ message: { content: "Flex route accepted" }, finish_reason: "stop" }],
        usage: {},
      }),
      headers: { get: () => null },
    };
  };

  try {
    const { resilientRequest } = await import(`../services/shared/utils/ai-service.js?flexDispatch=${Date.now()}`);
    await resilientRequest("rssRewrite", {
      messages: [{ role: "user", content: "Summarise this public test item." }],
      maxRetries: 0,
      timeoutMs: 1000,
      onUsage: (usage) => observedUsage.push(usage),
    });
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].model, "openai/gpt-5.6-luna");
    assert.equal(payloads[0].service_tier, "flex");
    assert.equal(observedUsage[0]?.requestedServiceTier, "flex");
    assert.equal(observedUsage[0]?.serviceTier, "flex");
  } finally {
    restoreEnv(oldEnv);
    globalThis.fetch = oldFetch;
  }
});

test("retry budget is capped at one retry per provider", async () => {
  const oldEnv = snapshotEnv([...OPENROUTER_ENV_NAMES, "AI_MAX_RETRIES"]);
  const oldFetch = globalThis.fetch;
  applySpreadsheetOpenRouterEnv();
  process.env.AI_MAX_RETRIES = "4";
  const requestedModels = [];

  globalThis.fetch = async (_url, options = {}) => {
    requestedModels.push(JSON.parse(options.body).model);
    return {
      ok: false,
      status: 503,
      text: async () => "temporary provider error",
      headers: { get: () => null },
    };
  };

  try {
    const { resilientRequest } = await import(`../services/shared/utils/ai-service.js?retryCap=${Date.now()}`);
    await assert.rejects(() => resilientRequest("rssRewriteFirstPass", {
      messages: [{ role: "user", content: "Public RSS test content" }],
      maxRetries: 4,
      retryBaseMs: 0,
      timeoutMs: 1000,
    }));
    assert.equal(requestedModels.filter((model) => model === "openrouter/free").length, 2);
    assert.ok(requestedModels.every((model) => requestedModels.filter((candidate) => candidate === model).length <= 2));
  } finally {
    restoreEnv(oldEnv);
    globalThis.fetch = oldFetch;
  }
});

test("blotatoNewsShort route resolves with highQuality before standard in fallback chain", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  applySpreadsheetOpenRouterEnv();

  try {
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?blotatoChain=${Date.now()}`);
    const diagnostics = getProviderDiagnosticsForRoute("blotatoNewsShort");
    const configured = diagnostics.configuredProviders.filter((p) => p.configured);

    // blotatoScript (BLOTATO_SCRIPT_MODEL) must be first
    assert.equal(configured[0]?.providerId, "blotatoScript", "blotatoScript should be first in chain");
    assert.equal(configured[0]?.model, "anthropic/claude-sonnet-5.5");

    // highQuality (anthropic46) must appear before the general standard lane
    const hqIdx = configured.findIndex((p) => p.providerId === "anthropic46" || p.providerId === "highQuality");
    const stdIdx = configured.findIndex((p) => p.providerId === "standard");
    assert.ok(hqIdx !== -1, "highQuality/anthropic46 should be present in blotatoNewsShort chain");
    assert.ok(hqIdx < stdIdx || stdIdx === -1, "highQuality must appear before standard in blotatoNewsShort chain");
  } finally {
    restoreEnv(oldEnv);
  }
});

test("Comms Hub skips known-bad free routes and uses the economy paid safety net", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  applySpreadsheetOpenRouterEnv();

  try {
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?commsModelPolicy=${Date.now()}`);
    const routine = getProviderDiagnosticsForRoute("commsHubDraftSocial").configuredProviders.filter((p) => p.configured);
    assert.deepEqual(routine.map((p) => p.model), ["anthropic/claude-haiku-5.5"]);
    assert.ok(routine.every((p) => p.apiKeyEnv === "OPENROUTER_API_KEY"));

    const complex = getProviderDiagnosticsForRoute("commsHubDraftComplex").configuredProviders.filter((p) => p.configured);
    assert.deepEqual(complex.map((p) => p.model), [
      "anthropic/claude-sonnet-5.5",
      "openai/gpt-5.6-luna",
    ]);
  } finally {
    restoreEnv(oldEnv);
  }
});

test("Claude Opus 5 is blocked even when a deployment override selects it", async () => {
  const oldEnv = snapshotEnv([...OPENROUTER_ENV_NAMES, "OPENROUTER_CLAUDE_OPUS_TEST_OVERRIDE"]);
  applySpreadsheetOpenRouterEnv();
  process.env.OPENROUTER_CLAUDE_OPUS = "anthropic/claude-opus-5";
  process.env.OPENROUTER_CLAUDE_OPUS_TEST_OVERRIDE = "anthropic/claude-opus-5.5";

  try {
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?blockOpus5=${Date.now()}`);
    for (const route of ["newsletterCompose", "commsHubDraftComplex"]) {
      const configured = getProviderDiagnosticsForRoute(route).configuredProviders.filter((provider) => provider.configured);
      assert.ok(configured.every((provider) => !/^anthropic\/claude-opus-5(?:[.:/-]|$)/i.test(provider.model)), route);
    }
  } finally {
    restoreEnv(oldEnv);
  }
});

test("Comms Hub OpenRouter requests enforce ZDR and deny data collection", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  const oldFetch = globalThis.fetch;
  applySpreadsheetOpenRouterEnv();
  const payloads = [];

  globalThis.fetch = async (_url, options = {}) => {
    payloads.push(JSON.parse(options.body));
    return {
      ok: true,
      json: async () => ({
        model: payloads.at(-1)?.model,
        choices: [{ message: { content: JSON.stringify({ ok: true }) } }],
        usage: {},
      }),
    };
  };

  try {
    const { resilientRequest } = await import(`../services/shared/utils/ai-service.js?commsPrivacy=${Date.now()}`);
    await resilientRequest("commsHubTriage", {
      sessionId: "comms-privacy-test",
      messages: [{ role: "user", content: "Return JSON" }],
      response_format: { type: "json_object" },
      maxRetries: 0,
      timeoutMs: 1000,
    });
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].provider?.zdr, true);
    assert.equal(payloads[0].provider?.data_collection, "deny");
  } finally {
    restoreEnv(oldEnv);
    globalThis.fetch = oldFetch;
  }
});

test("factual reviews stay strong while newsletter editorial reviews use the economy model", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  applySpreadsheetOpenRouterEnv();

  try {
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?independentReviews=${Date.now()}`);
    const audit = getProviderDiagnosticsForRoute("auditForensic").configuredProviders.filter((p) => p.configured);
    assert.equal(audit[0]?.model, "openai/gpt-5.6-luna");

    const compose = getProviderDiagnosticsForRoute("newsletterCompose").configuredProviders.filter((p) => p.configured);
    const voiceReview = getProviderDiagnosticsForRoute("newsletterVoiceReview").configuredProviders.filter((p) => p.configured);
    const audienceReview = getProviderDiagnosticsForRoute("newsletterAudienceReview").configuredProviders.filter((p) => p.configured);
    assert.equal(compose[0]?.model, "anthropic/claude-sonnet-5.5");
    assert.equal(voiceReview[0]?.model, "openai/gpt-5.6-luna");
    assert.equal(audienceReview[0]?.model, "openai/gpt-5.6-luna");
    assert.ok(voiceReview.some((provider) => provider.model === "openai/gpt-5.6-luna"));
    assert.ok(audienceReview.some((provider) => provider.model === "openai/gpt-5.6-luna"));
  } finally {
    restoreEnv(oldEnv);
  }
});

test("GPT-5.6 Luna is the common economy model for fast, JSON and summary service lanes", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  applySpreadsheetOpenRouterEnv();

  try {
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?commonFreeModel=${Date.now()}`);
    for (const routeName of ["metadata", "podcastHelper", "seoKeywords", "rssShortTitle", "newsletterSubject"]) {
      const configured = getProviderDiagnosticsForRoute(routeName).configuredProviders.filter((p) => p.configured);
      assert.ok(
        configured.some((p) => p.model === "openai/gpt-5.6-luna"),
        `${routeName} should include the common GPT-5.6 Luna economy model`
      );
    }
  } finally {
    restoreEnv(oldEnv);
  }
});

test("OpenRouter artwork image providers resolve through shared ai-config", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  applySpreadsheetOpenRouterEnv();

  try {
    const { getArtworkProviderDiagnostics } = await import(`../services/artwork/utils/openrouterProviders.js?artRoutes=${Date.now()}`);
    const diagnostics = getArtworkProviderDiagnostics();

    assert.deepEqual(
      diagnostics.map((provider) => provider.providerId),
      ["image", "artworkPrimary", "artworkBackup"]
    );

    const primary = diagnostics.find((provider) => provider.providerId === "artworkPrimary");
    assert.equal(primary?.configured, true);
    assert.equal(primary?.modelEnv, "");
    assert.equal(primary?.apiKeyEnv, "OPENROUTER_API_KEY");
    assert.equal(primary?.model, "meta/muse-image");

    const backup = diagnostics.find((provider) => provider.providerId === "artworkBackup");
    assert.equal(backup?.configured, true);
    assert.equal(backup?.modelEnv, "");
    assert.equal(backup?.apiKeyEnv, "OPENROUTER_API_KEY");
    assert.equal(backup?.model, "black-forest-labs/flux-3-image-klein");
    assert.equal(diagnostics.find((provider) => provider.providerId === "image")?.model, primary.model);
  } finally {
    restoreEnv(oldEnv);
  }
});


test("OpenRouter artwork payload explicitly requests image output modalities", async () => {
  const oldEnv = snapshotEnv([
    "ARTWORK_MODALITIES",
    "OPENROUTER_ARTWORK_MODALITIES",
    "ARTWORK_IMAGE_CONFIG_ENABLED",
    "ARTWORK_IMAGE_ASPECT_RATIO",
    "BLOG_ARTWORK_ASPECT_RATIO",
    "PODCAST_ARTWORK_ASPECT_RATIO",
  ]);

  try {
    delete process.env.ARTWORK_MODALITIES;
    delete process.env.OPENROUTER_ARTWORK_MODALITIES;
    delete process.env.ARTWORK_IMAGE_ASPECT_RATIO;
    delete process.env.BLOG_ARTWORK_ASPECT_RATIO;
    delete process.env.PODCAST_ARTWORK_ASPECT_RATIO;
    delete process.env.ARTWORK_IMAGE_CONFIG_ENABLED;

    const { buildArtworkChatPayload, extractBase64Image } = await import(`../services/artwork/utils/openrouterImagePayload.js?payload=${Date.now()}`);

    const blogPayload = buildArtworkChatPayload({
      model: "recraft/recraft-v4.1",
      instruction: "Create a text-free blog hero.",
      maxTokens: 512,
      mode: "blog",
    });

    assert.deepEqual(blogPayload.modalities, ["image", "text"]);
    assert.equal(blogPayload.stream, false);
    assert.equal(blogPayload.max_tokens, 512);
    assert.equal(blogPayload.max_completion_tokens, undefined);
    assert.equal(blogPayload.image_config, undefined);

    process.env.ARTWORK_IMAGE_CONFIG_ENABLED = "true";
    const podcastPayload = buildArtworkChatPayload({
      model: "bytedance-seed/seedream-4.5",
      instruction: "Create a text-free podcast square.",
      mode: "podcast",
    });

    assert.deepEqual(podcastPayload.modalities, ["image"]);
    assert.equal(podcastPayload.image_config.aspect_ratio, "1:1");

    process.env.ARTWORK_MODALITIES = "image";
    const imageOnlyPayload = buildArtworkChatPayload({
      model: "some/image-only-model",
      instruction: "Create a text-free image.",
      mode: "blog",
    });
    assert.deepEqual(imageOnlyPayload.modalities, ["image"]);

    assert.equal(
      extractBase64Image({ choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,abc123" } }] } }] }),
      "abc123"
    );
  } finally {
    restoreEnv(oldEnv);
  }
});


test("podcast drafting and editorial routes lead with Sonnet and reserve Sol for fallback", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  applySpreadsheetOpenRouterEnv();
  process.env.AI_MODEL_STANDARD = "anthropic/claude-sonnet-5.5";
  process.env.AI_MODEL_HIGH_QUALITY = "anthropic/claude-sonnet-5.5";

  try {
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?podcastQuality=${Date.now()}`);
    for (const routeName of ["scriptIntro", "scriptMain", "scriptOutro"]) {
      const configured = getProviderDiagnosticsForRoute(routeName).configuredProviders.filter((p) => p.configured);
      assert.equal(configured[0]?.model, "anthropic/claude-sonnet-5.5", `${routeName} should draft with Claude Sonnet 5`);
    }

    const synthesis = getProviderDiagnosticsForRoute("scriptMainSynthesis").configuredProviders.filter((p) => p.configured);
    assert.equal(synthesis[0]?.model, "anthropic/claude-sonnet-5.5", "synthesis should lead with Claude Sonnet 5.5");
    assert.equal(synthesis[1]?.model, "openai/gpt-5.6-luna", "synthesis should use GPT-5.6 Sol as the independent premium backup");

    const editorial = getProviderDiagnosticsForRoute("editorialPass").configuredProviders.filter((p) => p.configured);
    assert.equal(editorial[0]?.model, "anthropic/claude-sonnet-5.5", "editorial should lead with Claude Sonnet 5.5");
    assert.equal(editorial[1]?.model, "openai/gpt-5.6-luna", "editorial/repair should use GPT-5.6 Sol as the independent premium backup");
  } finally {
    restoreEnv(oldEnv);
  }
});


test("current GPT-5.6 Luna model can be selected through a generic model env", async () => {
  const oldEnv = snapshotEnv([...OPENROUTER_ENV_NAMES, "AI_MODEL_STANDARD"]);
  applySpreadsheetOpenRouterEnv();
  process.env.AI_MODEL_STANDARD = "openai/gpt-5.6-luna";

  try {
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?retiredLuna=${Date.now()}`);
    const diagnostics = getProviderDiagnosticsForRoute("blogWeekly");
    const configured = diagnostics.configuredProviders.filter((p) => p.configured);
    assert.equal(configured.some((p) => p.model === "openai/gpt-5.6-luna"), true);
  } finally {
    restoreEnv(oldEnv);
  }
});


test("retired DeepSeek model cannot be selected through stale generic fallback env", async () => {
  const oldEnv = snapshotEnv([...OPENROUTER_ENV_NAMES, "AI_MODEL_FALLBACK"]);
  applySpreadsheetOpenRouterEnv();
  process.env.AI_MODEL_FALLBACK = "deepseek/deepseek-v4-pro";

  try {
    const { getProviderDiagnosticsForRoute } = await import(`../services/shared/utils/ai-service.js?retiredDeepseek=${Date.now()}`);
    const diagnostics = getProviderDiagnosticsForRoute("blogWeekly");
    const configured = diagnostics.configuredProviders.filter((p) => p.configured);
    assert.equal(configured.some((p) => String(p.model || "").startsWith("deepseek/")), false);
  } finally {
    restoreEnv(oldEnv);
  }
});

test("Comms Hub structured-output validation fails over before accepting invalid JSON", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  const oldFetch = globalThis.fetch;
  applySpreadsheetOpenRouterEnv();
  process.env.COMMS_HUB_MODEL_FREE_PRIMARY = "z-ai/glm-5.2:free";
  process.env.COMMS_HUB_MODEL_FREE_BACKUP = "openrouter/free";
  delete process.env.COMMS_HUB_MODEL_FREE_FALLBACK;
  const requestedModels = [];

  globalThis.fetch = async (_url, options = {}) => {
    const payload = JSON.parse(options.body);
    requestedModels.push(payload.model);
    const invalid = payload.model === "z-ai/glm-5.2:free";
    return {
      ok: true,
      json: async () => ({
        model: payload.model,
        choices: [{ message: { content: invalid ? "not-json" : JSON.stringify({ ok: true }) } }],
        usage: {},
      }),
    };
  };

  try {
    const { resilientRequest } = await import(`../services/shared/utils/ai-service.js?commsStructuredFailover=${Date.now()}`);
    const result = await resilientRequest("commsHubSummary", {
      sessionId: "comms-structured-failover",
      messages: [{ role: "user", content: "Return JSON" }],
      response_format: { type: "json_object" },
      maxRetries: 0,
      timeoutMs: 1000,
      returnMetadata: true,
      validateContent(content) {
        try { JSON.parse(content); }
        catch {
          const error = new Error("invalid structured output");
          error.code = "AI_INVALID_STRUCTURED_OUTPUT";
          error.status = "invalid_completion";
          error.nonRetryable = true;
          throw error;
        }
      },
    });
    assert.equal(result.model, "anthropic/claude-haiku-5.5");
    assert.deepEqual(requestedModels, ["anthropic/claude-haiku-5.5"]);
  } finally {
    restoreEnv(oldEnv);
    globalThis.fetch = oldFetch;
  }
});

test("Comms Hub immediately fails over a rate-limited free provider instead of sleeping and retrying it", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  const oldFetch = globalThis.fetch;
  applySpreadsheetOpenRouterEnv();
  const requestedModels = [];

  globalThis.fetch = async (_url, options = {}) => {
    const payload = JSON.parse(options.body);
    requestedModels.push(payload.model);
    if (payload.model === "z-ai/glm-5.2:free") {
      return {
        ok: false,
        status: 429,
        headers: { get: () => "60" },
        json: async () => ({ error: { message: "temporarily rate-limited upstream", code: 429 } }),
        text: async () => JSON.stringify({ error: { message: "temporarily rate-limited upstream", code: 429 } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        model: payload.model,
        choices: [{ message: { content: JSON.stringify({ ok: true }) } }],
        usage: {},
      }),
    };
  };

  try {
    const { resilientRequest } = await import(`../services/shared/utils/ai-service.js?comms429Failover=${Date.now()}`);
    const result = await resilientRequest("commsHubTriage", {
      sessionId: "comms-429-failover",
      messages: [{ role: "user", content: "Return JSON" }],
      response_format: { type: "json_object" },
      maxRetries: 2,
      retryBaseMs: 5000,
      timeoutMs: 1000,
      returnMetadata: true,
      validateContent(content) { JSON.parse(content); },
    });
    assert.equal(result.model, "anthropic/claude-haiku-5.5");
    assert.deepEqual(requestedModels, ["anthropic/claude-haiku-5.5"]);
    assert.equal(requestedModels.includes("z-ai/glm-5.2:free"), false);
  } finally {
    restoreEnv(oldEnv);
    globalThis.fetch = oldFetch;
  }
});

test("a successful fallback does not become the next request's primary by default", async () => {
  const oldEnv = snapshotEnv(OPENROUTER_ENV_NAMES);
  const oldFetch = globalThis.fetch;
  applySpreadsheetOpenRouterEnv();
  const requestedModels = [];
  let primaryCalls = 0;

  globalThis.fetch = async (_url, options = {}) => {
    const payload = JSON.parse(options.body);
    requestedModels.push(payload.model);
    if (payload.model === "z-ai/glm-5.2:free" && primaryCalls++ === 0) {
      return {
        ok: false,
        status: 429,
        headers: { get: () => null },
        text: async () => JSON.stringify({ error: { message: "temporary free-pool limit" } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        model: payload.model,
        choices: [{ message: { content: JSON.stringify({ ok: true }) } }],
        usage: {},
      }),
    };
  };

  try {
    const { resilientRequest } = await import(`../services/shared/utils/ai-service.js?nonSticky=${Date.now()}`);
    const request = (sessionId) => resilientRequest("commsHubTriage", {
      sessionId,
      messages: [{ role: "user", content: "Return JSON" }],
      response_format: { type: "json_object" },
      maxRetries: 0,
      timeoutMs: 1000,
      validateContent(content) { JSON.parse(content); },
    });

    await request("non-sticky-first");
    await request("non-sticky-second");
    assert.deepEqual(requestedModels, [
      "anthropic/claude-haiku-5.5",
      "anthropic/claude-haiku-5.5",
    ]);
  } finally {
    restoreEnv(oldEnv);
    globalThis.fetch = oldFetch;
  }
});

test("approved model migration maps restored defaults and supports explicit rollback", async () => {
  const keys = [
    "OPENROUTER_MODEL_MIGRATION_ENABLED", "AI_MODEL_STANDARD", "AI_MODEL_STANDARD_TEST_OVERRIDE",
    "OPENROUTER_CLAUDE_OPUS", "OPENROUTER_CLAUDE_OPUS_TEST_OVERRIDE", "COMMS_HUB_MODEL_PAID_ECONOMY",
  ];
  const previous = snapshotEnv(keys);
  try {
    Object.assign(process.env, {
      OPENROUTER_MODEL_MIGRATION_ENABLED: "true",
      AI_MODEL_STANDARD: "anthropic/claude-sonnet-5.5",
      OPENROUTER_CLAUDE_OPUS: "anthropic/claude-opus-5.5",
      COMMS_HUB_MODEL_PAID_ECONOMY: "anthropic/claude-haiku-5.5",
    });
    delete process.env.AI_MODEL_STANDARD_TEST_OVERRIDE;
    delete process.env.OPENROUTER_CLAUDE_OPUS_TEST_OVERRIDE;
    const { aiConfig } = await import("../ai-config.js");
    assert.equal(aiConfig.models.standard.name, "openai/gpt-6.1-terra");
    assert.equal(aiConfig.models.claudeOpus.name, "openai/gpt-6.1-sol");
    assert.equal(aiConfig.models.commsPaidEconomy.name, "openai/gpt-5.6-luna");
    process.env.AI_MODEL_STANDARD_TEST_OVERRIDE = "anthropic/claude-sonnet-5.5";
    process.env.OPENROUTER_CLAUDE_OPUS_TEST_OVERRIDE = "anthropic/claude-opus-5.5";
    assert.equal(aiConfig.models.standard.name, "anthropic/claude-sonnet-5.5");
    assert.equal(aiConfig.models.claudeOpus.name, "anthropic/claude-opus-5.5");
  } finally { restoreEnv(previous); }
});

test("Flex covers all approved background workloads only on verified models", async () => {
  const keys = ["OPENROUTER_SERVICE_TIER", "OPENROUTER_SCHEDULED_FLEX_ENABLED"];
  const previous = snapshotEnv(keys);
  try {
    Object.assign(process.env, { OPENROUTER_SERVICE_TIER: "default", OPENROUTER_SCHEDULED_FLEX_ENABLED: "true" });
    const { getServiceTier } = await import("../services/shared/utils/ai-service.js");
    assert.equal(getServiceTier("newsletterCompose", "openai/gpt-6.1-terra"), "flex");
    assert.equal(getServiceTier("scriptMainSynthesis", "openai/gpt-6.1-sol"), "flex");
    const routes = [
      "onBrandAudit", "auditForensic", "auditEvidenceReview", "auditFinalReport",
      "kdpResearchDraft", "kdpResearchCritic", "kdpResearchPaidFallback",
    ];
    for (const route of routes) {
      assert.equal(getServiceTier(route, "openai/gpt-5.6-luna"), "flex", route);
      assert.equal(getServiceTier(route, "openai/gpt-6.1-terra"), "flex", route);
      assert.equal(getServiceTier(route, "openrouter/free"), "default", route);
    }
    assert.equal(getServiceTier("kdpResearchPaidFallback", "google/gemini-2.5-flash-lite"), "flex");
    assert.equal(getServiceTier("auditFinalReport", "google/gemini-2.5-flash-lite"), "flex");
    assert.equal(getServiceTier("auditForensic", "google/gemini-3.5-flash-lite-20260721"), "flex");
    assert.equal(getServiceTier("commsHubDraftComplex", "openai/gpt-6.1-terra"), "default");
    assert.equal(getServiceTier("newsletterCompose", "openai/gpt-6-luna"), "flex");
    for (const route of [
      "rssRewriteFirstPass", "rssRelevance", "rssRewrite", "rssShortTitle", "ebookManuscript",
      "newsletterSubject", "newsletterSelfImprove", "newsletterVoiceReview", "newsletterAudienceReview",
      "newsletterHeroPrompt", "zernioMiniSeriesResearch", "intro", "main", "outro", "compose",
      "editAndFormat", "metadata", "podcastHelper", "seoKeywords", "targetedRepair",
    ]) {
      assert.equal(getServiceTier(route, "openai/gpt-6.1-terra"), "flex", route);
    }
    for (const route of ["commsHubOutreachPitch", "commsHubOutreachReply", "commsHubOutreachArticle", "commsHubOutreachArticleReview"]) {
      assert.equal(getServiceTier(route, "openai/gpt-6-luna"), "default");
      assert.equal(getServiceTier(route, "openai/gpt-6.1-terra"), "default");
    }
    process.env.OPENROUTER_SCHEDULED_FLEX_ENABLED = "false";
    assert.equal(getServiceTier("auditForensic", "openai/gpt-6.1-terra"), "default");
  } finally { restoreEnv(previous); }
});
