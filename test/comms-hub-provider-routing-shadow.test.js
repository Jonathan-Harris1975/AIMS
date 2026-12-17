import test from "node:test";
import assert from "node:assert/strict";
import { testCredential } from "./helpers/testCredentials.js";
import { createCommsProviderRoutingShadow, commsProviderAttemptOutcome } from "../services/shared/utils/commsProviderRoutingShadow.js";

const primary = { provider: "commsFreePrimary", model: "fixture/first:free" };
const fallback = { provider: "commsFreeBackup", model: "fixture/second:free" };
const routeKey = "commsHubTriage";
const policy = { strictPrivacy: true };

function fixture({ unknownCost = false, wrongFallback = false } = {}) {
  let now = 900_000;
  const advisor = createCommsProviderRoutingShadow({ now: () => now });
  const add = (provider, outcome, responseCostUsd = 0) => advisor.record({ routeKey, ...provider, outcome, responseCostUsd, durationMs: 100 });
  for (let i = 0; i < 2; i++) add(primary, "accepted");
  for (let i = 0; i < 8; i++) {
    add(primary, "capacity_failure");
    add(fallback, wrongFallback && i === 7 ? "other_failure" : "accepted", unknownCost && i === 7 ? null : 0);
  }
  return { advisor, add, advance: ms => { now += ms; } };
}

test("Provider advice requires fresh acceptance, exact free aliases and explicitly measured zero cost", () => {
  const { advisor, advance } = fixture();
  const proposal = advisor.assess(routeKey, [primary, fallback], policy);
  assert.equal(proposal.state, "candidate_for_controlled_review");
  assert.equal(proposal.candidate, fallback.provider);
  assert.equal(proposal.changesRouting, false);
  assert.doesNotMatch(JSON.stringify(proposal), /fixture\//);
  assert.equal(fixture({ unknownCost: true }).advisor.assess(routeKey, [primary, fallback], policy).state, "cost_or_acceptance_unproven");
  assert.equal(fixture({ wrongFallback: true }).advisor.assess(routeKey, [primary, fallback], policy).state, "cost_or_acceptance_unproven");
  advance(15 * 60_000 + 1);
  assert.equal(advisor.assess(routeKey, [primary, fallback], policy).state, "insufficient_fresh_evidence");
});

test("Provider advice cannot inherit old model evidence or weaken the configured route boundary", () => {
  const { advisor, add } = fixture();
  const changed = { ...fallback, model: "fixture/new:free" };
  add(changed, "accepted");
  assert.equal(advisor.assess(routeKey, [primary, changed], policy).state, "insufficient_fresh_evidence");
  assert.equal(advisor.assess(routeKey, [primary, fallback], { ...policy, sticky: true }).state, "policy_hold");
  assert.equal(advisor.assess(routeKey, [primary, fallback]).state, "policy_hold");
  for (const ineligible of [{ ...fallback, model: "fixture/paid" }, { ...fallback, model: primary.model }, { ...fallback, provider: "outreachPitch" }]) {
    assert.equal(advisor.assess(routeKey, [primary, ineligible], policy).state, "policy_hold");
  }
  assert.equal(advisor.assess("commsHubOutreachReply", [primary, fallback], policy).state, "policy_hold");
  assert.equal(commsProviderAttemptOutcome({ status: 503 }), "other_failure");
});

test("The real router samples fallback evidence without reordering or bypassing quota/privacy", async t => {
  const overrides = {
    APP_TMP_DIR: `/tmp/comms-routing-test-${process.pid}`, ALLOW_EPHEMERAL_STATE: "true", STATE_BACKEND: "local",
    COMMS_HUB_MODEL_FREE_PRIMARY: primary.model, COMMS_HUB_MODEL_FREE_BACKUP: fallback.model,
    COMMS_HUB_MODEL_FREE_FALLBACK: "", COMMS_HUB_MODEL_PAID_ECONOMY: "",
    OPENROUTER_API_KEY: testCredential("openrouter"), OPENROUTER_BASE_URL: "https://openrouter.example/api/v1",
    COMMS_HUB_PROVIDER_ROUTING_SHADOW_ENABLED: "true", AI_STICKY_PROVIDER_ROUTING: "false",
    COMMS_HUB_OPENROUTER_DATA_COLLECTION: "deny", COMMS_HUB_OPENROUTER_ZDR_ONLY: "true",
    OPENROUTER_REQUIRE_PARAMETERS: "true", HEADROOM_ENABLED: "false",
  };
  const prior = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, overrides);
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  let failPrimary = false;
  let omitReportedModel = false;
  const attempts = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), "https://openrouter.example/api/v1/chat/completions");
    const payload = JSON.parse(options.body);
    assert.equal(payload.provider.zdr, true);
    assert.equal(payload.provider.data_collection, "deny");
    assert.equal(payload.provider.require_parameters, true);
    attempts.push(payload.model);
    if (failPrimary && payload.model === primary.model) return { ok: false, status: 429, headers: new Headers(), text: async () => "Shared capacity" };
    return { ok: true, json: async () => ({ ...(omitReportedModel ? {} : { model: payload.model }), usage: { cost: 0 }, choices: [{ message: { content: "{}" } }] }) };
  };
  const { resilientRequest, getCommsProviderRoutingShadow } = await import("../services/shared/utils/ai-service.js");
  const options = { messages: [{ role: "user", content: "Synthetic fixture" }], response_format: { type: "json_object" },
    maxRetries: 0, max_tokens: 40, validateContent: JSON.parse };
  for (let i = 0; i < 2; i++) await resilientRequest(routeKey, options);
  failPrimary = true;
  for (let i = 0; i < 8; i++) await resilientRequest(routeKey, options);
  assert.equal(getCommsProviderRoutingShadow().routes.find(x => x.routeKey === routeKey).state, "candidate_for_controlled_review");
  assert.equal(attempts.length, 18);
  await assert.rejects(resilientRequest(routeKey, { ...options, beforeProviderAttempt() { throw new Error("quota"); } }), { code: "AI_PROVIDER_ATTEMPT_DENIED" });
  assert.equal(attempts.length, 18);
  await resilientRequest(routeKey, options);
  assert.deepEqual(attempts.slice(-2), [primary.model, fallback.model]);
  assert.equal(attempts.length, 20);
  omitReportedModel = true;
  await resilientRequest(routeKey, options);
  assert.equal(getCommsProviderRoutingShadow().routes.find(x => x.routeKey === routeKey)
    .evidence[1].otherFailures, 1);
  process.env.COMMS_HUB_PROVIDER_ROUTING_SHADOW_ENABLED = "false";
  assert.deepEqual(getCommsProviderRoutingShadow(), { state: "disabled", changesRouting: false, routes: [] });
});
