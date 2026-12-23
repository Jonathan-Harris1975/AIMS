import { createHash } from "node:crypto";
import { MODEL } from "../../services/redacted-analysis/policy.js";
import { PAID_MODEL } from "../../services/redacted-analysis/paidProcessor.js";
export const workspaceId = "fa5b1128-4d61-4d33-8e41-d1f4739b02aa";
export const budgetGuardrailId = "fa5b1128-4d61-4d33-8e41-d1f4739b02ab";
export const preflightConfig = (key, mode, workspace = workspaceId) => ({
  mode, workspaceId: workspace, budgetGuardrailId, keySha256: createHash("sha256").update(key).digest("hex"),
});
export const keyInfo = (config, clock) => {
  const next = new Date(clock);
  const budget = { guardrail_id: config.budgetGuardrailId, limit_usd: 1, remaining_usd: 0.8,
    spend_usd: 0.2, include_byok: false, reset_interval: "monthly",
    resets_at: new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1)).toISOString() };
  return { workspace_id: config.workspaceId, is_management_key: false, is_provisioning_key: false, expires_at: null,
    data_policy: { free_model_training_disabled: true, paid_model_training_disabled: true,
      zdr_required: { anthropic: true, google: true, openai: true, other: true, xai: true } },
    limit: 1, limit_reset: "monthly", limit_remaining: 0.9, budgets: [budget],
    effective_budget: { ...budget, guardrail_id: "alternate-effective-budget", remaining_usd: 0.4 } };
};
export const modelRows = (mode) => [{ id: mode === "free" ? MODEL : PAID_MODEL }];
