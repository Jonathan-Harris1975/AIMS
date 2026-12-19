import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import supertest from "supertest";
import { brandInputKey, brandMonthBounds, lastClosedBrandMonth, brandNativeKey, readBrandIntelligence, validateBrandLedger } from "../services/brand-intelligence/monthlyEvidence.js";
import { requireAimsBearerAuth } from "../services/shared/middleware/suiteAuth.js";
import { createBrandIntelligenceHandler } from "../audits/routes/brandSocialCouncil.js";
import { renderBrandSocialCouncilHtml } from "../audits/utils/brandSocialCouncil.js";

const clock = () => Date.parse("2027-02-06T12:00:00Z");
const month = "2027-01";
const accept = {
  id: "synthetic_opportunity_one", kind: "editorial", brand: "ai-edge", sourceEvidence: "synthetic_proof_one",
  corroboration: "synthetic_proof_two", eligibility: "eligible_for_review", status: "observed",
};
function fixture(inMonth = month, value = 0) {
  const { start, end } = brandMonthBounds(inMonth);
  return { schemaVersion: "aims-brand-intelligence-input/v1", month: inMonth,
    periodStart: new Date(start).toISOString(), periodEnd: new Date(end).toISOString(), collectedAt: new Date(end + 90000).toISOString(),
    authorization: { status: "approved", reference: "synthetic_only_approval" },
    measurements: [{ source: "seo", brand: "jonathan-harris", methodology: "owned_search_export", sourceRef: "synthetic_owned_export",
      comparisonKey: "synthetic_owned_search_uk", coverage: "complete", value }],
    opportunities: { evidenceRef: "synthetic_operator_review", coverage: "complete", rows: [accept] },
    facebookGroups: { evidenceRef: "synthetic_manual_summary", coverage: "complete", mode: "manual",
      posts: [{ id: "synthetic_manual_post", urlVerified: true, engagementActions: 7 }], moderation: [
        { id: "synthetic_manual_moderation", action: "approved" },
      ] },
  };
}
const getSeo = p => p.brands.find(x => x.id === "jonathan-harris").sources.find(x => x.id === "seo");

test("private monthly evidence joins only equal measurement definitions and preserves measured zero and manual Facebook totals", async () => {
  const calls = [];
  const read = async ({ key, signal, maxBytes }) => {
    assert.ok(signal);
    assert.equal(maxBytes, 96 * 1024);
    calls.push(key);
    if (key === brandInputKey(month)) return fixture(month, 0);
    if (key === brandInputKey("2026-12")) return fixture("2026-12", 12);
    throw new Error("provider or retained object unavailable");
  };
  const row = await readBrandIntelligence({ month, read, now: clock() });
  assert.deepEqual(calls.sort(), [brandInputKey(month), brandInputKey("2026-12"), "audits/podcast-growth/discovery/2027-01-31.json",
    "audits/podcast-growth/discovery/2026-12-31.json",
    brandNativeKey(month), brandNativeKey("2026-12"), "audits/brand-social-council/intelligence/outreach-review-queue-v1.json"].sort());
  assert.equal(row.status, "partial");
  assert.deepEqual([getSeo(row).value, getSeo(row).previousValue, getSeo(row).delta], [0, 12, -12]);
  assert.deepEqual(row.facebookGroups, { status: "available", mode: "manual", posted: 1, engaged: 7, moderationActions: 1 });
  assert.equal(row.opportunities.qualifiedForReview, 1);
  assert.equal(row.opportunities.dispatchEnabled, false);
  assert.equal(JSON.stringify(row).includes("synthetic_"), false);
  assert.equal(row.brands.find(b => b.id === "ebook-portfolio").sources.some(s => s.id === "newsletter"), false);
  const html = renderBrandSocialCouncilHtml({ executiveVerdict: {}, councilMembers: [], ramsPolicy: {}, brandIntelligence: row });
  assert.match(html, /Brand intelligence \(advisory\)/);
  assert.match(html, /No automatic outreach or group posting/);
  assert.equal(html.includes("synthetic_"), false);
});

