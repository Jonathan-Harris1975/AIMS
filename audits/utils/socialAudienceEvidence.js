// Read-only observations from the existing Zernio monthly post-analytics collection.
// Counters are lifetime-at-observation values, not impressions attributable to a hashtag.
import { createHash } from "node:crypto";

const DAY = 86_400_000;
const MIN = 6;
const MAX_ROWS = 5000;
const PLATFORMS = new Set(["facebook", "instagram", "youtube", "tiktok"]);
const SAFE_DIMENSION = /^[a-z0-9_-]{1,48}$/u;
const COUNTERS = ["likes", "comments", "shares"];

export function observedNumber(value) {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value.trim()))) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 && numeric <= Number.MAX_SAFE_INTEGER ? numeric : null;
}

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/u.test(value) || !/(?:Z|[+-]\d{2}:?\d{2})$/u.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
const round = n => Number(n.toFixed(2));
const fraction = value => Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const mean = values => values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null;
const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return round((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2);
};

export function captionHashtags(text) {
  if (typeof text !== "string" || !text.trim() || text.length > 12000) return null;
  const tags = [...text.replace(/(?:https?:\/\/|www\.|[a-z0-9-]+\.[a-z]{2,})\S*/giu, " ")
    .matchAll(/(?:^|[^\p{L}\p{N}_#])#([\p{L}\p{N}_]+)(?![\p{L}\p{N}_])/gu)]
    .map(match => match[1].normalize("NFKC").toLowerCase()).filter(tag => tag.length <= 64 && /^[\p{L}\p{N}_]+$/u.test(tag));
  const distinct = [...new Set(tags)].sort();
  // Unusual/unbounded captions are not evidence of no hashtags.
  return distinct.length > 30 ? null : distinct;
}

function nativeSample(row, period, now) {
  if (!PLATFORMS.has(row.platform) || String(row.status || "").toLowerCase() !== "published" || row.errorMessage ||
      !row.platformPostId) return null;
  const published = timestamp(row.observedPublishedAt);
  if (published === null || published > now) return null;
  const day = new Date(published).toISOString().slice(0, 10);
  if (day < period.fromDate || day > period.toDate) return null;
  const updated = timestamp(row.analyticsUpdatedAt);
  const m = row.observedMetrics || {};
  const ageDays = updated === null ? null : (updated - published) / DAY;
  // Do not silently substitute report date for a missing or stale provider observation.
  const timely = updated !== null && updated <= now && now - updated <= 3 * DAY && ageDays >= 2;
  const account = typeof row.accountId === "string" && row.accountId ? createHash("sha256").update(row.accountId).digest("hex").slice(0, 16) : null;
  const lane = String(row.contentLane || "").toLowerCase();
  const format = String(row.mediaType || "").toLowerCase();
  const laneKnown = SAFE_DIMENSION.test(lane) && !lane.includes("unclassified");
  const formatKnown = SAFE_DIMENSION.test(format) && format !== "unknown";
  const denominator = row.platform === "tiktok" || row.platform === "youtube"
    ? "views" : ["reach", "impressions", "views"].find(key => m[key] > 0);
  const counters = COUNTERS.filter(key => Number.isSafeInteger(m[key]) && m[key] >= 0);
  // TikTok's documented post counters use exact likes, comments, shares and views.
  const basis = denominator && Number.isSafeInteger(m[denominator]) && m[denominator] > 0 &&
    counters.length >= (row.platform === "tiktok" ? 3 : 2)
    ? counters.join("+") + " / " + denominator : null;
  const tags = captionHashtags(row.analyticsContent);
  let group = null;
  if (timely && account && laneKnown && formatKnown && basis) {
    const startAge = Math.floor((ageDays - 2) / 7) * 7 + 2;
    group = { platform: row.platform, account, lane, format, ageDays: startAge + "–" + (startAge + 6), basis };
  }
  const values = basis ? counters.reduce((sum, key) => sum + m[key], 0) : null;
  // Business-only fields can be emitted as zero/empty for unsupported accounts.
  // Treat zero as an observation only when another native business signal exists.
  const businessWindow = row.platform === "tiktok" && timely && ageDays <= 7;
  const native = row.observedTikTok || {};
  const retention3s = businessWindow ? fraction(native.retention3s) : null;
  const forYou = businessWindow ? fraction(native.forYou) : null;
  const search = businessWindow ? fraction(native.search) : null;
  const watchTimeMs = businessWindow ? positiveInteger(m.igReelsAvgWatchTime) : null;
  const businessEvidence = businessWindow && (retention3s !== null || forYou !== null || search !== null ||
    watchTimeMs !== null || fraction(m.completionRate) > 0 || positiveInteger(m.profileViews) !== null);
  return {
    group, tags, timely, published, updated,
    analyticsContentMissing: !row.analyticsContent || typeof row.analyticsContent !== "string" || !String(row.analyticsContent).trim(),
    platform: row.platform, account, lane, format, denominatorPositive: Boolean(denominator && Number.isSafeInteger(m[denominator]) && m[denominator] > 0),
    views: Number.isSafeInteger(m.views) && m.views >= 0 ? m.views : null,
    likes: Number.isSafeInteger(m.likes) && m.likes >= 0 ? m.likes : null,
    comments: Number.isSafeInteger(m.comments) && m.comments >= 0 ? m.comments : null,
    shares: Number.isSafeInteger(m.shares) && m.shares >= 0 ? m.shares : null,
    completionRate: businessEvidence ? fraction(m.completionRate) : null,
    profileViews: businessEvidence && Number.isSafeInteger(m.profileViews) && m.profileViews >= 0 ? m.profileViews : null,
    retention3s, forYou, search, watchTimeMs,
    rate: basis && Number.isSafeInteger(values) ? values / m[denominator] * 100 : null,
  };
}

function sampleStats(rows) {
  return {
    posts: rows.length,
    meanEngagementPercent: mean(rows.map(row => row.rate)),
    medianEngagementPercent: median(rows.map(row => row.rate)),
    medianViews: median(rows.map(row => row.views).filter(value => value !== null)),
  };
}

function tiktokDiagnostics(groups, sourceComplete) {
  const cohorts = [];
  for (const { group, rows } of groups.values()) {
    if (group.platform !== "tiktok" || !/video|short|reel/u.test(group.format)) continue;
    const completion = rows.filter(row => row.completionRate !== null);
    const profiles = rows.filter(row => row.profileViews !== null);
    const diagnostics = [];
    const zeroComments = rows.filter(row => row.comments === 0).length;
    const zeroShares = rows.filter(row => row.shares === 0).length;
    if (sourceComplete && rows.length >= MIN && zeroComments >= Math.ceil(rows.length / 2)) {
      diagnostics.push({ code: "comments_sparse", samples: rows.length, zero: zeroComments,
        advice: "Test a genuine topic-specific question after delivering the useful takeaway." });
    }
    if (sourceComplete && rows.length >= MIN && zeroShares >= Math.ceil(rows.length / 2)) {
      diagnostics.push({ code: "shares_sparse", samples: rows.length, zero: zeroShares,
        advice: "Test a more useful, specific and memorable takeaway viewers could share with a colleague." });
    }
    const completionMeanPercent = completion.length ? mean(completion.map(row => row.completionRate * 100)) : null;
    if (sourceComplete && completion.length >= MIN && completionMeanPercent < 50) {
      diagnostics.push({ code: "completion_below_half", samples: completion.length, meanPercent: completionMeanPercent,
        advice: "Test a quicker factual opening and earlier payoff; this observation does not prove why viewers leave." });
    }
    cohorts.push({ ...group, ...sampleStats(rows), zeroComments, zeroShares,
      completion: { posts: completion.length, meanPercent: completionMeanPercent },
      profileViews: { posts: profiles.length, median: median(profiles.map(row => row.profileViews)) },
      recommendationEligibility: !sourceComplete ? "partial_source" : rows.length < MIN ? "insufficient_samples" : "bounded_advisory", diagnostics });
  }
  return cohorts;
}

function recentBusinessStats(rows) {
  return Object.fromEntries(["completionRate", "retention3s", "forYou", "search", "watchTimeMs"].map(key => {
    const values = rows.map(row => row[key]).filter(value => value !== null);
    return [key, { knownPosts: values.length, mean: mean(values.map(value => key === "watchTimeMs" ? value : value * 100)) }];
  }));
}

function platformDescriptives(samples) {
  return [...PLATFORMS].map(platform => {
    const rows = samples.filter(row => row.platform === platform);
    const captions = rows.filter(row => row.tags !== null);
    const fresh = rows.filter(row => row.timely);
    const frequencies = new Map();
    for (const row of captions) for (const tag of row.tags) frequencies.set(tag, (frequencies.get(tag) || 0) + 1);
    const tagUsage = [...frequencies].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const metrics = Object.fromEntries(["views", "likes", "comments", "shares"].map(key => {
      const values = fresh.map(row => row[key]).filter(value => value !== null);
      const total = values.reduce((sum, value) => sum + value, 0);
      return [key, { knownPosts: values.length, total: values.length && Number.isSafeInteger(total) ? total : null, median: median(values) }];
    }));
    const rates = platform === "tiktok" ? fresh.filter(row => row.rate !== null) : [];
    return { platform, nativePublications: rows.length, knownCaptions: captions.length, postsWithHashtags: captions.filter(row => row.tags.length).length,
      tagUsage: tagUsage.slice(0, 20).map(([tag, posts]) => ({ tag: "#" + tag, posts })), tagUsageCapped: tagUsage.length > 20,
      freshAnalyticsPosts: fresh.length, positiveDenominatorPosts: fresh.filter(row => row.denominatorPositive).length,
      knownRatePosts: fresh.filter(row => row.rate !== null).length, metrics,
      ...(platform === "tiktok" ? { descriptiveEngagement: { posts: rates.length, meanPercent: mean(rates.map(row => row.rate)),
        basis: "likes+comments+shares / views", note: "Mixed post ages and lanes; descriptive only, not a performance comparison." },
        recentBusinessMetrics: recentBusinessStats(rows) } : {}) };
  });
}

export function buildSocialAudienceEvidence(rows, period, { now = Date.now(), sourceComplete = false } = {}) {
  const base = { version: "social-audience/v1", mode: "advisory", sourceComplete,
    minPostsPerComparisonArm: MIN, period, observedAt: new Date(now).toISOString(),
    note: "Same platform, account, inferred lane, format, counter basis and seven-day post-age bands; lifetime observations are not causal hashtag attribution. " +
      "Missing counters, native captions or analytics timestamps are not zero.",
    tiktokLimitations: {
      averageWatchTime: "conditional Business connection, milliseconds; only positive native observations in 7-day window",
      retentionCurve: "conditional Business connection; 3-second native point when present within 7 days",
      searchTraffic: "conditional Business connection, share of views when present within 7 days",
      hashtagTraffic: "unavailable", completionRate: "conditional Business connection; reported only when independently evidenced within 7 days",
      source: "https://github.com/zernio-dev/zernio-php/blob/main/docs/Model/PostAnalytics.md",
    },
  };
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) {
    return { ...base, status: "unavailable", reason: "row_limit",
      inputRows: Array.isArray(rows) ? rows.length : null,
      coverage: { nativePublications: 0, conflictingDuplicates: 0,
        missingFreshAnalytics: 0, missingCaption: 0, missingLane: 0,
        comparablePosts: 0, tiktokNativePublications: 0,
        tiktokKnownViews: 0, tiktokCompletionSamples: 0 },
      platforms: [], comparisons: [], tiktok: [] };
  }
  const native = new Map();
  let conflicts = 0;
  for (const row of rows) {
    const sample = nativeSample(row, period, now);
    if (!sample) continue;
    const id = JSON.stringify([row.platform, row.platformPostId]);
    if (!native.has(id)) native.set(id, sample);
    else if (JSON.stringify(native.get(id)) !== JSON.stringify(sample)) {
      native.set(id, null);
      conflicts++;
    }
  }
  const samples = [...native.values()].filter(Boolean);
  const groups = new Map();
  for (const row of samples) {
    if (!row.group || row.rate === null) continue;
    const key = JSON.stringify(row.group);
    if (!groups.has(key)) groups.set(key, { group: row.group, rows: [] });
    groups.get(key).rows.push(row);
  }
  const comparisons = [];
  // Require known native caption in both arms. Each candidate is observational, not a suggested tag.
  for (const { group, rows: comparables } of groups.values()) {
    const tagged = comparables.filter(row => row.tags !== null);
    if (tagged.length < MIN * 2) continue;
    const frequency = new Map();
    for (const row of tagged) for (const tag of row.tags) frequency.set(tag, (frequency.get(tag) || 0) + 1);
    for (const [tag, count] of [...frequency].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      if (count < MIN || tagged.length - count < MIN) continue;
      const present = sampleStats(tagged.filter(row => row.tags.includes(tag)));
      const absent = sampleStats(tagged.filter(row => !row.tags.includes(tag)));
      comparisons.push({ ...group, tag: "#" + tag, present, absent,
        differenceMeanPercentagePoints: round(present.meanEngagementPercent - absent.meanEngagementPercent) });
      if (comparisons.length >= 30) break;
    }
    if (comparisons.length >= 30) break;
  }
  const tiktok = tiktokDiagnostics(groups, sourceComplete);
  const coveredTikTok = samples.filter(row => row.platform === "tiktok");
  return { ...base, status: !samples.length ? "unavailable" : sourceComplete && (comparisons.length || tiktok.some(row => row.posts >= MIN)) ? "measured" : "partial",
    coverage: { nativePublications: samples.length, conflictingDuplicates: conflicts,
      missingFreshAnalytics: samples.filter(row => !row.timely).length,
      missingCaption: samples.filter(row => row.analyticsContentMissing).length,
      missingLane: samples.filter(row => !SAFE_DIMENSION.test(row.lane) || row.lane.includes("unclassified")).length,
      comparablePosts: [...groups.values()].reduce((sum, group) => sum + group.rows.length, 0),
      tiktokNativePublications: coveredTikTok.length, tiktokKnownViews: coveredTikTok.filter(row => row.views !== null).length,
      tiktokCompletionSamples: coveredTikTok.filter(row => row.completionRate !== null).length },
    platforms: platformDescriptives(samples), comparisons, comparisonsCapped: comparisons.length >= 30, tiktok: tiktok.slice(0, 15), tiktokCohortsCapped: tiktok.length > 15 };
}

const esc = value => String(value ?? "unavailable").replace(/[&<>"']/gu, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export function renderSocialAudienceEvidence(report) {
  if (!report) return "";
  const scope = x => [x.platform, "account " + x.account, x.lane, x.format, x.ageDays + " days", x.basis].map(esc).join(" / ");
  const comparisons = (report.comparisons || []).map(x => "<p>" + scope(x) + ": " + esc(x.tag) + "; with tag " + esc(x.present.posts)
    + " posts, " + esc(x.present.meanEngagementPercent) + "% mean; without tag " + esc(x.absent.posts) + " posts, "
    + esc(x.absent.meanEngagementPercent) + "% mean (percentage point difference " + esc(x.differenceMeanPercentagePoints) + ").</p>").join("");
  const tiktok = (report.tiktok || []).map(x => "<p>" + scope(x) + ": " + esc(x.posts) + " posts; median views " + esc(x.medianViews)
    + "; mean engagement " + esc(x.meanEngagementPercent) + "%; zero comments " + esc(x.zeroComments) + "; zero shares " + esc(x.zeroShares)
    + "; completion mean % " + esc(x.completion.meanPercent) + " (n=" + esc(x.completion.posts) + "); profile views median " + esc(x.profileViews.median)
    + " (n=" + esc(x.profileViews.posts) + "); recommendation eligibility " + esc(x.recommendationEligibility) + ".</p>" + x.diagnostics.map(d => "<p>" + esc(d.advice) + "</p>").join("")).join("");
  const platforms = (report.platforms || []).map(x => "<h3>" + esc(x.platform) + " observed usage</h3><p>" + esc(x.nativePublications)
    + " native publications; " + esc(x.knownCaptions) + " known captions; " + esc(x.postsWithHashtags) + " used hashtags; "
    + esc(x.freshAnalyticsPosts) + " fresh analytics; " + esc(x.positiveDenominatorPosts) + " positive denominators; "
    + esc(x.knownRatePosts) + " known engagement-rate samples. Usage counts are not an effect estimate.</p>"
    + "<p>" + (x.tagUsage.map(tag => esc(tag.tag) + ": " + esc(tag.posts)).join(", ") || "Tag usage unavailable") + ".</p>"
    + (x.tagUsageCapped ? "<p>Showing up to 20 most frequently observed tags.</p>" : "")
    + (x.descriptiveEngagement ? "<p>TikTok mixed-age/lane descriptive engagement: " + esc(x.descriptiveEngagement.meanPercent)
      + "% mean (n=" + esc(x.descriptiveEngagement.posts) + "); median views " + esc(x.metrics.views.median)
      + " (known on " + esc(x.metrics.views.knownPosts) + " posts). " + ["likes","comments","shares"].map(key => esc(key) + " " + esc(x.metrics[key].total)
        + " total (n=" + esc(x.metrics[key].knownPosts) + ")").join("; ") + ". Not a like-for-like comparison.</p>"
      + (x.recentBusinessMetrics ? "<p>Recent native Business metrics (conditional; 2–7 day post age): "
        + Object.entries(x.recentBusinessMetrics).map(([key, value]) => esc(key) + " " + esc(value.mean)
          + (key === "watchTimeMs" ? " ms" : "%") + " (n=" + esc(value.knownPosts) + ")").join("; ") + ".</p>" : "") : "")).join("");
  return "<section><h2>Hashtag and TikTok audience evidence</h2><p>" + esc(report.status) + ". " + esc(report.note) + "</p>"
    + "<p>Unique native publications " + esc(report.coverage?.nativePublications) + "; comparable posts " + esc(report.coverage?.comparablePosts)
    + "; missing fresh analytics " + esc(report.coverage?.missingFreshAnalytics) + "; missing native caption " + esc(report.coverage?.missingCaption)
    + "; unknown lane " + esc(report.coverage?.missingLane) + "; conflicting duplicates " + esc(report.coverage?.conflictingDuplicates) + ".</p>"
    + platforms
    + (comparisons || "<p>Hashtag comparison unavailable: insufficient like-for-like observations.</p>")
    + (report.comparisonsCapped || report.tiktokCohortsCapped ? "<p>Display limited to bounded cohorts; additional comparisons may exist.</p>" : "")
    + (tiktok || "<p>TikTok engagement diagnosis unavailable: insufficient comparable video evidence.</p>")
    + "<p>TikTok Business-only watch time, three-second retention and traffic shares may be unavailable at monthly collection. Hashtag-attributed traffic is unavailable. "
    + "Completion rate and profile views are conditional, not estimated. No publishing or spend changes are inferred.</p></section>";
}
