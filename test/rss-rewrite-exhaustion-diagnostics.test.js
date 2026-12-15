import test from "node:test";
import assert from "node:assert/strict";
import { buildRssRewriteExhaustionError } from "../services/rss-feed-creator/utils/exhaustion-diagnostics.js";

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
  assert.match(failure.message, /Required 1 safe item\(s\); observed 0 batch\(es\): no batch results/);
});
