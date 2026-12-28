import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { approvedSchedulePayloadHash } from "../services/zernio/utils/state.js";
import { assessApprovedZernioPayload } from "../services/zernio/utils/socialScheduler.js";

const payload = {
  content: "Exact approved original copy", scheduledFor: "2027-01-01T12:00:00Z", timezone: "Europe/London",
  mediaItems: [{ type: "image", url: "https://images.example.org/approved.png" }],
  platforms: [{ platform: "facebook", accountId: "fb-1" }, { platform: "instagram", accountId: "ig-1", customContent: "Approved platform variant" }],
};
const record = () => ({
  id: "approved-id", status: "scheduled", scheduledFor: payload.scheduledFor,
  content: payload.content, mediaItems: payload.mediaItems,
  platforms: payload.platforms.map((part) => ({ ...part, status: "pending" })),
});
const verify = (post) => assessApprovedZernioPayload({ existingPost: post }, payload, payload.scheduledFor);

test("idempotent replay requires exact approved copy, media, target variant, accounts and slot", () => {
  assert.equal(verify(record()).accepted, true);
  assert.equal(verify({ ...record(), mediaUrls: [payload.mediaItems[0].url] }).accepted, true);
  for (const patch of [
    { content: "New copy after retry" },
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
test("a partial previous series prevents regenerating a new plan, and retained mismatches stop subsequent scheduling", () => {
  const source = readFileSync(new URL("../services/zernio/utils/socialScheduler.js", import.meta.url), "utf8");
  assert.ok(source.indexOf("mini-series-existing-part-reconciliation-required") <
    source.indexOf('routeName: "zernioMiniSeriesResearch"'));
  assert.match(source, /if \(retainedPartMismatch\) break/);
  assert.match(source, /!retainedPartMismatch && pending.length/);
  assert.match(source, /if \(!dryRun && initiallyIncomplete\)/);
});

test("approved checkpoint rejects credentials, unknown fields, signed media and oversized copy", () => {
  const digest = approvedSchedulePayloadHash(payload);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(approvedSchedulePayloadHash(structuredClone(payload)), digest);
  assert.notEqual(approvedSchedulePayloadHash({ ...payload, content: payload.content + "!" }), digest);
  for (const patch of [
    { authorization: "Bearer fixture" }, { headers: { Authorization: "Bearer fixture" } }, { content: "x".repeat(4001) },
    { mediaItems: [{ type: "image", url: "https://images.example.org/approved.png?token=fixture" }] },
    { mediaItems: [{ type: "image", url: "https://images.example.org/approved.png?access_token=fixture" }] },
    { mediaItems: [{ type: "image", url: "https://images.example.org/approved.png?api_key=fixture" }] },
    { mediaItems: [{ type: "image", url: "https://images.example.org/approved.png?client_secret=fixture" }] },
    { mediaItems: [] },
    { mediaItems: [{ type: "image", url: "https://fixture:fixture@images.example.org/approved.png" }] },
    { platforms: [{ ...payload.platforms[0], apiKey: "fixture" }] },
  ]) assert.throws(() => approvedSchedulePayloadHash({ ...payload, ...patch }), /submission contract/);
});
