import { verifyInferenceKeyPreflight } from "../services/redacted-analysis/inferenceKeyPreflight.js";

// Explicit invocation in the dedicated runtime only; never use ordinary or management credentials.
const mode = process.argv[2];
const prefix = mode === "free" ? "AIMS_REDACTED_FREE_" : mode === "paid" ? "AIMS_REDACTED_PAID_" : null;
const key = prefix && process.env[prefix + "PROVIDER_KEY"];
const forbidden = [process.env.OPENROUTER_API_KEY, process.env.OPENROUTER_API_KEY_ART,
  process.env.OPENROUTER_API_KEY_ART_BACKUP, process.env.OPENROUTER_MANAGEMENT_API_KEY, process.env.OPENROUTER_MASTER_KEY];
const config = prefix && !forbidden.some((value) => value && value === key) ? {
  mode, workspaceId: process.env[prefix + "WORKSPACE_ID"], budgetGuardrailId: process.env[prefix + "BUDGET_GUARDRAIL_ID"],
  keySha256: process.env[prefix + "PROVIDER_KEY_SHA256"],
} : null;
const report = await verifyInferenceKeyPreflight({ config, key });
process.stdout.write(JSON.stringify(report) + "\n");
process.exitCode = report.passed ? 0 : 1;
