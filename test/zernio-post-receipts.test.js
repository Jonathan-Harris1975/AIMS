import test from "node:test";
import assert from "node:assert/strict";
import { assessZernioPostTargets } from "../services/zernio/utils/postReceipts.js";

const facebook = { platform: "facebook", accountId: "f-one" };
const instagram = { platform: "instagram", accountId: "i-one" };
const expected = [facebook, instagram];
const pending = (row) => ({ ...row, status: "pending" });

test("only exact, distinct account rows under an accepted post are scheduled", () => {
  const all = [pending(facebook), pending({ ...instagram, accountId: { _id: "i-one" } })];
  const verify = (platforms) => assessZernioPostTargets({ status: "scheduled", platforms }, expected);
  assert.equal(verify(all).state, "scheduled");
  assert.equal(verify(all).published, false);
  assert.equal(verify([all[0]]).state, "unverified");
  assert.equal(verify([all[0], all[0]]).state, "unverified");
  assert.equal(verify([all[0], { ...all[1], accountId: "another" }]).state, "unverified");
  assert.equal(verify([all[0], { ...all[1], platform: "facebook" }]).state, "unverified");
  assert.equal(verify([...all, pending({ ...facebook, accountId: "f-two" })]).state, "unverified");
});

test("a partial provider post is blocked even if another platform published", () => {
  const post = { status: "partial", platforms: [
    { ...facebook, status: "published", platformPostId: "published-f" },
    { ...instagram, status: "failed", errorCategory: "provider" },
  ] };
  const receipt = assessZernioPostTargets(post, expected);
  assert.equal(receipt.state, "blocked");
  assert.equal(receipt.scheduled, false);
  assert.equal(receipt.published, false);
  assert.equal(receipt.accounts[0].platformPostId, "published-f");
});

test("published proof needs evidence per account and cannot be inferred from status alone", () => {
  const platforms = [
    { ...facebook, status: "published", platformPostId: "published-f" },
    { ...instagram, status: "published", platformPostUrl: "https://example.org/p/published-i" },
  ];
  assert.equal(assessZernioPostTargets({ status: "published", platforms }, expected).state, "published");
  platforms[1].platformPostUrl = null;
  assert.equal(assessZernioPostTargets({ status: "published", platforms }, expected).published, false);
});

