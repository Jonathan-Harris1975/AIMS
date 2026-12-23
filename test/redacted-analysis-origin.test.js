import assert from "node:assert/strict";
import { once } from "node:events";
import { keyInfo, modelRows, preflightConfig } from "./fixtures/inference-key-fixture.js";
import test from "node:test";
import { makeRedactedAnalysisOrigin } from "../services/redacted-analysis/privateOrigin.js";
import { ANALYSE, ENDPOINT_MODEL, ENDPOINT_TAG, MAX_TEXT_BYTES, MODEL, READINESS, SCHEMA } from "../services/redacted-analysis/policy.js";

const NOW = Date.UTC(2026, 11, 19, 12);
const DUMMY_KEY = "synthetic-provider-only-fixture-123456";
const SCOPED_TOKEN = "synthetic-private-service-only-123456";
const TEXT = "Fictional workshop had three chairs. Owner name: [REDACTED].";
const RESPONSE = "The fictional workshop had three chairs.";
const payload = { schema: SCHEMA, acknowledged: true, text: TEXT };
const ready = (reason) => ({ schema: SCHEMA, enabled: reason === "ready", mode: reason === "ready" ? "redacted_only" : "off", reason });
const fail = (reason) => ({ schema: SCHEMA, ok: false, reason });

function endpoint(overrides = {}) {
  return {
    name: "Decart | " + ENDPOINT_MODEL, model_id: MODEL, tag: ENDPOINT_TAG, provider_name: "Decart",
    status: 0, pricing: { prompt: "0", completion: "0", discount: 0 }, safety_retention: false,
    supports_implicit_caching: false, ...overrides,
  };
}

function authority(overrides = {}) {
  return {
    schema: "redacted-analysis-release/v1", privateIngress: true, singleActiveProcess: true, zdrOnly: true,
    sharedProviderOnly: true, loggingOff: true, broadcastsOff: true, checkedAtMs: NOW, ...overrides,
  };
}

function completion(overrides = {}) {
  return {
    model: ENDPOINT_MODEL, usage: { cost: 0, is_byok: false },
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: RESPONSE } }],
    openrouter_metadata: {
      requested: MODEL, attempt: 1, is_byok: false,
      endpoints: { available: [{ model: MODEL, provider: "Decart", selected: true }] },
    },
    ...overrides,
  };
}

