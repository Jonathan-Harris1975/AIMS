import { createHash, timingSafeEqual } from "node:crypto";
import { MODEL, before, readBoundedJson } from "./policy.js";
import { PAID_MODEL } from "./paidProcessor.js";
import { RESERVATION_NANOS } from "./paidBudget.js";

const KEY_URL = "https://openrouter.ai/api/v1/key";
const MODELS_URL = "https://openrouter.ai/api/v1/models/user";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX = /^[a-f0-9]{64}$/;
const GROUPS = ["anthropic", "google", "openai", "other", "xai"];
const MAX_USD = 1;
const MAX_BYTES = 2_097_152;

function matchesFingerprint(key, expected) {
  return typeof key === "string" && /^[A-Za-z0-9_-]{20,256}$/.test(key) && typeof expected === "string" && HEX.test(expected)
    && timingSafeEqual(createHash("sha256").update(key, "ascii").digest(), Buffer.from(expected, "hex"));
}

export function validPreflightConfig(config, key) {
  return (config?.mode === "free" || config?.mode === "paid") && UUID.test(config.workspaceId || "")
    && UUID.test(config.budgetGuardrailId || "") && matchesFingerprint(key, config.keySha256);
}

function amount(value) { return typeof value === "number" && Number.isFinite(value); }

function currentMonthlyBudget(row, limit, required, now) {
  if (!row || row.reset_interval !== "monthly" || row.include_byok !== false
    || !amount(row.limit_usd) || row.limit_usd <= 0 || row.limit_usd > limit
    || !amount(row.remaining_usd) || row.remaining_usd < required || row.remaining_usd > row.limit_usd
    || !amount(row.spend_usd) || row.spend_usd < 0) return false;
  const date = new Date(now);
  return typeof row.resets_at === "string" && Date.parse(row.resets_at) === Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1);
}

function evaluateKey(data, config, now) {
  const required = config.mode === "paid" ? RESERVATION_NANOS / 1_000_000_000 : Number.EPSILON;
  if (!data || data.workspace_id !== config.workspaceId || data.is_management_key !== false
    || data.is_provisioning_key !== false) return "key_identity_unverified";
  if (data.expires_at !== null && (typeof data.expires_at !== "string" || !(Date.parse(data.expires_at) > now))) {
    return "key_expiry_unverified";
  }
  const policy = data.data_policy;
  if (policy?.free_model_training_disabled !== true || policy.paid_model_training_disabled !== true
    || GROUPS.some((group) => policy.zdr_required?.[group] !== true)) return "data_policy_unverified";
  if (!amount(data.limit) || data.limit <= 0 || data.limit > MAX_USD || data.limit_reset !== "monthly"
    || !amount(data.limit_remaining) || data.limit_remaining < required || data.limit_remaining > data.limit) {
    return "key_budget_unverified";
  }
  const named = Array.isArray(data.budgets) ? data.budgets.filter((b) => b?.guardrail_id === config.budgetGuardrailId) : [];
  if (named.length !== 1 || !currentMonthlyBudget(named[0], MAX_USD, required, now)) return "assigned_budget_unverified";
  // Effective budget is the current limiting budget, not proof of the intended assignment.
  const effective = data.effective_budget;
  if (!effective || !amount(effective.remaining_usd) || effective.remaining_usd < required
    || !amount(effective.limit_usd) || effective.remaining_usd > effective.limit_usd) return "effective_budget_unverified";
  return null;
}

const result = (reason) => ({ schema: "redacted-inference-preflight/v1", passed: reason === "preflight_passed", reason,
  releaseAuthorized: false });

/** Only two authenticated GETs; no prompts, model invocation, writes or policy assignment lookup.
 * Green means preflight only. The private authority still owns logging, retention, endpoint and custody checks.
 */
export async function verifyInferenceKeyPreflight({ config, key, transport = globalThis.fetch, signal, now = Date.now } = {}) {
  if (!validPreflightConfig(config, key) || typeof transport !== "function") return result("configuration_unverified");
  const start = now();
  try {
    const checked = await before(start + 3000, now, signal, async (scope) => {
      const read = async (url) => {
        const response = await transport(url, {
          method: "GET", redirect: "error", cache: "no-store", signal: scope,
          headers: { Authorization: "Bearer " + key, Accept: "application/json", "Cache-Control": "no-cache" },
        });
        if (response.status !== 200) {
          void response.body?.cancel().catch(() => {});
          throw new Error("unverified");
        }
        return readBoundedJson(response, MAX_BYTES, scope, { fromProvider: true });
      };
      const keyInfo = await read(KEY_URL);
      const reason = evaluateKey(keyInfo?.data, config, now());
      if (reason) return reason;
      const models = await read(MODELS_URL);
      const model = config.mode === "free" ? MODEL : PAID_MODEL;
      const matches = Array.isArray(models?.data) ? models.data.filter((row) => row?.id === model) : [];
      return matches.length === 1 ? "preflight_passed" : "model_unverified";
    });
    return signal?.aborted || now() < start || now() >= start + 3000 ? result("readback_unavailable") : result(checked);
  } catch {
    return result("readback_unavailable");
  }
}
