export function buildRssRewriteExhaustionError({ attemptSummaries = [], minPublishableItems = 1 } = {}) {
  const attempts = Array.isArray(attemptSummaries) ? attemptSummaries : [];
  const details = attempts.map((attempt) => {
    const safe = Number(attempt?.rewrittenItems) || 0;
    const rejected = Number(attempt?.droppedItems) || 0;
    const sources = Number(attempt?.totalItems) || 0;
    const reasons = Object.entries(attempt?.dropReasons || {})
      .filter(([, count]) => Number(count) > 0)
      .map(([reason, count]) => `${reason}:${Number(count)}`)
      .join(",") || "none";
    return `#${Number(attempt?.attempt) || "?"} sources=${sources} safe=${safe} rejected=${rejected} phase3=${String(attempt?.phase3Status || "unknown")} reasons=${reasons}`;
  });
  const error = new Error(
    `Phase 3 blocked all RSS rewrite fallback batches; nothing safe to publish. ` +
    `Required ${Math.max(1, Number(minPublishableItems) || 1)} safe item(s); observed ${attempts.length} batch(es): ${details.join("; ") || "no batch results"}`
  );
  error.code = "RSS_REWRITE_NO_SAFE_ITEMS";
  error.attemptSummaries = attempts;
  error.minPublishableItems = Math.max(1, Number(minPublishableItems) || 1);
  return error;
}