test("partial Zernio submission is retained and reconciled by GET, never by creating a second post", async (t) => {
  const { createServer } = await import("node:http");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const stateDir = await mkdtemp(join(tmpdir(), "zernio-receipts-"));
  let creates = 0;
  let reads = 0;
  let complete = false;
  let replay = false;
  let submitted = null;
  let loseResponse = false;
  let queueVisible = false;
  let failRead = false;
  const accounts = expected.map((row) => ({ _id: row.accountId, platform: row.platform, isActive: true, canPost: true }));
  let postId = "exact-provider-post";
  const providerPost = () => ({ post: {
    _id: postId,
    status: complete ? "scheduled" : "partial",
    scheduledFor: submitted?.scheduledFor || "2027-01-01T12:00:00Z",
    content: submitted?.content,
    mediaItems: submitted?.mediaItems,
    platforms: [pending(facebook), { ...instagram, status: complete ? "pending" : "failed" }],
  } });
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    let data;
    if (path === "/profiles") data = { profiles: [{ _id: "profile-1", name: "General" }] };
    else if (path === "/accounts" || path === "/accounts/health") data = { accounts };
    else if (path === "/posts" && req.method === "GET") data = { posts: queueVisible ? [providerPost().post] : [] };
    else if (path === "/posts" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (!submitted) submitted = JSON.parse(body);
      creates += 1;
      if (loseResponse) { res.destroy(); return; }
      res.statusCode = 207;
      data = replay ? { existingPost: providerPost().post } : providerPost();
    } else if (path === "/posts/" + postId) {
      reads += 1;
      if (failRead) { res.statusCode = 503; data = {}; }
      else data = providerPost();
    } else res.statusCode = 404;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(data || {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(stateDir, { force: true, recursive: true });
  });
  Object.assign(process.env, {
    NODE_ENV: "test", STATE_BACKEND: "local", APP_STATE_DIR: stateDir,
    ZERNIO_API_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    ZERNIO_REQUIRED_PLATFORMS: "facebook,instagram", ZERNIO_VALIDATE_TARGET_ACCOUNTS: "true",
    ZERNIO_API_RETRY_ATTEMPTS: "1", ZERNIO_REQUIRE_SCHEDULE_CONFIRMATION: "true", LOG_LEVEL: "silent",
  });
  const { claimZernioSlot, scheduleToZernio } = await import("../services/zernio/utils/socialScheduler.js");
  const { releaseScheduleSlot, writeZernioState } = await import("../services/zernio/utils/state.js");
  const { flushStateWrites } = await import("../services/shared/utils/stateFile.js");
  const input = { scope: "daily:friday", scheduledDateTime: "2027-01-01 12:00", profileName: "General", accountId: "ALL", apiKey: "fixture" };
  const claim = await claimZernioSlot(input);
  assert.equal(claim.claimed, true);
  const duplicateClaim = await claimZernioSlot(input);
  assert.equal(duplicateClaim.claimed, false);
  await releaseScheduleSlot(duplicateClaim);
  assert.equal((await claimZernioSlot(input)).claimed, false);
  await assert.rejects(scheduleToZernio({ ...input, post: { content: "Distinct fixture caption", imageUrl: "https://images.jonathan-harris.online/test.png" },
    idempotencySeed: claim.key, slotClaim: claim }), { code: "zernio-schedule-reconciliation-required" });
  await releaseScheduleSlot(claim);
  assert.equal(creates, 1);
  assert.equal(reads, 1);
  await assert.rejects(claimZernioSlot({ ...input, force: true }), { code: "zernio-schedule-reconciliation-required" });
  assert.equal(reads, 2);
  // A different worker may have no retained summary. The per-slot lease
  // still owns the acknowledged post, even if an operator requested force.
  writeZernioState({ slotClaims: [] });
  await flushStateWrites();
  await assert.rejects(claimZernioSlot({ ...input, force: true }), { code: "zernio-schedule-reconciliation-required" });
  assert.equal(reads, 3);
  failRead = true;
  await assert.rejects(claimZernioSlot(input), { code: "zernio-schedule-reconciliation-required", statusCode: 503, nonRetryable: false });
  assert.equal(creates, 1);
  failRead = false;
  complete = true;
  const recovered = await claimZernioSlot(input);
  assert.equal(recovered.claimed, false);
  assert.equal(recovered.existing.result.scheduleVerification.accepted, true);
  assert.equal(recovered.existing.result.scheduleVerification.targetReceipt.accounts.length, 2);
  assert.equal(creates, 1);
  assert.equal(reads, 5);
  // The same provider ID on an idempotent acknowledgement is not a newly
  // created row. It must not enter a caller's rollback set.
  replay = true;
  await assert.rejects(scheduleToZernio({
    ...input, post: { content: "Replay fixture caption", imageUrl: "https://images.jonathan-harris.online/test.png" },
    idempotencySeed: claim.key,
  }), { code: "zernio-schedule-reconciliation-required" });
  const original = await scheduleToZernio({
    ...input, post: { content: submitted.content, imageUrl: submitted.mediaItems[0].url },
    idempotencySeed: claim.key,
  });
  assert.equal(original.providerAcceptedExisting, true);
  assert.equal(original.scheduled, false);
  assert.equal(original.scheduleVerification.accepted, true);

  // A provider may accept a POST but the connection dies before any ID is
  // returned. Restart/force must not render or submit replacement copy.
  const previousCreates = creates;
  submitted = null;
  replay = false;
  loseResponse = true;
  postId = "lost-response-post";
  const next = { ...input, scheduledDateTime: "2027-01-02 12:00" };
  const nextClaim = await claimZernioSlot(next);
  await assert.rejects(scheduleToZernio({ ...next,
    post: { content: "Original approved next caption", imageUrl: "https://images.jonathan-harris.online/next.png" },
    idempotencySeed: nextClaim.key, slotClaim: nextClaim }));
  await releaseScheduleSlot(nextClaim);
  assert.equal(creates, previousCreates + 1);
  writeZernioState({ slotClaims: [] });
  await flushStateWrites();
  await assert.rejects(claimZernioSlot({ ...next, force: true }), { code: "zernio-schedule-reconciliation-required" });
  assert.equal(creates, previousCreates + 1);
  queueVisible = true;
  const readback = await claimZernioSlot(next);
  assert.equal(readback.claimed, false);
  assert.equal(readback.existing.result.scheduleVerification.accepted, true);
  assert.equal(readback.existing.result.scheduleVerification.id, "lost-response-post");
  assert.equal(creates, previousCreates + 1);
});
