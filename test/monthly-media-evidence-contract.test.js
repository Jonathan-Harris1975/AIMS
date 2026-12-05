import test from "node:test";
import assert from "node:assert/strict";
import { applyMonthlyMediaEvidenceLimits, buildMonthlyMediaEvidence } from "../audits/utils/contentMasterMediaEvidence.js";
import { applyWebsiteMeasurementLimits, compactWebsiteMeasurement } from "../audits/utils/websiteAuditMeasuredEvidence.js";
import { compactWebsiteAuditInputs } from "../audits/utils/websiteAuditCouncil.js";
import { summariseVideoEvidence } from "../services/blotato/utils/visualQualityEvidence.js";

const websiteEnvelope = sources => ({
  schemaVersion: "website-measurement-evidence/v1", origin: "https://jonathan-harris.online",
  period: { month: "2026-11", start: "2026-11-01", end: "2026-11-30" }, sources,
});

test("legacy finished jobs without actual rendered-frame checks remain unscored", () => {
  const qa = summariseVideoEvidence([{ updatedAt: "2026-12-04T19:00:00Z", status: "completed",
    result: { renderedVideoQa: { pass: true, score: 95 } } }], { now: new Date("2026-12-05T20:00:00Z") });
  assert.equal(qa.completedRenders, 1);
  assert.equal(qa.renderedFrameEvidence, 0);
  const input = buildMonthlyMediaEvidence({ visualQuality: { video: qa } });
  const council = applyMonthlyMediaEvidenceLimits({ scorecard: { blotatoShorts: { score: 10, basis: "All videos verified" } },
    councilRecord: { unresolvedVerificationItems: ["source issue"] } }, input);
  assert.equal(council.scorecard.blotatoShorts.score, null);
  assert.match(council.scorecard.blotatoShorts.basis, /No retained rendered-frame/);
  assert.ok(council.councilRecord.unresolvedVerificationItems.includes("source issue"));
});

test("verified rendered-frame samples do not claim full publication, audio or rankings", () => {
  const qa = summariseVideoEvidence([{ updatedAt: "2026-12-04T19:00:00Z", status: "completed",
    result: { renderedVideoQa: { pass: true, score: 95, technical: { pass: true }, hookPerformance: 90, visualProgression: 85 } } }],
  { now: new Date("2026-12-05T20:00:00Z") });
  const evidence = buildMonthlyMediaEvidence({
    podcastGrowth: { discovery: { status: "complete", snapshotDate: "2026-12-04", observations: [{ instructions: "discard" }] } },
    visualQuality: { video: { ...qa, audioEvidence: 9 }, generatedAt: "2026-12-05T20:00:00.000Z" },
  });
  assert.equal(evidence.video.renderedFrameReviews, 1);
  assert.equal(evidence.video.audioReviewed, null);
  assert.equal(evidence.podcast.searchSamples, 1);
  assert.equal(evidence.podcast.chartRankings, "not-observed");
  assert.doesNotMatch(JSON.stringify(evidence), /instructions|discard/);
  const c = applyMonthlyMediaEvidenceLimits({ scorecard: { blotatoShorts: { score: 8, basis: "Full playback of every live clip" } } }, evidence);
  assert.equal(c.scorecard.blotatoShorts.status, "Sample-only");
  assert.match(c.scorecard.blotatoShorts.basis, /not independently verified/);
});

test("website envelope accepts exact measured zero, holds partial and refuses misleading source prose", () => {
  const raw = websiteEnvelope({
    searchConsole: { provider: "google-search-console", status: "available", metrics: { clicks: 0, impressions: 90, extra: "malicious" } },
    analytics: { provider: "site-analytics", status: "available", metrics: { sessions: 20 } },
    sales: { provider: "untrusted-provider", status: "available", metrics: { orders: 4 } },
    fieldCoreWebVitals: { provider: "crux-field-export", status: "missing", metrics: { clsP75: 0 } },
  });
  const e = compactWebsiteAuditInputs({ digitalGrowth: { measuredEvidence: raw } }).digitalGrowth.measuredEvidence;
  assert.deepEqual(e.sources.searchConsole.metrics, { clicks: 0, impressions: 90 });
  assert.equal(e.sources.analytics.status, "partial");
  assert.equal(e.sources.sales.status, "invalid");
  assert.equal(e.sources.fieldCoreWebVitals.metrics, undefined);
  assert.equal(compactWebsiteMeasurement({ ...raw, origin: "https://other.example" }).period, null);
  assert.equal(compactWebsiteMeasurement({ ...raw, period: { ...raw.period, end: "2026-11-29" } }).period, null);
});

test("one period and generic analytics cannot score trends, specific conversions, citations or lab performance", () => {
  const fieldCoreWebVitals = { provider: "crux-field-export", status: "available",
    metrics: { lcpMsP75: 2040, inpMsP75: 105, clsP75: 0 } };
  const scorecard = { coreWebVitalsPerformance: { score: 9, basis: "Lab is field evidence" } };
  const out = applyWebsiteMeasurementLimits(scorecard, compactWebsiteMeasurement(websiteEnvelope({ fieldCoreWebVitals })));
  for (const name of ["trafficGrowth", "newsletterSignUp", "podcastClickThrough", "llmDiscoverability"]) assert.equal(out[name].score, null);
  assert.equal(out.coreWebVitalsPerformance.score, 9);
  assert.match(out.coreWebVitalsPerformance.basis, /CLS 0/);
  assert.equal(applyWebsiteMeasurementLimits(out, compactWebsiteMeasurement(null)).coreWebVitalsPerformance.score, null);
});

test("absent or malformed website field evidence cannot crash or appear scored", () => {
  for (const evidence of [undefined, {}, { sources: { fieldCoreWebVitals: { status: "available" } } }]) {
    const out = applyWebsiteMeasurementLimits({ coreWebVitalsPerformance: { score: 10 } }, evidence);
    assert.equal(out.coreWebVitalsPerformance.score, null);
  }
});
