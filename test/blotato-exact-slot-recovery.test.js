import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { pollUntil } from "../services/blotato/utils/pollUntil.js";

test("an in-flight render read cannot outlive its wall-clock budget", async () => {
  let signal;
  let calls = 0;
  await assert.rejects(pollUntil({
    label: "render",
    maxAttempts: 4,
    intervalMs: 2,
    maxDurationMs: 25,
    run: (options) => {
      calls += 1;
      signal = options.signal;
      return new Promise(() => {});
    },
    extractStatus: () => "pending",
    isDone: () => false,
    isFailed: () => false,
    isPendingError: () => true,
  }), { code: "blotato-poll-duration-exceeded" });
  assert.equal(calls, 1);
  assert.equal(signal.aborted, true);
});

test("Blotato status response with stalled body is aborted after headers", async (t) => {
  let headersSent = false;
  const server = createServer((req, res) => {
    assert.equal(req.url, "/v2/videos/creations/retained-visual");
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"status":');
    headersSent = true;
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const originalConfig = {
    BLOTATO_API_BASE: process.env.BLOTATO_API_BASE,
    BLOTATO_TIMEOUT_MS: process.env.BLOTATO_TIMEOUT_MS,
    BLOTATO_API_RETRY_ATTEMPTS: process.env.BLOTATO_API_RETRY_ATTEMPTS,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(originalConfig)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.BLOTATO_API_BASE = `http://127.0.0.1:${server.address().port}/v2`;
  process.env.BLOTATO_TIMEOUT_MS = "150";
  process.env.BLOTATO_API_RETRY_ATTEMPTS = "1";
  const { getVisualStatus } = await import("../services/blotato/utils/blotatoClient.js");
  await assert.rejects(getVisualStatus("retained-visual", "fixture"), /timed out/);
  assert.equal(headersSent, true);
});

test("AM and PM trigger reclaim only a known stale rendering visual, once per exact slot", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "blotato-exact-slot-"));
  t.after(() => rm(stateDir, { force: true, recursive: true }));
  process.env.APP_STATE_DIR = stateDir;
  process.env.STATE_BACKEND = "local";
  process.env.BLOTATO_VIDEO_POLL_MAX_DURATION_MS = "120";
  process.env.BLOTATO_KEEPALIVE_ENABLED = "false";
  process.env.BLOTATO_API_KEY = "test-only-fixture";
  for (const day of ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"]) {
    for (const slot of ["AM", "PM"]) process.env[`BLOTATO_SCHEDULE_${day}_${slot}`] = "23:59";
  }
  const calls = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, { method = "GET" } = {}) => {
    calls.push({ url: String(url), method });
    return new Response('{"message":"fixture intentionally stops before channel preflight"}', { status: 401 });
  };

  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
  const old = new Date(Date.now() - 3 * 60_000).toISOString();
  const jobs = ["am", "pm"].map((slot) => ({
    type: "blotato-ai-at-work-publish",
    sessionId: `BLT-ai-at-work-${date}-${slot}`,
    scheduleDate: date,
    scheduleSlot: slot,
    status: "running",
    phase: "video-rendering",
    attempt: 1,
    createdAt: old,
    updatedAt: old,
    videoId: `existing-${slot}`,
    pack: { script: `retained-${slot}` },
    source: { article: { title: "retained article" } },
  }));
  await writeFile(join(stateDir, "job-store.json"), JSON.stringify({ jobs }));
  const { triggerPublishNowJob, isStaleScheduledRender, scheduledRenderRecoveryState } =
    await import("../services/blotato/utils/autoPublishService.js");
  const { getJob, flushJobStoreWrites } = await import("../services/shared/utils/jobStore.js");
  for (const original of jobs) {
    const opts = { scheduleDate: date, scheduleSlot: original.scheduleSlot };
    assert.equal(isStaleScheduledRender(original), true);
    assert.equal(scheduledRenderRecoveryState(original), "stale-paid-render");
    assert.equal(scheduledRenderRecoveryState({ ...original, updatedAt: new Date().toISOString() }), "render-poll-active-or-recent");
    assert.equal(scheduledRenderRecoveryState({ ...original, attempt: 8 }), "render-reconciliation-exhausted");
    assert.equal(scheduledRenderRecoveryState({ ...original, phase: "pre-publish" }), "submission-reconciliation-required");
    assert.equal(scheduledRenderRecoveryState({ ...original, editorialBriefIds: ["fixture"] }), "editorial-brief-reconciliation-required");
    assert.equal(isStaleScheduledRender({ ...original, updatedAt: new Date().toISOString() }), false);
    assert.equal(isStaleScheduledRender({ ...original, phase: "pre-publish" }), false);
    assert.equal(isStaleScheduledRender({ ...original, videoId: null }), false);
    assert.equal(isStaleScheduledRender({ ...original, publicationReferences: [{ submissionOutcome: "ambiguous" }] }), false);
    const results = await Promise.all([
      triggerPublishNowJob({}, "ai-at-work", opts),
      triggerPublishNowJob({}, "ai-at-work", opts),
    ]);
    assert.equal(results.filter((value) => value.started).length, 1);
    const started = results.find((value) => value.started);
    assert.equal(started.sessionId, original.sessionId);
    assert.equal(started.pendingRenderRecovery.visualId, original.videoId);
    assert.equal(started.job.attempt, 2);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(getJob(original.type, original.sessionId)?.videoId, original.videoId);
  }
  await flushJobStoreWrites();
  assert.equal(calls.some((call) => call.method === "POST"), false);
});

