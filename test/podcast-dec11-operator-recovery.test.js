import test from "node:test";
import assert from "node:assert/strict";
import { recoverDec11Podcast } from "../scripts/recoverDec11Podcast.js";

const now = new Date("2026-12-11T17:00:00Z");
const id = "2026-12-11:friday-pm";
const revision = "podcast-section-duplicate-repair-2026-12-11-v1";
const original = { id, attempt: 1, status: "completed-with-failures", recoveryAvailable: true, availableRecoveryRevision: revision,
  executionId: "e0fd583b-2739-47b2-a72e-04edf272b2bd", results: [{ ok: false, name: "podcast", reason: "PODCAST_SECTION_EXHAUSTED" }] };
const rss = (item = "") => `<rss><channel><item>${item}</item></channel></rss>`;
function fake(job = original, xml = rss()) {
  const calls = [];
  return { calls, request: async (url, options) => {
    calls.push([url, options]);
    if (calls.length === 1) return new Response(xml);
    if (calls.length === 2) return Response.json({ job });
    return Response.json({ accepted: true, job: { id, executionId: "new-execution", revisionRecovery: true } }, { status: 202 });
  } };
}

test("one-off podcast recovery admits only the exact failed occurrence, with no force and no secret in the feed call", async () => {
  const { calls, request } = fake();
  const result = await recoverDec11Podcast({ now, apiKey: "fixture-only", request });
  assert.equal(result.status, "accepted-not-yet-published");
  assert.equal(calls.length, 3);
  assert.equal(calls[0][1].headers, undefined);
  assert.equal(calls[2][0], "http://127.0.0.1:3000/ops/run/friday-pm");
  assert.equal(calls[2][1].body, "{}");
  assert.equal(calls[2][1].method, "POST");
});

test("one-off podcast recovery sends nothing if the feed already has the episode, the run was replaced, or the day changed", async () => {
  const published = fake(original, rss("<guid>TT-2026-12-11</guid>"));
  assert.equal((await recoverDec11Podcast({ now, apiKey: "fixture-only", request: published.request })).status, "already-in-feed");
  assert.equal(published.calls.length, 1);
  const replacement = fake({ ...original, attempt: 2 });
  await recoverDec11Podcast({ now, apiKey: "fixture-only", request: replacement.request });
  assert.equal(replacement.calls.length, 2);
  assert.equal((await recoverDec11Podcast({ now: new Date("2026-12-12"), request: assert.fail })).status, "outside-original-london-date");
});

test("one-off podcast recovery rejects unavailable revision recovery without posting", async () => {
  const { calls, request } = fake({ ...original, recoveryAvailable: false });
  await assert.rejects(recoverDec11Podcast({ now, apiKey: "fixture-only", request }), /did not confirm/);
  assert.equal(calls.length, 2);
});