test("missing, stale, invalid, approved-but-partial, or incompatible inputs do not invent comparability or zero", async () => {
  assert.equal(lastClosedBrandMonth(clock()), month);
  for (const bad of ["2027-1", "2027-13", "../2027-01", ["2027-01"], "2027-01/"]) assert.equal(brandInputKey(bad), null);
  const current = fixture(month, 2);
  current.measurements[0].coverage = "partial";
  const prior = fixture("2026-12", 12);
  prior.measurements[0].comparisonKey = "synthetic_different_basis";
  const read = async ({ key }) => key === brandInputKey(month) ? current : prior;
  const row = await readBrandIntelligence({ month, read, now: clock() });
  assert.deepEqual([getSeo(row).status, getSeo(row).value, getSeo(row).previousValue, getSeo(row).delta], ["partial", 2, null, null]);
  const broken = fixture(month, 1);
  broken.collectedAt = "2027-01-12T00:00:00Z";
  assert.equal(validateBrandLedger(broken, month, clock()), null);
  broken.collectedAt = "2027-02-12T00:00:00Z";
  assert.equal(validateBrandLedger(broken, month, clock()), null);
  assert.equal(validateBrandLedger({ ...fixture(), recipientEmail: "personal information" }, month, clock()), null);
  const invalidSource = fixture();
  invalidSource.measurements[0].methodology = "public_editorial_sample";
  assert.equal(validateBrandLedger(invalidSource, month, clock()), null);
  const duplicates = fixture();
  duplicates.measurements.push(duplicates.measurements[0]);
  assert.equal(validateBrandLedger(duplicates, month, clock()), null);
  assert.equal(await readBrandIntelligence({ month: "2027-02", read: () => assert.fail("unexpected read"), now: clock() }), null);
});

test("qualifications, corroborated outcomes, and manual moderation evidence stay separate and fail closed", async () => {
  const input = fixture();
  input.opportunities.rows = [{ ...accept, corroboration: undefined }, {
    ...accept, id: "synthetic_actual_outcome", sourceEvidence: "synthetic_third_source", status: "published",
    outcomeEvidence: "synthetic_native_outcome", outcomeObservedAt: "2027-01-31T23:02:00Z",
  }];
  input.facebookGroups.posts[0].engagementActions = null;
  const report = await readBrandIntelligence({ month, now: clock(), read: async ({ key }) => key === brandInputKey(month) ? input : null });
  assert.equal(report.opportunities.qualifiedForReview, 0);
  assert.equal(report.opportunities.corroborated, 1);
  assert.equal(report.opportunities.outcomes.published, 1);
  assert.equal(report.facebookGroups.engaged, null);
  assert.equal(report.facebookGroups.status, "partial");
  input.opportunities.rows[1].outcomeObservedAt = "2027-02-01T00:00:00Z";
  assert.equal(validateBrandLedger(input, month, clock()), null);
  const overflow = fixture();
  overflow.facebookGroups.posts.push(overflow.facebookGroups.posts[0]);
  assert.equal(validateBrandLedger(overflow, month, clock()), null);
});

test("native Podcast Index evidence remains an exact-date bounded catalogue sample rather than a count of listeners", async () => {
  const native = { schemaVersion: "podcast-growth-discovery/v1", generatedAt: "2027-01-31T08:00:00.000Z",
    date: "2027-01-31", show: { appleCollectionId: 1862839712 }, intelligence: {
      schemaVersion: "podcast-intelligence/v1", observedAt: "2027-01-31T08:00:00.000Z",
      catalogue: { provider: "podcast-index", rows: [
        { id: 1502782720, role: "competitor", status: "observed", sampleCapped: false },
        { id: 1855859615, role: "competitor", status: "observed", sampleCapped: true },
        { id: 1502782720, role: "competitor", status: "observed", sampleCapped: false },
      ] },
    },
  };
  const fromRead = () => readBrandIntelligence({ month, now: clock(), read: async ({ key }) => key.endsWith("/2027-01-31.json") ? native : null });
  const valid = await fromRead();
  assert.equal(valid.retainedPodcastCatalogue.observedComparableCompetitors, 1);
  assert.equal(valid.retainedPodcastCatalogue.status, "partial");
  native.show.appleCollectionId = 42;
  const wrong = await fromRead();
  assert.equal(wrong.retainedPodcastCatalogue, null);
  assert.equal(wrong.status, "unavailable");
  assert.equal(getSeo(wrong).value, null);
});