async function fixture(t, options = {}) {
  const calls = [];
  const config = preflightConfig(DUMMY_KEY, "free");
  const fake = async (url, optionsForFetch) => {
    calls.push({ url, ...optionsForFetch });
    if (url.endsWith("/api/v1/key")) return Response.json({ data: options.keyInfo ?? keyInfo(config, (options.now ?? (() => NOW))()) });
    if (url.endsWith("/models/user")) return Response.json({ data: options.models ?? modelRows("free") });
    if (url.endsWith("/endpoints/zdr")) return Response.json({ data: options.zdr ?? [endpoint()] }, { status: options.zdrStatus ?? 200 });
    if (url.includes("/models/")) return Response.json({ data: { id: options.modelId ?? MODEL, endpoints: options.endpoints ?? [endpoint()] } });
    if (url.endsWith("/chat/completions")) {
      if (options.onInference) return options.onInference();
      return Response.json(options.completion ?? completion(), { status: options.inferenceStatus ?? 200 });
    }
    assert.fail("unexpected provider URL");
  };
  const server = makeRedactedAnalysisOrigin({
    enabled: true,
    scopedToken: SCOPED_TOKEN,
    openRouterKey: DUMMY_KEY,
    keyPreflight: config,
    verifyPrivateIngress: async ({ peerAddress }) => peerAddress === "127.0.0.1",
    readReleaseAuthority: async () => authority(options.authority),
    transport: fake,
    now: options.now ?? (() => NOW),
    ...options.config,
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const request = (path, { method, body, token = SCOPED_TOKEN, headers = {} } = {}) => fetch(base + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return {
    calls,
    request,
    check: (opts) => request(READINESS, opts),
    submit: (body = payload, opts) => request(ANALYSE, { method: "POST", body, ...opts }),
  };
}

async function expect(response, code, data) {
  const result = await response;
  assert.equal(result.status, code);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await result.json(), data);
}

test("public AIMS integration and deployment are explicitly absent", () => {
  const server = makeRedactedAnalysisOrigin();
  assert.equal(server.listening, false);
  assert.equal(server.address(), null);
});

test("wrong or missing scoped auth, unverified private transport and wrong route disclose no status", async (t) => {
  const service = await fixture(t);
  for (const token of ["", "synthetic-ordinary-suite-bearer-12345"]) {
    await expect(service.check({ token }), 404, fail("invalid"));
    await expect(service.submit(payload, { token }), 404, fail("invalid"));
  }
  for (const route of [READINESS + "?details=1", READINESS + "/", "/ops/restricted-workspace/capability", "/livez"]) {
    await expect(service.request(route), 404, fail("invalid"));
  }
  await expect(service.request(ANALYSE), 404, fail("invalid"));
  const badPeer = await fixture(t, { config: { verifyPrivateIngress: async () => "true" } });
  await expect(badPeer.check(), 404, fail("invalid"));
  const missingVerifier = await fixture(t, { config: { verifyPrivateIngress: undefined } });
  await expect(missingVerifier.submit(), 404, fail("invalid"));
  assert.equal(service.calls.length + badPeer.calls.length + missingVerifier.calls.length, 0);
});

test("disabled, unavailable or unproven release settings prevent every provider operation", async (t) => {
  for (const options of [
    { config: { enabled: false }, expected: "disabled" },
    { config: { enabled: "true" }, expected: "disabled" },
    { config: { readReleaseAuthority: undefined }, expected: "unverified" },
    { config: { openRouterKey: SCOPED_TOKEN }, expected: "unverified" },
    { config: { openRouterKey: undefined }, expected: "unverified" },
    { config: { keyPreflight: undefined }, expected: "unverified" },
    { authority: { privateIngress: false }, expected: "unverified" },
    { authority: { zdrOnly: false }, expected: "unverified" },
    { authority: { broadcastsOff: false }, expected: "unverified" },
    { authority: { loggingOff: false }, expected: "unverified" },
    { authority: { sharedProviderOnly: false }, expected: "unverified" },
    { authority: { singleActiveProcess: false }, expected: "unverified" },
    { authority: { checkedAtMs: NOW - 15001 }, expected: "unverified" },
  ]) {
    const service = await fixture(t, options);
    await expect(service.check(), 200, ready(options.expected));
    await expect(service.submit(), 503, fail(options.expected));
    assert.equal(service.calls.length, 0);
  }
});

test("oversized, malformed, unacknowledged, extra, nontext, URL and secret inputs fail before proof", async (t) => {
  const service = await fixture(t);
  for (const body of [
    "not json", "x".repeat(8193), { ...payload, text: 12 }, { ...payload, text: "x".repeat(MAX_TEXT_BYTES + 1) },
    { ...payload, text: "🐈".repeat(1025) }, { ...payload, text: "" }, { ...payload, text: "abc\u0000def" },
    { ...payload, text: "abc\ud800def" }, { ...payload, text: "https://example.test/file" },
    { ...payload, text: "file:///tmp/private" }, { ...payload, acknowledged: "true" },
    { ...payload, acknowledged: false }, { ...payload, filename: "dummy.txt" },
    { ...payload, tools: ["remote"] }, { ...payload, schema: "unknown" },
  ]) await expect(service.submit(body), 400, fail("invalid"));

  for (const text of [
    "Bearer " + "SyntheticAccessOnlyLettersFixture", "api_key=" + "NoRealCredentialInThisFixture",
    "-----BEGIN " + "OPENSSH PRIVATE KEY-----", "gh" + "p_" + "SyntheticFixtureToken000123456789",
    "password: " + "only-a-test-fixture",
  ]) await expect(service.submit({ ...payload, text }), 400, fail("secret_detected"));
  assert.equal(service.calls.length, 0);
});

test("readiness reads public metadata anonymously and key preflight with dedicated key only", async (t) => {
  const service = await fixture(t);
  await expect(service.check(), 200, ready("ready"));
  assert.equal(service.calls.length, 4);
  for (const call of service.calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.redirect, "error");
    assert.equal(call.cache, "no-store");
    const privateRead = call.url.endsWith("/api/v1/key") || call.url.endsWith("/models/user");
    assert.deepEqual(call.headers, { Accept: "application/json", "Cache-Control": "no-cache",
      ...(privateRead ? { Authorization: "Bearer " + DUMMY_KEY } : {}) });
    assert.equal(call.body, undefined);
  }
});

test("provider absence, changed model, paid pricing, non-ZDR, implicit caching and routing ambiguity all fail closed", async (t) => {
  for (const options of [
    { keyInfo: {} }, { models: [] }, { zdr: [] }, { zdr: [endpoint({ safety_retention: true })] }, { zdr: [endpoint({ safety_retention: undefined })] },
    { zdr: [endpoint({ pricing: { prompt: "0", completion: "0", request: "0.01" } })] },
    { zdr: [endpoint({ pricing: { prompt: "0", completion: "0", audio: "0.001" } })] },
    { zdr: [endpoint({ pricing: { prompt: "0", completion: "1" } })] },
    { zdr: [endpoint({ supports_implicit_caching: true })] }, { zdrStatus: 429 },
    { endpoints: [endpoint({ status: -1 })] },
    { endpoints: [endpoint(), endpoint({ tag: ENDPOINT_TAG + "/us" })] },
    { endpoints: [endpoint({ provider_name: "unknown" })] }, { modelId: "z-ai/glm-5.3" },
  ]) {
    const service = await fixture(t, options);
    await expect(service.check(), 200, ready("unverified"));
    await expect(service.submit(), 503, fail("unverified"));
    assert.ok(service.calls.every(({ method }) => method === "GET"));
  }
});

test("one exact inference sends redacted text only to provider behind zero caps and returns a fixed plain result", async (t) => {
  const service = await fixture(t);
  await expect(service.submit(), 200, { schema: SCHEMA, ok: true, result: RESPONSE });
  const posts = service.calls.filter(({ method }) => method === "POST");
  assert.equal(posts.length, 1);
  const [call] = posts;
  assert.equal(call.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(call.redirect, "error");
  assert.equal(call.headers.Authorization, "Bearer " + DUMMY_KEY);
  assert.equal(call.headers["X-OpenRouter-Metadata"], "enabled");
  const sent = JSON.parse(call.body);
  assert.deepEqual(Object.keys(sent).sort(), ["max_tokens", "messages", "model", "provider", "reasoning", "stream"]);
  assert.equal(sent.model, MODEL);
  assert.deepEqual(sent.provider, {
    allow_fallbacks: false, require_parameters: true, order: [ENDPOINT_TAG], only: [ENDPOINT_TAG],
    data_collection: "deny", zdr: true, max_price: { prompt: 0, completion: 0, request: 0, image: 0 },
  });
  assert.deepEqual(sent.messages[1], { role: "user", content: TEXT });
  assert.equal(sent.stream, false);
  assert.equal(sent.reasoning.exclude, true);
});

test("one in-flight analysis, daily attempt ceiling, UTC rollover, and no timeout replay", async (t) => {
  let now = NOW;
  let signalEntered, finish;
  const entered = new Promise((resolve) => { signalEntered = resolve; });
  let first = true;
  const service = await fixture(t, { now: () => now, config: { readReleaseAuthority: async () => authority({ checkedAtMs: now }) },
    onInference() {
      if (!first) return Response.json(completion());
      first = false;
      return new Promise((resolve) => { finish = resolve; signalEntered(); });
    },
  });
  const pending = service.submit();
  await entered;
  await expect(service.submit(), 429, fail("quota_exhausted"));
  finish(Response.json(completion()));
  await expect(pending, 200, { schema: SCHEMA, ok: true, result: RESPONSE });
  for (let used = 1; used < 20; used += 1) await expect(service.submit(), 200, { schema: SCHEMA, ok: true, result: RESPONSE });
  await expect(service.submit(), 429, fail("quota_exhausted"));
  assert.equal(service.calls.filter(({ method }) => method === "POST").length, 20);
  now += 86_400_000;
  await expect(service.submit(), 200, { schema: SCHEMA, ok: true, result: RESPONSE });
  now = NOW;
  await expect(service.submit(), 503, fail("unverified"));
});

test("a refused 429 never retries and spends its local reservation", async (t) => {
  const service = await fixture(t, { inferenceStatus: 429 });
  for (let used = 0; used < 20; used += 1) await expect(service.submit(), 503, fail("processor_unavailable"));
  await expect(service.submit(), 429, fail("quota_exhausted"));
  assert.equal(service.calls.filter(({ method }) => method === "POST").length, 20);
});

test("ambiguous transport, billing, BYOK, provider, or attempt never leaks and stops the lane", async (t) => {
  for (const options of [
    { onInference() { throw new Error("fake provider internals"); } },
    { inferenceStatus: 502 },
    { completion: completion({ usage: { cost: 0.001, is_byok: false } }) },
    { completion: completion({ usage: { cost: 0, is_byok: true } }) },
    { completion: completion({ openrouter_metadata: undefined }) },
    { completion: completion({ openrouter_metadata: { ...completion().openrouter_metadata, attempt: 2 } }) },
  ]) {
    const service = await fixture(t, options);
    await expect(service.submit(), 503, fail("processor_unavailable"));
    await expect(service.check(), 200, ready("unverified"));
    await expect(service.submit(), 503, fail("unverified"));
    assert.equal(service.calls.filter(({ method }) => method === "POST").length, 1);
  }
});

test("rejects unsafe or tool-like outputs even with correct routing and zero cost", async (t) => {
  for (const message of [
    { content: "https://example.test" }, { content: "password=" + "only-a-fixture-password" },
    { content: "x".repeat(MAX_TEXT_BYTES + 1) }, { content: RESPONSE, tool_calls: [{ function: { name: "search" } }] },
  ]) {
    const service = await fixture(t, { completion: completion({ choices: [{ finish_reason: "stop", message: { role: "assistant", ...message } }] }) });
    await expect(service.submit(), 503, fail("processor_unavailable"));
    assert.equal(service.calls.filter(({ method }) => method === "POST").length, 1);
  }
});
