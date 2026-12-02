import test from "node:test";
import assert from "node:assert/strict";
import {
  __otpBrokerTestHooks,
  beginKdpOtpChallenge,
  deliverKdpOtpFromTextBee,
  extractAmazonOtp,
  getKdpOtpChallengeStatus,
  getKdpOtpDeliveryStatus,
} from "../services/kdp/otpBroker.js";

const originalAllowlist = process.env.KDP_OTP_ALLOWED_SENDERS;

test.afterEach(() => {
  __otpBrokerTestHooks.reset();
  if (originalAllowlist === undefined) delete process.env.KDP_OTP_ALLOWED_SENDERS;
  else process.env.KDP_OTP_ALLOWED_SENDERS = originalAllowlist;
});

test("OTP extraction requires an allow-listed sender and Amazon-branded code text", () => {
  process.env.KDP_OTP_ALLOWED_SENDERS = "AMAZON, 12345";
  assert.equal(extractAmazonOtp("Your Amazon security code is 123456", "amazon"), "123456");
  assert.equal(extractAmazonOtp("Your Amazon verification code: 654321", "AMAZON"), "654321");
  assert.equal(extractAmazonOtp("Your verification code is 123456", "amazon"), null);
  assert.equal(extractAmazonOtp("Your Amazon security code is 123456", "unknown"), null);
  assert.equal(extractAmazonOtp("Your Amazon alert is 123456", "amazon"), null);
});

test("TextBee rejection reasons identify why an OTP was not delivered", () => {
  process.env.KDP_OTP_ALLOWED_SENDERS = "AMAZON";
  assert.deepEqual(deliverKdpOtpFromTextBee({ sender: "Amazon", message: "Amazon code 123456" }), {
    accepted: false,
    reason: "no_active_challenge",
  });

  const challenge = beginKdpOtpChallenge({ timeoutMs: 30_000 });
  const cancellation = challenge.promise.catch(() => undefined);
  assert.deepEqual(deliverKdpOtpFromTextBee({ sender: "Other", message: "Amazon code 123456" }), {
    accepted: false,
    reason: "sender_not_allowed",
  });
  assert.deepEqual(deliverKdpOtpFromTextBee({ sender: "Amazon", message: "Your parcel is on the way" }), {
    accepted: false,
    reason: "non_amazon_message",
  });
  assert.deepEqual(deliverKdpOtpFromTextBee({ sender: "Amazon", message: "Amazon sign-in request" }), {
    accepted: false,
    reason: "verification_code_not_found",
  });
  challenge.cancel();
  return cancellation;
});

test("an OTP resolves exactly one active challenge and is not retained", async () => {
  process.env.KDP_OTP_ALLOWED_SENDERS = "AMAZON";
  const challenge = beginKdpOtpChallenge({ timeoutMs: 30_000 });
  assert.deepEqual(getKdpOtpChallengeStatus(), {
    active: true,
    challengeId: challenge.challengeId,
    startedAt: getKdpOtpChallengeStatus().startedAt,
    expiresAt: getKdpOtpChallengeStatus().expiresAt,
  });

  assert.deepEqual(deliverKdpOtpFromTextBee({
    sender: "Amazon",
    message: "Your Amazon verification code is 123456",
  }), { accepted: true, challengeId: challenge.challengeId });
  assert.equal(await challenge.promise, "123456");
  assert.deepEqual(getKdpOtpChallengeStatus(), { active: false });
  assert.equal(deliverKdpOtpFromTextBee({ sender: "Amazon", message: "Amazon code 654321" }).accepted, false);
});

test("only one OTP challenge can be active at once", () => {
  const challenge = beginKdpOtpChallenge({ timeoutMs: 30_000 });
  const cancellation = challenge.promise.catch(() => undefined);
  assert.throws(() => beginKdpOtpChallenge(), /already active/);
  challenge.cancel();
  assert.deepEqual(getKdpOtpChallengeStatus(), { active: false });
  return cancellation;
});

test("OTP delivery diagnostics expose only safe acceptance outcomes, never codes or sender IDs", async () => {
  process.env.KDP_OTP_ALLOWED_SENDERS = "Amazon";
  const challenge = beginKdpOtpChallenge({ timeoutMs: 30_000 });
  assert.equal(deliverKdpOtpFromTextBee({
    sender: "Other", message: "Amazon code 123456",
  }).reason, "sender_not_allowed");
  assert.equal(getKdpOtpDeliveryStatus().reason, "sender_not_allowed");
  assert.equal(getKdpOtpDeliveryStatus().accepted, false);
  assert.equal(deliverKdpOtpFromTextBee({
    sender: "Amazon", message: "Amazon code 123456",
  }).accepted, true);
  assert.equal(await challenge.promise, "123456");
  assert.equal(getKdpOtpDeliveryStatus().reason, "consumed");
  assert.equal(getKdpOtpDeliveryStatus().accepted, true);
  assert.equal(JSON.stringify(getKdpOtpDeliveryStatus()).includes("123456"), false);
  assert.equal(JSON.stringify(getKdpOtpDeliveryStatus()).includes("Amazon"), false);
});

test("stale retry from an earlier login cannot satisfy the current OTP challenge", async () => {
  process.env.KDP_OTP_ALLOWED_SENDERS = "Amazon";
  const challenge = beginKdpOtpChallenge({ timeoutMs: 30_000 });
  assert.equal(deliverKdpOtpFromTextBee({
    sender: "Amazon", message: "Amazon security code 123456",
    receivedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  }).reason, "stale_message");
  assert.equal(getKdpOtpChallengeStatus().active, true);
  assert.equal(deliverKdpOtpFromTextBee({
    sender: "Amazon", message: "Amazon security code 987654",
    receivedAt: new Date().toISOString(),
  }).accepted, true);
  assert.equal(await challenge.promise, "987654");
  assert.equal(getKdpOtpDeliveryStatus().reason, "consumed");
  assert.equal(JSON.stringify(getKdpOtpDeliveryStatus()).includes("987654"), false);
});

test("an authorized SMS arriving after a delay satisfies an active challenge only", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  process.env.KDP_OTP_ALLOWED_SENDERS = "Amazon";
  const challenge = beginKdpOtpChallenge({ timeoutMs: 45_000 });
  t.mock.timers.tick(20_000);
  assert.equal(deliverKdpOtpFromTextBee({
    sender: "Amazon", message: "Amazon security code 123456", receivedAt: new Date().toISOString(),
  }).accepted, true);
  assert.equal(await challenge.promise, "123456");
});

test("no SMS results in a bounded timeout and leaves no challenge to consume", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const challenge = beginKdpOtpChallenge({ timeoutMs: 30_000 });
  const rejected = assert.rejects(challenge.promise, /challenge timed out/);
  t.mock.timers.tick(30_000);
  await rejected;
  assert.deepEqual(getKdpOtpChallengeStatus(), { active: false });
  assert.equal(deliverKdpOtpFromTextBee({ sender: "Amazon", message: "Amazon code 123456" }).reason,
    "no_active_challenge");
});