test("Podcast Index peer comparison only uses the same uncapped rolling sample from two month closes", async () => {
  const sample = (date, episodeCount, sampleCapped = false) => {
    const end = new Date(date + "T08:00:00Z");
    const generatedAt = end.toISOString();
    return { schemaVersion: "podcast-growth-discovery/v1", date, generatedAt, show: { appleCollectionId: 1862839712 }, intelligence: {
      schemaVersion: "podcast-intelligence/v1", observedAt: generatedAt, catalogue: { provider: "podcast-index", rows: [
        { id: 1502782720, role: "competitor", status: "observed", sampleCapped, episodeCount,
          windowStart: new Date(end.getTime() - 90 * 86400000).toISOString(), windowEnd: generatedAt },
        { id: 1528594034, role: "competitor", status: "observed", sampleCapped: false, episodeCount: 19 },
      ] },
    } };
  };
  const earlier = sample("2026-12-31", 5);
  const current = sample("2027-01-31", 7);
  const read = async ({ key }) => key.endsWith("/2027-01-31.json") ? current : key.endsWith("/2026-12-31.json") ? earlier : null;
  const peer = p => p.brands.find(x => x.id === "podcast-index-peer-1502782720")?.sources[0];
  const report = await readBrandIntelligence({ month, now: clock(), read });
  assert.deepEqual([peer(report).value, peer(report).previousValue, peer(report).delta], [7, 5, 2]);
  assert.match(peer(report).metric, /rolling 90-day catalogue sample/);
  assert.equal(report.brands.some(x => x.id === "podcast-index-peer-1528594034"), false);
  earlier.intelligence.catalogue.rows[0].sampleCapped = true;
  assert.equal(peer(await readBrandIntelligence({ month, now: clock(), read })).previousValue, null);
});

test("HTTP route requires the existing production suite bearer; only bounded GETs for closed months reach R2", async t => {
  const prior = { nodeEnv: process.env.NODE_ENV, key: process.env.AIMS_API_KEY };
  const testKey = "synthetic-test-suite-value";
  process.env.NODE_ENV = "production";
  process.env.AIMS_API_KEY = testKey;
  t.after(() => {
    if (prior.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior.nodeEnv;
    if (prior.key === undefined) delete process.env.AIMS_API_KEY; else process.env.AIMS_API_KEY = prior.key;
  });
  const app = express();
  const resource = "/audits/brand-social-council/intelligence";
  let reads = 0;
  app.use(requireAimsBearerAuth);
  app.get(resource, createBrandIntelligenceHandler({ clock, read: async () => { reads++; throw new Error("private provider detail"); } }));
  await supertest(app).get(resource).expect(401);
  await supertest(app).get(resource + "?month=2027-01&month=2026-12").auth(testKey, { type: "bearer" }).expect(400);
  await supertest(app).get(resource + "?month=2027-02").auth(testKey, { type: "bearer" }).expect(400);
  await supertest(app).post(resource).auth(testKey, { type: "bearer" }).expect(404);
  assert.equal(reads, 0);
  const result = await supertest(app).get(resource).auth(testKey, { type: "bearer" }).expect(200);
  assert.match(result.headers["cache-control"], /no-store/);
  assert.equal(result.body.status, "unavailable");
  assert.equal(result.body.month, month);
  assert.equal(result.text.includes("private provider detail"), false);
  assert.equal(reads, 7);
});
