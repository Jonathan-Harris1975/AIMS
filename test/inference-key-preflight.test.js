import assert from "node:assert/strict";
import test from "node:test";
import { verifyInferenceKeyPreflight } from "../services/redacted-analysis/inferenceKeyPreflight.js";
import { keyInfo, modelRows, preflightConfig } from "./fixtures/inference-key-fixture.js";

const now = () => Date.UTC(2026, 11, 23);
const key = "fixture-inference-only-not-a-secret";
function fixture(mode, modify = (value) => value, models = modelRows(mode)) {
  const config = preflightConfig(key, mode);
  const calls = [];
  const transport = async (url, options) => {
    calls.push(url);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(options.body, undefined);
    assert.equal(options.headers.Authorization, "Bearer " + key);
    assert.equal(options.signal.aborted, false);
    if (url === "https://openrouter.ai/api/v1/key") return Response.json({ data: modify(keyInfo(config, now())) });
    if (url === "https://openrouter.ai/api/v1/models/user") return Response.json({ data: models });
    assert.fail("unapproved network destination");
  };
  return { args: { config, key, transport, now }, calls };
}
test("both dedicated routes check only fixed read-only surfaces; a different effective budget is not an assignment", async () => {
  for (const mode of ["free", "paid"]) {
    const { args, calls } = fixture(mode);
    assert.deepEqual(await verifyInferenceKeyPreflight(args), {
      schema: "redacted-inference-preflight/v1", passed: true, reason: "preflight_passed", releaseAuthorized: false,
    });
    assert.deepEqual(calls, ["https://openrouter.ai/api/v1/key", "https://openrouter.ai/api/v1/models/user"]);
  }
});
test("wrong secret fingerprint or missing/unknown configuration performs no network reads", async () => {
  const { args, calls } = fixture("paid");
  for (const invalid of [{ key: "different-inference-key-incorrect" }, { config: undefined },
    { config: { ...args.config, mode: "auto" } }, { config: { ...args.config, budgetGuardrailId: "" } }]) {
    assert.equal((await verifyInferenceKeyPreflight({ ...args, ...invalid })).reason, "configuration_unverified");
  }
  assert.deepEqual(calls, []);
});
test("missing identity, training or group ZDR, invalid monthly key cap, missing assigned budget and exhausted budgets deny", async () => {
  for (const [modify, reason] of [
    [(x) => ({ ...x, workspace_id: "wrong" }), "key_identity_unverified"],
    [(x) => ({ ...x, is_management_key: true }), "key_identity_unverified"],
    [(x) => ({ ...x, expires_at: "2026-12-22" }), "key_expiry_unverified"],
    [(x) => ({ ...x, data_policy: {} }), "data_policy_unverified"],
    [(x) => { x.data_policy.zdr_required.other = false; return x; }, "data_policy_unverified"],
    [(x) => { x.data_policy.paid_model_training_disabled = false; return x; }, "data_policy_unverified"],
    [(x) => ({ ...x, limit: 2 }), "key_budget_unverified"],
    [(x) => ({ ...x, limit_reset: "weekly" }), "key_budget_unverified"],
    [(x) => ({ ...x, limit_remaining: 0.1 }), "key_budget_unverified"],
    [(x) => ({ ...x, budgets: [] }), "assigned_budget_unverified"],
    [(x) => ({ ...x, budgets: [x.budgets[0], x.budgets[0]] }), "assigned_budget_unverified"],
    [(x) => { x.budgets[0].resets_at = "2026-12-24"; return x; }, "assigned_budget_unverified"],
    [(x) => { x.budgets[0].include_byok = true; return x; }, "assigned_budget_unverified"],
    [(x) => { x.budgets[0].remaining_usd = 0.1; return x; }, "assigned_budget_unverified"],
    [(x) => { x.effective_budget.remaining_usd = 0; return x; }, "effective_budget_unverified"],
  ]) {
    const { args, calls } = fixture("paid", modify);
    const value = await verifyInferenceKeyPreflight(args);
    assert.equal(value.reason, reason);
    assert.equal(value.releaseAuthorized, false);
    assert.equal(calls.length, 1);
  }
});
test("missing, wrong or duplicate model, malformed/non-200 response and abort fail closed", async () => {
  for (const rows of [[], modelRows("free"), [...modelRows("paid"), ...modelRows("paid")]]) {
    const { args } = fixture("paid", undefined, rows);
    assert.equal((await verifyInferenceKeyPreflight(args)).reason, "model_unverified");
  }
  const { args } = fixture("paid");
  for (const transport of [
    async () => Response.json({ error: "private detail" }, { status: 403 }),
    async () => new Response("bad json", { headers: { "content-type": "application/json" } }),
    async () => { throw new Error("private detail"); },
  ]) assert.equal((await verifyInferenceKeyPreflight({ ...args, transport })).reason, "readback_unavailable");
  const controller = new AbortController();
  controller.abort();
  assert.equal((await verifyInferenceKeyPreflight({ ...args, signal: controller.signal })).passed, false);
});
