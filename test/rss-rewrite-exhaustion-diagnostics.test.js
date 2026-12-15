import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRssRewriteExhaustionError,
  rssArticleFingerprint,
  selectUnattemptedRssArticles,
} from "../services/rss-feed-creator/utils/exhaustion-diagnostics.js";

test("RSS rewrite exhaustion preserves bounded batch evidence without candidate content", () => {
  const failure = buildRssRewriteExhaustionError({
    minPublishableItems: 2,
    attemptSummaries: [
      { attempt: 1, totalItems: 5, rewrittenItems: 0, droppedItems: 5, phase3Status: "HAS_QUARANTINED_ITEMS", dropReasons: { "phase3-gate": 4, "rewrite-error": 1 } },
      { attempt: 2, totalItems: 3, rewrittenItems: 1, droppedItems: 2, phase3Status: "HAS_QUARANTINED_ITEMS", dropReasons: { "phase3-gate": 2 } },
    ],
  });

  assert.equal(failure.code, "RSS_REWRITE_NO_SAFE_ITEMS");
  assert.equal(failure.minPublishableItems, 2);
  assert.equal(failure.attemptSummaries.length, 2);
  assert.match(failure.message, /#1 sources=5 safe=0 rejected=5/);
  assert.match(failure.message, /phase3-gate:4,rewrite-error:1/);
  assert.match(failure.message, /#2 sources=3 safe=1 rejected=2/);
  assert.doesNotMatch(failure.message, /candidate text|article title/i);
});

test("RSS rewrite exhaustion handles absent attempt evidence explicitly", () => {
  const failure = buildRssRewriteExhaustionError({ attemptSummaries: [] });
  assert.match(failure.message, /Required 1 safe item\(s\); observed 0 batch\(es\):\s+no batch results/);
});

test("RSS fallback selects a different article and skips a tracked duplicate", () => {
  const attempted = new Set();
  const firstBatch = selectUnattemptedRssArticles([
    { title: "Rejected story", link: "https://news.example/story/?utm_source=feed&utm_medium=email" },
  ], attempted);

  assert.equal(firstBatch.items.length, 1);
  assert.equal(firstBatch.fingerprints.length, 1);
  assert.match(firstBatch.fingerprints[0], /^[a-f0-9]{16}$/);
  assert.notEqual(firstBatch.fingerprints[0], "Rejected story");

  const recoveryBatch = selectUnattemptedRssArticles([
    { title: "Syndicated copy", link: "https://news.example/story#latest" },
    { title: "Alternative story", link: "https://news.example/alternative" },
  ], attempted);

  assert.equal(recoveryBatch.repeated, 1);
  assert.deepEqual(recoveryBatch.items.map(({ title }) => title), ["Alternative story"]);
  assert.equal(recoveryBatch.fingerprints.length, 1);
});

test("RSS article identity falls back to title and publication time", () => {
  const attempted = new Set();
  const first = selectUnattemptedRssArticles([
    { title: "  Same   story ", pubDate: "2026-12-14T09:00:00Z" },
  ], attempted);
  const second = selectUnattemptedRssArticles([
    { title: "same story", pubDate: "2026-12-14T09:00:00Z" },
    { title: "Same story", pubDate: "2026-12-14T10:00:00Z" },
  ], attempted);

  assert.equal(first.items.length, 1);
  assert.equal(second.repeated, 1);
  assert.equal(second.items.length, 1);
  assert.ok(rssArticleFingerprint(second.items[0]));
});

test("RSS fallback dedupes anonymous rows and malformed links without exposing their content", () => {
  const attempted = new Set();
  const anonymous = { summary: "Private source passage" };
  const first = selectUnattemptedRssArticles([anonymous, {}], attempted);
  const second = selectUnattemptedRssArticles([
    { summary: "Private source passage" },
    { title: "A named story", link: "https://[malformed", pubDate: "2026-12-14" },
  ], attempted);

  assert.equal(first.items.length, 1);
  assert.equal(first.unidentified, 1);
  assert.ok([...attempted].every((identity) => !identity.includes("Private source passage")));
  assert.equal(second.repeated, 1);
  assert.equal(second.items.length, 1);
  const failure = buildRssRewriteExhaustionError({ attemptSummaries: [
    { attempt: 1, sourceFingerprints: first.fingerprints, unidentifiedSourcesSkipped: first.unidentified },
  ] });
  assert.doesNotMatch(failure.message, /Private source passage/);
  assert.match(failure.message, /unidentifiedSkipped=1/);
});
