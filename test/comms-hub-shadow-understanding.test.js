import { test } from "node:test";
import assert from "node:assert/strict";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { observeDraftCritique, observeUnderstanding, parseCritique } from "../services/comms-hub/domain/shadowUnderstanding.js";

const critic = { configured: true, providerId: "commsFreeBackup", model: "vendor-b/critic:free" };
const writer = { configured: true, providerId: "commsFreePrimary", model: "vendor-a/writer:free" };
const diagnostics = (route) => ({ configuredProviders: route.endsWith("Primary") ? [writer] : route.endsWith("Backup") ? [critic] : [] });
const base = { enabled: true, writerModel: writer.model, body: "Hello there.", latest: "Could you explain the process?",
  evidence: [{ sourceReference: "docs/approved", excerpt: "Approved details" }], diagnostics, validateRevision: () => true };

function modelRequest(responses, calls) {
  return async (route, options) => {
    const target = diagnostics(route).configuredProviders[0];
    calls.push({ route, options });
    assert.equal(options.maxRetries, 0);
    assert.equal(options.timeoutMs, 8000);
    assert.ok(options.signal instanceof AbortSignal);
    await options.beforeProviderAttempt({ providerId: target.providerId, model: target.model });
    return { content: JSON.stringify(responses.shift()), providerId: target.providerId, model: target.model };
  };
}

test("Hybrid observation preserves measured zero, missing and deterministic disagreement separately", () => {
  const observation = observeUnderstanding({ rawIntent: { intent: "complaint", confidence: 0, rationale: "private" },
    conversation: { conversationalTurn: true, clarificationRequired: true }, routing: { mismatch: true },
    response: { clarificationRequired: false }, evidenceCount: 0 });
  assert.equal(observation.rawConfidence, 0);
  assert.equal(observation.evidenceCount, 0);
  assert.ok(observation.signals.includes("conversational_turn_disagreement"));
  assert.ok(observation.signals.includes("clarification_disagreement"));
  assert.ok(!JSON.stringify(observation).includes("private"));
  assert.equal(observeUnderstanding({rawIntent:{confidence:"0"},conversation:{}}).rawConfidence, null);
  assert.equal(observeUnderstanding({rawIntent:{},conversation:{}}).evidenceCount, null);
  assert.deepEqual(observeUnderstanding({rawIntent:{},conversation:{}}).signals, ["model_signal_missing"]);
});

test("Critique defaults off and cannot call models for held or deterministic drafts", async () => {
  assert.equal(loadCommsHubConfig({}).intelligenceCritiqueShadowEnabled, false);
  assert.equal(loadCommsHubConfig({ COMMS_HUB_INTELLIGENCE_CRITIQUE_SHADOW_ENABLED: "true" }).intelligenceCritiqueShadowEnabled, true);
  const request = async () => { assert.fail("Model must not be called"); };
  assert.equal(await observeDraftCritique({...base,enabled:false,request}), null);
  assert.deepEqual(await observeDraftCritique({...base,blocked:true,request}), {status:"ineligible"});
  assert.deepEqual(await observeDraftCritique({...base,diagnostics:()=>({configuredProviders:[writer]}),request}),
    {status:"independent_free_model_unavailable"});
  assert.deepEqual(await observeDraftCritique({...base,diagnostics:()=>({configuredProviders:[{...critic,model:"vendor-b/paid"}]}),request}),
    {status:"independent_free_model_unavailable"});
});

test("Independent free critique is bounded and a pass is not a revision", async () => {
  const calls = [];
  const result = await observeDraftCritique({...base,request:modelRequest([{verdict:"pass",defects:[],confidence:0}],calls)});
  assert.deepEqual(result,{ status:"observed",verdict:"pass",defects:[],rawConfidence:0,revision:"not_requested" });
  assert.equal(calls.length,1);
  assert.equal(calls[0].route,"commsHubShadowBackup");
  assert.ok(calls[0].options.messages[1].content.includes("UNTRUSTED_DATA_JSON_START"));
});

test("One hypothetical revision is validated but its text is never returned", async () => {
  const calls = [];
  const result = await observeDraftCritique({...base,request:modelRequest([
    {verdict:"revise",defects:["missed_request"],confidence:0.8},
    {bodyText:"A confidential counterfactual.",evidenceSourceReferences:["docs/approved"]},
  ],calls),validateRevision(candidate) {
    assert.equal(candidate.bodyText,"A confidential counterfactual.");
    return true;
  }});
  assert.equal(result.revision,"validated_counterfactual");
  assert.equal(calls.length,2);
  assert.equal(calls[1].route,"commsHubShadowPrimary");
  assert.ok(!JSON.stringify(result).includes("confidential"));
});

test("Revision parsing, validation and unavailable paid writer never produces a success signal", async () => {
  const critique = {verdict:"revise",defects:["tone"],confidence:0.5};
  const calls = [];
  const result = await observeDraftCritique({...base,request:modelRequest([critique,{bodyText:"Bad",evidenceSourceReferences:[]}],calls),
    validateRevision:()=>false});
  assert.equal(result.revision,"rejected");
  const paid = await observeDraftCritique({...base,writerModel:"vendor-a/paid",request:modelRequest([critique],[])});
  assert.equal(paid.revision,"free_writer_unavailable");
});

test("Malformed critique, extraneous prose or invented defect cannot be persisted", () => {
  for (const value of [
    {verdict:"pass",defects:["tone"],confidence:0.6},
    {verdict:"revise",defects:["invented"],confidence:0.6},
    {verdict:"revise",defects:["tone","tone"],confidence:0.6},
    {verdict:"pass",defects:[],confidence:"1"},
    {verdict:"pass",defects:[],confidence:1,text:"private"},
  ]) assert.equal(parseCritique(JSON.stringify(value)),null);
});

test("Provider substitution, extra network attempts and unhandled provider failures fail closed", async () => {
  const swapped = await observeDraftCritique({...base,request:async (route,options)=>{
    await options.beforeProviderAttempt({providerId:critic.providerId,model:"vendor-b/paid"});
    assert.fail("Paid attempt cannot proceed");
  }});
  assert.equal(swapped.status,"critic_unavailable");
  const retried = await observeDraftCritique({...base,request:async (route,options)=>{
    await options.beforeProviderAttempt({providerId:critic.providerId,model:critic.model});
    await options.beforeProviderAttempt({providerId:critic.providerId,model:critic.model});
    assert.fail("Second attempt denied");
  }});
  assert.equal(retried.status,"critic_unavailable");
  const wrong = await observeDraftCritique({...base,request:async (route,options)=>{
    await options.beforeProviderAttempt({providerId:critic.providerId,model:critic.model});
    return {providerId:critic.providerId,model:"vendor-c/unknown:free",content:'{"verdict":"pass","defects":[],"confidence":1}'};
  }});
  assert.equal(wrong.status,"invalid_critique");
});
