import test from "node:test";
import assert from "node:assert/strict";
import { testCredential } from "./helpers/testCredentials.js";

function saveEnv(names) {
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

function restoreEnv(snapshot) {
  for (const [name, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

test("resilientRequest retries the same model once with relaxed parameters after a compatibility 404", async () => {
  const names = [
    "AI_MODEL_STANDARD",
    "AI_MODEL_FAST",
    "AI_MODEL_FALLBACK",
    "OPENROUTER_API_KEY",
    "OPENROUTER_API_BASE",
    "OPENROUTER_REQUIRE_PARAMETERS",
    "OPENROUTER_REQUIRE_PARAMETERS_FOR_JSON",
    "OPENROUTER_REASONING_EFFORT",
  ];
  const oldEnv = saveEnv(names);
  const oldFetch = globalThis.fetch;
  const payloads = [];

  process.env.AI_MODEL_STANDARD = "openai/gpt-5.6-test";
  delete process.env.AI_MODEL_FAST;
  delete process.env.AI_MODEL_FALLBACK;
  process.env.OPENROUTER_API_KEY = testCredential("openrouter");
  process.env.OPENROUTER_API_BASE = "https://openrouter.example/api/v1";
  process.env.OPENROUTER_REQUIRE_PARAMETERS_FOR_JSON = "true";
  process.env.OPENROUTER_REASONING_EFFORT = "low";

  globalThis.fetch = async (_url, options = {}) => {
    payloads.push(JSON.parse(options.body));
    if (payloads.length === 1) {
      return {
        ok: false,
        status: 404,
        text: async () => JSON.stringify({
          error: { message: "No endpoints found that can handle requested parameters" },
        }),
      };
    }

    return {
      ok: true,
      json: async () => ({
        model: "openai/gpt-5.6-test",
        choices: [{ message: { content: "relaxed request recovered" } }],
        usage: {},
      }),
    };
  };

  try {
    const { resilientRequest } = await import(`../services/shared/utils/ai-service.js?parameterRelaxation=${Date.now()}`);
    const result = await resilientRequest("main", {
      sessionId: "parameter-relaxation-test",
      messages: [{ role: "user", content: "Return JSON" }],
      response_format: { type: "json_object" },
      maxRetries: 0,
      timeoutMs: 1000,
    });

    assert.equal(result, "relaxed request recovered");
    assert.equal(payloads.length, 2);
    assert.deepEqual(payloads[0].response_format, { type: "json_object" });
    assert.equal(payloads[0].provider?.require_parameters, true);
    assert.deepEqual(payloads[0].reasoning, { effort: "low" });
    assert.equal(Object.hasOwn(payloads[1], "response_format"), false);
    assert.equal(Object.hasOwn(payloads[1], "provider"), false);
    assert.equal(Object.hasOwn(payloads[1], "reasoning"), false);
    assert.equal(Object.hasOwn(payloads[1], "temperature"), false);
    assert.equal(Object.hasOwn(payloads[1], "top_p"), false);
  } finally {
    restoreEnv(oldEnv);
    globalThis.fetch = oldFetch;
  }
});

test("structured truncation after schema relaxation retries with more output capacity and reasoning disabled", async () => {
  const names = ["AI_MODEL_STANDARD", "OPENROUTER_API_KEY", "OPENROUTER_API_BASE"];
  const previous = saveEnv(names);
  const oldFetch = globalThis.fetch;
  const payloads = [];
  process.env.AI_MODEL_STANDARD = "mock/truncation";
  process.env.OPENROUTER_API_KEY = testCredential("openrouter");
  process.env.OPENROUTER_API_BASE = "https://openrouter.example/api/v1";
  globalThis.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    payloads.push(payload);
    if (payloads.length === 1) return { ok: false, status: 404,
      text: async () => "No endpoints found that can handle requested parameters" };
    return { ok: true, json: async () => ({ choices: [{ finish_reason: payloads.length === 2 ? "length" : "stop",
      message: { content: payloads.length === 2 ? '{"issue":"cut' : '{"issue":"complete"}' } }], usage: {} }) };
  };
  try {
    const { resilientRequest } = await import(`../services/shared/utils/ai-service.js?truncation=${Date.now()}`);
    const result = await resilientRequest("main", { messages: [{ role: "user", content: "Return JSON" }],
      max_tokens: 4200, maxRetries: 1, retryBaseMs: 0,
      reasoning: { effort: "none", exclude: true }, response_format: { type: "json_object" } });
    assert.equal(result, '{"issue":"complete"}');
    assert.equal(payloads.length, 3);
    assert.deepEqual(payloads[1].reasoning, { effort: "none", exclude: true });
    assert.equal(payloads[1].response_format, undefined);
    assert.equal(payloads[2].max_completion_tokens, 8400);
    assert.equal(payloads[2].response_format, undefined);
    assert.deepEqual(payloads[2].reasoning, { effort: "none", exclude: true });
  } finally { restoreEnv(previous); globalThis.fetch = oldFetch; }
});

test("podcast prose reuses a successful Flex compatibility profile only within its task", async () => {
  const names = ["AI_MODEL_STANDARD", "OPENROUTER_GPT_5_6_SOL", "OPENROUTER_API_KEY",
    "OPENROUTER_API_BASE", "OPENROUTER_BASE_URL", "OPENROUTER_SCHEDULED_FLEX_ENABLED",
    "OPENROUTER_REASONING_EFFORT", "OPENROUTER_DATA_COLLECTION"];
  const previous = saveEnv(names);
  const oldFetch = globalThis.fetch;
  const payloads = [];
  delete process.env.AI_MODEL_STANDARD;
  delete process.env.OPENROUTER_BASE_URL;
  Object.assign(process.env, {
    OPENROUTER_GPT_5_6_SOL: "openai/gpt-5.6-luna", OPENROUTER_API_KEY: testCredential("openrouter"),
    OPENROUTER_API_BASE: "https://openrouter.example/api/v1", OPENROUTER_SCHEDULED_FLEX_ENABLED: "true",
    OPENROUTER_REASONING_EFFORT: "low", OPENROUTER_DATA_COLLECTION: "deny",
  });
  globalThis.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    payloads.push(payload);
    if (!payload.response_format && Object.hasOwn(payload, "temperature")) return { ok: false, status: 404, text: async () => "No endpoints found that can handle requested parameters" };
    return { ok: true, json: async () => ({ service_tier: "flex", choices: [{ finish_reason: "stop", message: { content: "approved prose" } }] }) };
  };
  try {
    const { resilientRequest } = await import(`../services/shared/utils/ai-service.js?podcastPortable=${Date.now()}`);
    const { currentTaskRepairBudget, withTaskRepairBudget } = await import("../services/shared/utils/taskRepairBudget.js");
    const opts = { messages: [{ role: "user", content: "Write a podcast section." }], maxRetries: 0 };
    await withTaskRepairBudget(async () => {
      for (const route of ["scriptOutro", "scriptIntro", ...Array(12).fill("scriptMain")]) {
        assert.equal(await resilientRequest(route, opts), "approved prose");
      }
      assert.equal(currentTaskRepairBudget().snapshot().used.recoveries, 1);
      await resilientRequest("scriptMain", { ...opts, response_format: { type: "json_object" } });
    }, { recoveries: 1 });
    assert.equal(payloads.length, 16);
    assert.equal(Object.hasOwn(payloads[0], "temperature"), true);
    assert.ok(payloads.slice(1, 15).every(p => p.service_tier === "flex" && p.provider.require_parameters && p.provider.data_collection === "deny" && !Object.hasOwn(p, "temperature")));
    assert.deepEqual(payloads[15].response_format, { type: "json_object" });
    const length = payloads.length;
    await withTaskRepairBudget(() => resilientRequest("scriptMain", opts), { recoveries: 1 });
    assert.equal(payloads.length, length + 2, "another task must prove its own compatibility");
  } finally { restoreEnv(previous); globalThis.fetch = oldFetch; }
});
