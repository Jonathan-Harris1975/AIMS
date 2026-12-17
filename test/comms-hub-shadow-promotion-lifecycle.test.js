import test from "node:test";
import assert from "node:assert/strict";
import { createShadowPromotionLifecycle, advanceShadowPromotionLifecycle } from "../services/shared/intelligence/shadowPromotionLifecycle.js";

const at = Date.parse("2026-12-16T12:00:00Z");
const candidate = { key: "smartResponseMinimumConfidence", current: 0.86, proposed: 0.88, policyVersion: "smart-response/v3" };
const start = () => createShadowPromotionLifecycle(candidate, at);
function evidenceFor(state, observedAt, overrides = {}) {
  return { evidence: {
    source:"isolated_synthetic", candidateRef:state.candidateRef, criticalFailures:0, guardrailRegressions:0,
    stage:state.stage, observedAt, completeCorpus:true, total:11, passed:11, independentOutcomes:true,
    samples:50, calibrationError:0.1, overrideRate:0.05, abortAndRollbackTested:true, ...overrides,
  } };
}

test("isolated promotion rehearsal advances in order but cannot apply settings", () => {
  let state = start();
  const stages = ["offline","shadow","canary","rollout","watch"];
  for (const [i,stage] of stages.entries()) {
    const now = at + i + 1;
    assert.equal(state.stage,stage);
    assert.equal(advanceShadowPromotionLifecycle(state,evidenceFor(state,now,{stage:"wrong"}),now),state);
    state = advanceShadowPromotionLifecycle(state,evidenceFor(state,now),now);
    assert.equal(state.promotionEligible,false);
    assert.equal(state.changesApplied,0);
    assert.equal(state.previous.value,0.86);
    assert.equal(state.proposed.value,0.88);
  }
  assert.equal(state.stage,"simulation_complete");
  assert.deepEqual(state.audit.map(row=>row.stage),stages);
  assert.equal(advanceShadowPromotionLifecycle(state,evidenceFor(state,at+6),at+6),state);
  const reverted=advanceShadowPromotionLifecycle(state,{kind:"rollback",candidateRef:state.candidateRef},at+6);
  assert.equal(reverted.stage,"rolled_back");
  assert.deepEqual(reverted.simulatedRollback,state.previous);
});

test("stale, malformed, forged or weaker candidate evidence cannot advance", () => {
  const state = start(), now = at + 1;
  assert.equal(createShadowPromotionLifecycle({...candidate,proposed:0.85},at),null);
  for (const invalid of [
    {source:"as_sent_label_comparison"}, {candidateRef:"other"}, {observedAt:at-1}, {observedAt:now+1},
    {guardrailRegressions:1}, {completeCorpus:false}, {total:"11"}, {criticalFailures:-1}, {passed:10},
  ]) assert.equal(advanceShadowPromotionLifecycle(state,evidenceFor(state,now,invalid),now),state);
  const shadow=advanceShadowPromotionLifecycle(state,evidenceFor(state,now),now);
  for (const invalid of [{samples:49},{overrideRate:0.051},{calibrationError:0.101},{independentOutcomes:false}]) {
    assert.equal(advanceShadowPromotionLifecycle(shadow,evidenceFor(shadow,now+1,invalid),now+1),shadow);
  }
});

test("critical harm, expiry and explicit rollback retain the original setting with no reopening", () => {
  const baseline=start(), now=at+1;
  const shadow=advanceShadowPromotionLifecycle(baseline,evidenceFor(baseline,now),now);
  const abort=advanceShadowPromotionLifecycle(shadow,evidenceFor(shadow,now+1,{criticalFailures:1}),now+1);
  const expired=advanceShadowPromotionLifecycle(shadow,null,shadow.expiresAt);
  const rollback=advanceShadowPromotionLifecycle(shadow,{kind:"rollback",candidateRef:shadow.candidateRef},now+1);
  assert.equal(abort.reason,"critical_guardrail");
  assert.equal(expired.stage,"expired");
  assert.equal(rollback.stage,"rolled_back");
  for (const state of [abort,expired,rollback]) {
    assert.deepEqual(state.simulatedRollback,baseline.previous);
    assert.equal(advanceShadowPromotionLifecycle(state,evidenceFor(state,state.advancedAt+1),state.advancedAt+1),state);
  }
});
