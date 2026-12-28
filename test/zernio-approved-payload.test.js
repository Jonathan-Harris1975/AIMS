import test from "node:test";
import assert from "node:assert/strict";
import { approvedSchedulePayloadHash } from "../services/zernio/utils/state.js";
import { assessApprovedZernioPayload, mustHoldMiniSeriesForRetainedSlots } from "../services/zernio/utils/socialScheduler.js";

const payload = {
  title: "Original approved reference", content: "Exact approved original copy", scheduledFor: "2027-01-01T12:00:00Z", timezone: "Europe/London",
  mediaItems: [{ type: "image", url: "https://images.example.org/approved.png" }],
  platforms: [{ platform: "facebook", accountId: "fb-1" }, { platform: "instagram", accountId: "ig-1", customContent: "Approved platform variant" }],
};
const record = () => ({
  id: "approved-id", status: "scheduled", scheduledFor: payload.scheduledFor,
  title: payload.title, content: payload.content, mediaItems: payload.mediaItems,
  platforms: payload.platforms.map((part) => ({ ...part, status: "pending" })),
});
const verify = (post) => assessApprovedZernioPayload({ existingPost: post }, payload, payload.scheduledFor);

test("idempotent replay requires exact approved copy, media, target variant, accounts and slot", () => {
  assert.equal(verify(record()).accepted, true);
  assert.equal(verify({ ...record(), content: `  ${payload.content}\r\n` }).accepted, true);
  assert.equal(verify({ ...record(), mediaUrls: [payload.mediaItems[0].url] }).accepted, true);
  for (const patch of [
    { content: "New copy after retry" },
    { title: "Changed reference" },
    { content: "Exact approved\noriginal copy" },
    { content: "" },
    { mediaItems: [] },
    { mediaItems: [...payload.mediaItems, ...payload.mediaItems] },
    { mediaUrls: ["https://images.example.org/other.png"] },
    { mediaItems: [{ type: "image", url: "https://images.example.org/other.png" }] },
    { scheduledFor: "2027-01-01T12:01:00Z" },
    { platforms: record().platforms.slice(0, 1) },
    { platforms: record().platforms.map((row) => ({ ...row, customContent: undefined })) },
    { status: "partial" },
  ]) assert.equal(verify({ ...record(), ...patch }).accepted, false);
});
test("any live retained part of the exact intended series prevents creating a mixed replacement", () => {
  const keys = new Set(["series-a-part-1", "series-a-part-2", "series-a-part-3"]);
  const now = 1000;
  assert.equal(mustHoldMiniSeriesForRetainedSlots([{ key: "series-a-part-2", expiresAt: now + 1, state: "completed" }], keys, now), true);
  assert.equal(mustHoldMiniSeriesForRetainedSlots([{ key: "series-a-part-1", expiresAt: now + 1, state: "pending" }], keys, now), true);
  assert.equal(mustHoldMiniSeriesForRetainedSlots([{ key: "series-a-part-1", expiresAt: now, state: "pending" }], keys, now), false);
  assert.equal(mustHoldMiniSeriesForRetainedSlots([{ key: "series-b-part-1", expiresAt: now + 1, state: "completed" }], keys, now), false);
  assert.equal(mustHoldMiniSeriesForRetainedSlots([], keys, now), false);
});

test("approved checkpoint rejects credentials, unknown fields, signed media and oversized copy", () => {
  const digest = approvedSchedulePayloadHash(payload);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(approvedSchedulePayloadHash(structuredClone(payload)), digest);
  assert.notEqual(approvedSchedulePayloadHash({ ...payload, content: payload.content + "!" }), digest);
  assert.match(approvedSchedulePayloadHash({ ...payload, mediaItems: [] }), /^[a-f0-9]{64}$/);
  for (const patch of [
    { authorization: "Bearer fixture" }, { headers: { Authorization: "Bearer fixture" } }, { content: "x".repeat(4001) },
    { mediaItems: [{ type: "image", url: "https://images.example.org/approved.png?token=fixture" }] },
    { mediaItems: [{ type: "image", url: "https://images.example.org/approved.png?access_token=fixture" }] },
    { mediaItems: [{ type: "image", url: "https://images.example.org/approved.png?api_key=fixture" }] },
    { mediaItems: [{ type: "image", url: "https://images.example.org/approved.png?client_secret=fixture" }] },
    { mediaItems: undefined },
    { mediaItems: [{ type: "image", url: "https://fixture:fixture@images.example.org/approved.png" }] },
    { platforms: [{ ...payload.platforms[0], apiKey: "fixture" }] },
  ]) assert.throws(() => approvedSchedulePayloadHash({ ...payload, ...patch }), /submission contract/);
});
