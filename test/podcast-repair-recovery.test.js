import test from "node:test";
import assert from "node:assert/strict";
import { evaluateOperationWindowClaim, operationWindowPollStatus } from "../services/ops/operationWindowState.js";
import { podcastRepairFingerprint } from "../services/ops/podcastRepairRecovery.js";

const nowMs = Date.parse("2026-12-18T16:00:00Z");
const result = { name: "podcast", sessionId: "TT-2026-12-18", ok: false, retryable: false, reason: "PODCAST_TRANSCRIPT_QA_EXHAUSTED" };
const receipt = { id: "2026-12-18:friday-pm", window: "friday-pm", status: "failed", attempt: 99, podcastRepairFingerprint: "a".repeat(64), results: [result] };
const options = { allowRecovery: true, nowMs, podcastRepairFingerprint: "b".repeat(64), recoveryCooldownMs: 0, maxAttempts: 3 };

test("only a changed script implementation reopens the exact QA failure once", () => {
  assert.match(podcastRepairFingerprint(), /^[a-f0-9]{64}$/);
  assert.equal(evaluateOperationWindowClaim(receipt, options).podcastRepairRecovery, true);
  assert.equal(operationWindowPollStatus(receipt, options).recoveryAvailable, true);
  for (const denied of [
    { ...receipt, podcastRepairRecoveryUsed: true },
    { ...receipt, podcastRepairFingerprint: options.podcastRepairFingerprint },
    { ...receipt, podcastRepairFingerprint: null },
    { ...receipt, id: "2026-12-11:friday-pm" },
    { ...receipt, results: [{ ...result, sessionId: "TT-2026-12-11" }] },
    { ...receipt, results: [{ ...result, reason: "PROVIDER_UNKNOWN" }] },
    { ...receipt, results: [result, { name: "social", ok: false, retryable: false }] },
    { ...receipt, status: "completed" },
  ]) assert.equal(evaluateOperationWindowClaim(denied, options).claimable, false);
  assert.equal(evaluateOperationWindowClaim(receipt, { ...options, allowRecovery: false }).claimable, false);
});
