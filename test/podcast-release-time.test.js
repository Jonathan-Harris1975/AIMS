import test from "node:test";
import assert from "node:assert/strict";
import { podcastReleaseAt } from "../services/rss-feed-podcast/generateFeed.js";

test("Friday release is 14:00 London in winter and summer", () => {
  assert.equal(podcastReleaseAt("TT-2026-12-04").toISOString(), "2026-12-04T14:00:00.000Z");
  assert.equal(podcastReleaseAt("TT-2026-07-03").toISOString(), "2026-07-03T13:00:00.000Z");
  assert.equal(podcastReleaseAt("TT-2026-12-03"), null);
  assert.equal(podcastReleaseAt("manual"), null);
  assert.equal(podcastReleaseAt("TT-2026-02-30"), null);
});
