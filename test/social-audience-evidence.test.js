import test from "node:test";
import assert from "node:assert/strict";
import { buildSocialAudienceEvidence, captionHashtags, observedNumber, renderSocialAudienceEvidence } from "../audits/utils/socialAudienceEvidence.js";
import { buildSocialPerformanceSummary } from "../audits/utils/zernioSocialPerformance.js";
import { renderEditorialQuality } from "../audits/utils/editorialQuality.js";

const now = Date.parse("2027-01-04T12:00:00Z");
const period = { fromDate: "2026-12-01", toDate: "2026-12-31" };
const stamp = "2027-01-04T11:00:00Z";
const make = (i, changes = {}) => ({
  platform: "tiktok", accountId: "fixture-account", status: "published", platformPostId: "p" + i,
  observedPublishedAt: "2026-12-30T10:00:00Z", analyticsUpdatedAt: stamp, contentLane: "blotato_ai_playbook",
  mediaType: "video", analyticsContent: i < 6 ? "Learn a workflow #AIAgents #AI" : "Learn a workflow #PracticalAI",
  observedMetrics: { views: 100, likes: i < 6 ? 10 : 5, comments: 0, shares: 0, completionRate: 0.3, profileViews: 0 },
  ...changes,
});
const cohort = Array.from({ length: 12 }, (_, i) => make(i));
const build = (rows, complete = true) => buildSocialAudienceEvidence(rows, period, { now, sourceComplete: complete });

test("hashtags are case-insensitive, distinct and exclude URL fragments; missing caption is unknown", () => {
  assert.deepEqual(captionHashtags("#AIAgents #aiagents https://example.com/#fake #Testing"), ["aiagents", "testing"]);
  assert.equal(captionHashtags(null), null);
  assert.equal(captionHashtags(" "), null);
  assert.deepEqual(captionHashtags("A caption without a tag"), []);
  for (const input of [null, "", false, -1, Infinity, "NaN"]) assert.equal(observedNumber(input), null);
  assert.equal(observedNumber("0"), 0);
});

test("compare precisely matched native content, counter definitions and age; report association only", () => {
  const r = build(cohort);
  assert.equal(r.status, "measured");
  assert.equal(r.coverage.nativePublications, 12);
  assert.equal(r.coverage.comparablePosts, 12);
  const tag = r.comparisons.find(v => v.tag === "#aiagents");
  assert.equal(tag.present.posts, 6);
  assert.equal(tag.absent.posts, 6);
  assert.equal(tag.differenceMeanPercentagePoints, 5);
  assert.equal(tag.basis, "likes+comments+shares / views");
  assert.equal(r.tiktok[0].medianViews, 100);
  assert.equal(r.tiktok[0].completion.meanPercent, 30);
  assert.equal(r.tiktok[0].profileViews.median, 0);
  assert.deepEqual(r.tiktok[0].diagnostics.map(x => x.code), ["comments_sparse", "shares_sparse", "completion_below_half"]);
  assert.match(r.tiktokLimitations.averageWatchTime, /conditional Business connection/);
  assert.doesNotMatch(JSON.stringify(r), /fixture-account/);
  assert.match(renderSocialAudienceEvidence(r), /not causal hashtag attribution/);
});

test("same-ID duplicates deduplicated; conflict, scheduled-only, missing dates and stale data excluded", () => {
  const r = build([...cohort, cohort[0], { ...cohort[1], analyticsContent: "different" },
    make(20, { status: "scheduled" }), make(21, { observedPublishedAt: null }),
    make(22, { analyticsUpdatedAt: null }), make(23, { analyticsUpdatedAt: "2026-12-31T00:00:00Z" }),
    make(24, { observedPublishedAt: "2026-11-30T23:00:00Z" })]);
  assert.equal(r.coverage.nativePublications, 13);
  assert.equal(r.coverage.conflictingDuplicates, 1);
  assert.equal(r.coverage.missingFreshAnalytics, 2);
  assert.equal(r.comparisons.length, 0);
});

test("small/mixed cohorts cannot establish a hashtag association", () => {
  for (const changes of [{ platform: "youtube" }, { accountId: "other" }, { contentLane: "other_lane" },
    { mediaType: "image" }, { observedPublishedAt: "2026-12-20T10:00:00Z" }, { analyticsContent: null },
    { observedMetrics: { views: 100, likes: 10, comments: 0, shares: null } }, { observedMetrics: { views: 0, likes: 0, comments: 0, shares: 0 } }]) {
    const changed = cohort.map((row, index) => index === 0 ? { ...row, ...changes } : row);
    assert.equal(build(changed).comparisons.length, 0);
  }
});

test("partial collection never issues diagnostic advice; unknown rates are not zero", () => {
  const r = build(cohort, false);
  assert.equal(r.status, "partial");
  assert.deepEqual(r.tiktok[0].diagnostics, []);
  const unknown = build(cohort.map(row => ({ ...row, observedMetrics: { views: 100, likes: 0, comments: null, shares: 0 } })));
  assert.equal(unknown.coverage.comparablePosts, 0);
  assert.equal(unknown.tiktok.length, 0);
  assert.equal(unknown.comparisons.length, 0);
  assert.equal(build([]).status, "unavailable");
  assert.match(renderSocialAudienceEvidence(build([])), /insufficient comparable video evidence/);
});

