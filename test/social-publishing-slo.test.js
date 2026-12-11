import test from "node:test";
import assert from "node:assert/strict";
import { assessSocialPublishingSlo } from "../services/social/publishingSlo.js";
import { resolveZernioScheduledDateTime, verifyZernioScheduleResponse } from "../services/zernio/utils/socialScheduler.js";
import { assertBlotatoPaidRenderWindow, resolveBlotatoScheduledTime } from "../services/blotato/utils/autoPublishService.js";

test("only all-account publication by the original time passes the social SLO", () => {
  const scheduledAt = "2026-12-17T18:30:00Z";
  const next = "2026-12-17T18:30:01Z";
  const receipts = [
    { destination: "fb", postId: "f", status: "published", publishedAt: scheduledAt },
    { destination: "ig", postId: "i", status: "published", publishedAt: scheduledAt },
  ];
  const slot = { scheduledAt, destinations: ["fb", "ig"] };
  const result = assessSocialPublishingSlo([
    { ...slot, key: "on-time", receipts: [...receipts, receipts[0]] },
    { ...slot, key: "late", receipts: [receipts[0], { ...receipts[1], publishedAt: next }] },
    { ...slot, key: "unknown", receipts: [receipts[0], { ...receipts[1], status: "scheduled" }] },
    { ...slot, key: "duplicate", receipts: [...receipts, { ...receipts[0], postId: "f2" }] },
    { ...slot, key: "future", scheduledAt: "2026-12-18T18:30:00Z" },
    { key: "optional", required: false },
  ], new Date("2026-12-17T19:00:00Z"));
  assert.deepEqual(result, { due: 4, onTime: 1, late: 1, missingOrUnverified: 1, duplicate: 1,
    notDue: 1, notRequired: 1, unsuccessful: 3, unsuccessfulRate: 0.75, target: 0.005, meetsObservedTarget: false });
});

test("production refuses a quiet time move and any paid Blotato render without enough runway", (t) => {
  const values = {
    NODE_ENV: "production", ZERNIO_SCHEDULE_RECOVERY_ENABLED: "true", ZERNIO_SCHEDULE_MIN_LEAD_MS: "900000",
    BLOTATO_SCHEDULE_RECOVERY_ENABLED: "true", BLOTATO_SCHEDULE_MIN_LEAD_MS: "900000",
    BLOTATO_VIDEO_POLL_MAX_DURATION_MS: "1800000", BLOTATO_SCHEDULE_THURSDAY_AM: "10:30",
  };
  const prior = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  t.after(() => Object.entries(prior).forEach(([k,v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; }));
  assert.throws(() => resolveZernioScheduledDateTime("2026-12-17 18:30", new Date("2026-12-17T18:20:00Z")),
    { code: "zernio-schedule-slot-missed" });
  assert.throws(() => resolveZernioScheduledDateTime("2026-12-17 18:30", new Date("2026-12-18T00:05:00Z")),
    { code: "zernio-schedule-slot-missed" });
  assert.equal(resolveZernioScheduledDateTime("2026-12-17 18:30", new Date("2026-12-17T16:50:00Z")).scheduledDateTime, "2026-12-17 18:30");
  const target = resolveBlotatoScheduledTime("am", new Date("2026-12-17T09:00:00Z"), "2026-12-17");
  assert.equal(target, "2026-12-17T10:30:00.000Z");
  assert.doesNotThrow(() => assertBlotatoPaidRenderWindow(target, new Date("2026-12-17T09:25:00Z")));
  assert.throws(() => assertBlotatoPaidRenderWindow(target, new Date("2026-12-17T09:25:01Z")),
    { code: "blotato-paid-render-deadline" });
  assert.throws(() => resolveBlotatoScheduledTime("am", new Date("2026-12-17T10:16:00Z"), "2026-12-17"),
    { code: "blotato-schedule-slot-missed" });
  const replay = verifyZernioScheduleResponse({ existingPost: {
    id: "known", status: "scheduled", scheduledFor: "2026-12-17T18:35:00Z",
  } }, "2026-12-17 18:30");
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.matchesOriginalTime, false);
});