test("late displaced slot owner cannot renew or release a replacement owner", async (t) => {
  const { claimDurableLease, releaseDurableLease, renewDurableLease } = await import("../services/shared/utils/durableLease.js");
  const clock = t.mock.method(Date, "now", () => 100_000);
  const options = { namespace: "blotato-scheduled-slot", key: "fencing-test", pendingTtlMs: 30 };
  const original = await claimDurableLease(options);
  assert.equal((await claimDurableLease(options)).claimed, false);
  clock.mock.mockImplementation(() => 100_031);
  const recovery = await claimDurableLease(options);
  assert.equal(recovery.claimed, true);
  assert.equal((await renewDurableLease(original.lease)).updated, false);
  assert.equal((await releaseDurableLease(original.lease)).updated, false);
  assert.equal((await renewDurableLease(recovery.lease)).updated, true);
  await releaseDurableLease(recovery.lease);
});

test("partial failure retains three receipts, retries only the explicit failure, and requires all four", async () => {
  const { missingScheduledChannels, publishPlatforms, retainedSchedulePosts } = await import("../services/blotato/utils/autoPublishService.js");
  process.env.BLOTATO_PUBLISH_STAGGER_MS = "0";
  const platforms = ["instagram", "youtube", "tiktok", "facebook"];
  const firstThree = platforms.slice(0, 3).map((platform) => ({
    platform, confirmed: true, postSubmissionId: `retained-${platform}`, status: "scheduled",
  }));
  assert.deepEqual(missingScheduledChannels(platforms, firstThree), ["facebook"]);
  assert.deepEqual(missingScheduledChannels(platforms, [...firstThree, { platform: "facebook", confirmed: true }]), ["facebook"]);
  assert.deepEqual(missingScheduledChannels(platforms, [
    ...firstThree, { platform: "facebook", confirmed: true, postSubmissionId: "retained-youtube" },
  ]), ["youtube", "facebook"]);
  assert.deepEqual(missingScheduledChannels(platforms, [
    ...firstThree, { platform: "facebook", confirmed: true, scheduleId: "retained-youtube" },
  ]), [], "submission and schedule IDs occupy distinct provider namespaces");
  const retainedPosts = retainedSchedulePosts({ publicationReferences: firstThree });
  const calls = [];
  const confirmed = [];
  const options = {
    platforms,
    retainedPosts,
    scheduledTime: "2026-12-09T20:00:00.000Z",
    onConfirmed: ({ platform }) => confirmed.push(platform),
    publishOne: async ({ platform }) => {
      calls.push(platform);
      return { platform, confirmed: true, scheduleId: "provider-confirmed-facebook" };
    },
  };
  const blocked = await publishPlatforms({ ...options, retryPlatforms: [] });
  assert.equal(blocked[3].status, "rejected");
  assert.deepEqual(calls, []);
  const results = await publishPlatforms({ ...options, retryPlatforms: ["facebook"] });
  assert.deepEqual(missingScheduledChannels(platforms, results.map((item) => item.value)), []);
  assert.deepEqual(calls, ["facebook"]);
  assert.deepEqual(confirmed, ["facebook"]);
});
