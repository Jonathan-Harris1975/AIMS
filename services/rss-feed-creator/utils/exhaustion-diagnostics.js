import { createHash } from "node:crypto";

function normaliseSourceUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return "";
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
    }
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
    url.searchParams.sort();
    return url.href;
  } catch {
    return "";
  }
}

export function rssArticleIdentity(item = {}) {
  const url = normaliseSourceUrl(item?.shortUrl || item?.link || item?.guid || item?.shortGuid);
  if (url) return `url:${url}`;
  const title = String(item?.shortTitle || item?.title || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!title) {
    try {
      const serialised = JSON.stringify(item);
      if (!serialised || serialised === "{}") return "";
      return `item:${createHash("sha256").update(serialised).digest("hex")}`;
    } catch {
      return "";
    }
  }
  const published = String(item?.pubDate || item?.publishedAt || "").trim();
  return `title:${title}|published:${published}`;
}

export function rssArticleFingerprint(item = {}) {
  const identity = rssArticleIdentity(item);
  return identity ? createHash("sha256").update(identity).digest("hex").slice(0, 16) : null;
}

export function selectUnattemptedRssArticles(items = [], attempted = new Set()) {
  const fresh = [];
  const fingerprints = [];
  let repeated = 0;
  let unidentified = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const identity = rssArticleIdentity(item);
    if (!identity) {
      unidentified += 1;
      continue;
    }
    if (identity && attempted.has(identity)) {
      repeated += 1;
      continue;
    }
    attempted.add(identity);
    fingerprints.push(rssArticleFingerprint(item));
    fresh.push(item);
  }
  return { items: fresh, repeated, unidentified, fingerprints };
}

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
    const fingerprints = Array.isArray(attempt?.sourceFingerprints)
      ? attempt.sourceFingerprints.slice(0, 8).filter((value) => /^[a-f0-9]{16}$/.test(value)).join(",")
      : "";
    const sourceEvidence = fingerprints ? ` fingerprints=${fingerprints}` : "";
    const repeated = Number(attempt?.repeatSourcesSkipped) || 0;
    const unidentified = Number(attempt?.unidentifiedSourcesSkipped) || 0;
    return [
      `#${Number(attempt?.attempt) || "?"} sources=${sources} safe=${safe} rejected=${rejected}`,
      `repeatedSkipped=${repeated} unidentifiedSkipped=${unidentified}`,
      `phase3=${String(attempt?.phase3Status || "unknown")}`,
      `reasons=${reasons}${sourceEvidence}`,
    ].join(" ");
  });
  const error = new Error(
    `Phase 3 blocked all RSS rewrite fallback batches; nothing safe to publish. ` +
    `Required ${Math.max(1, Number(minPublishableItems) || 1)} safe item(s); observed ${attempts.length} batch(es):\n${details.join("\n") || "no batch results"}`
  );
  error.code = "RSS_REWRITE_NO_SAFE_ITEMS";
  error.attemptSummaries = attempts;
  error.minPublishableItems = Math.max(1, Number(minPublishableItems) || 1);
  return error;
}
