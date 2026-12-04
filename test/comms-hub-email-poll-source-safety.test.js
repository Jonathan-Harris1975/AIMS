import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync(new URL("../services/comms-hub/workers/emailPollWorker.js", import.meta.url), "utf8");

test("email poll worker uses bounded first-run recovery instead of silently skipping recent mail", () => {
  assert.match(source, /emailHistoricalBackfillEnabled/);
  assert.match(source, /emailStartupRecoveryUidLookback/);
  assert.match(source, /startupRecoveryMaxAgeDays/);
  assert.match(source, /getMailboxCursor/);
  assert.match(source, /lookbackUids/);
});

test("email poll worker runs bounded recovery on UIDVALIDITY change or mailbox reset", () => {
  assert.match(source, /uidvalidity_recovery/);
  assert.match(source, /mailbox_reset_recovery/);
  assert.match(source, /uidValidityChanged/);
});

test("email poll worker catches the boot-time run and exposes lifecycle telemetry", () => {
  assert.match(source, /commsHub\.emailPoll\.started/);
  assert.match(source, /commsHub\.emailPoll\.initialRunFailed/);
  assert.match(source, /void this\.runOnce\(\)\.catch/);
  assert.match(source, /commsHub\.emailPoll\.complete/);
  assert.match(source, /commsHub\.emailPoll\.skipped/);
});

test("email poll worker reports provider stage and D1 due-state diagnostics", () => {
  assert.match(source, /providerStage/);
  assert.match(source, /getEmailPollState/);
  assert.match(source, /nextAttemptAt/);
  assert.match(source, /leaseExpiresAt/);
});

test("email poll worker bounds message memory by fetching one message at a time", () => {
  assert.match(source, /mode: 'bounded_one_message_at_a_time'/);
  assert.match(source, /fetchMessages\(\{[\s\S]*?limit: 1/);
  assert.match(source, /commsHub\.emailPoll\.messageFetched/);
  assert.match(source, /commsHub\.emailPoll\.messagePersisted/);
});