test("existing summary path nests bounded advice in editorial report and rejects shared multi-platform parent observations", async () => {
  const publishedAt = new Date(Date.now() - 5 * 86400000).toISOString();
  const day = publishedAt.slice(0, 10);
  const records = cohort.map((row, i) => ({ platform: "tiktok", accountId: row.accountId, platformPostId: row.platformPostId,
    status: "published", mediaType: "video", publishedAt, content: row.analyticsContent,
    analytics: { ...row.observedMetrics, lastUpdated: new Date().toISOString(), retentionCurve: { "3": 0.7 },
      impressionSources: { search: 0.2, forYou: 0.8 }, igReelsAvgWatchTime: 6500 } }));
  records.push({ platform: "tiktok", content: "Use #Injected", publishedAt, status: "published",
    platformAnalytics: [{ platform: "tiktok", platformPostId: "shared", accountId: "fixture-account",
      status: "published", analytics: records[0].analytics },
    { platform: "youtube", platformPostId: "shared-youtube", accountId: "fixture-account", status: "published" }] });
  const result = await buildSocialPerformanceSummary({ collections: [{ platform: "tiktok", accountId: "video", records, errors: [] }],
    missingAccounts: [], dateRange: { fromDate: day, toDate: day }, config: { accounts: [], source: "all" } });
  const signals = result.editorialQuality.audienceSignals;
  assert.equal(signals.coverage.nativePublications, 12);
  assert.equal(signals.comparisons.length, 3);
  assert.deepEqual(signals.platforms.find(row => row.platform === "tiktok").recentBusinessMetrics.retention3s, { knownPosts: 12, mean: 70 });
  assert.match(renderEditorialQuality("Social", result.editorialQuality), /Hashtag and TikTok audience evidence/);
});

test("new measurements cannot increase existing model review payload or affect legacy editorial input", async () => {
  const { editorialModelSourceReport, editorialModelSourceLatest } = await import("../audits/utils/contentMasterCouncil.js");
  const baseline = { totals: { posts: 12 }, editorialQuality: { status: "measured", existing: true } };
  const detailed = { ...baseline, editorialQuality: { ...baseline.editorialQuality, audienceSignals: build(cohort) } };
  assert.deepEqual(editorialModelSourceLatest(detailed), baseline);
  assert.deepEqual(editorialModelSourceReport(detailed), editorialModelSourceReport(baseline));
  assert.ok(detailed.editorialQuality.audienceSignals.comparisons.length);
});

test("small cohorts retain descriptive usage and metrics but no diagnostic recommendation", () => {
  const r = build(cohort.slice(0, 2));
  const tiktok = r.platforms.find(row => row.platform === "tiktok");
  assert.equal(tiktok.nativePublications, 2);
  assert.equal(tiktok.knownCaptions, 2);
  assert.deepEqual(tiktok.tagUsage, [{ tag: "#ai", posts: 2 }, { tag: "#aiagents", posts: 2 }]);
  assert.equal(tiktok.positiveDenominatorPosts, 2);
  assert.equal(tiktok.metrics.views.median, 100);
  assert.equal(tiktok.metrics.comments.total, 0);
  assert.equal(tiktok.descriptiveEngagement.meanPercent, 10);
  assert.equal(r.tiktok[0].recommendationEligibility, "insufficient_samples");
  assert.equal(r.status, "partial");
  assert.deepEqual(r.tiktok[0].diagnostics, []);
  assert.equal(r.comparisons.length, 0);
  assert.match(renderSocialAudienceEvidence(r), /not an effect estimate/);
});

test("recent native Business metrics are conditional and missing/unsupported zero is not a measured retention result", () => {
  const known = make(0, { observedTikTok: { retention3s: 0.6, forYou: 0.7, search: 0.2 },
    observedMetrics: { views: 100, likes: 1, comments: 0, shares: 0, completionRate: 0, profileViews: 0, igReelsAvgWatchTime: 5600 } });
  const unknown = make(1, { observedMetrics: { views: 100, likes: 0, comments: 0, shares: 0, completionRate: 0, profileViews: 0, igReelsAvgWatchTime: 0 } });
  const report = build([known, unknown]);
  const metrics = report.platforms.find(row => row.platform === "tiktok").recentBusinessMetrics;
  assert.deepEqual(metrics.retention3s, { knownPosts: 1, mean: 60 });
  assert.deepEqual(metrics.completionRate, { knownPosts: 1, mean: 0 });
  assert.deepEqual(metrics.search, { knownPosts: 1, mean: 20 });
  assert.deepEqual(metrics.watchTimeMs, { knownPosts: 1, mean: 5600 });
  assert.match(renderSocialAudienceEvidence(report), /Recent native Business metrics/);
});

test("only explicit timezone dates form native evidence; repeated conflicting receipts count once", () => {
  const offset = make(1, { observedPublishedAt: "2026-12-30T11:00:00+01:00", analyticsUpdatedAt: "2027-01-04T12:00:00+01:00" });
  const ambiguous = make(2, { observedPublishedAt: "2026-12-30T10:00:00" });
  const distinct = make(3);
  const conflicting = { ...distinct, analyticsContent: "different" };
  const result = build([offset, ambiguous, distinct, conflicting, conflicting]);
  assert.equal(result.coverage.nativePublications, 1);
  assert.equal(result.coverage.conflictingDuplicates, 1);
  assert.equal(build(Array(5001).fill(offset)).coverage, undefined);
});
