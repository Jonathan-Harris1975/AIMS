import test from "node:test";
import assert from "node:assert/strict";
import {
  normaliseMonthlyGrowthEvidence, renderMonthlyGrowthAppendix, collectMonthlyGrowthEvidence,
} from "../services/podcast-growth/monthlyEvidence.js";

const now = new Date("2026-11-17T12:00:00Z");

test("monthly appendix distinguishes sampled search results from actual chart rankings", async () => {
  const report = normaliseMonthlyGrowthEvidence({ now, snapshot: {
    schemaVersion: "podcast-growth-discovery/v1",
    date: "2026-11-16",
    status: "complete",
    evidence: [{ provider: "apple-itunes-search", country: "GB", term: "AI podcast",
      ownPositionInSample: 4, sampledResults: 25,
      competitors: [{ title: "AI competitor" }, { title: "<script>alert('x')</script>" }] }],
    limitations: [],
  }, sales: {
    status: "workbook-present", workbookCount: 2, workbookCountKnown: true,
    latest: { metadata: { startDate: "2026-10-01", endDate: "2026-10-31" } },
  } });
  assert.equal(report.discovery.status, "complete");
  assert.equal(report.discovery.observations[0].ownPositionInSample, 4);
  assert.equal(report.discovery.apiSurface, "public-search-API-samples-not-podcast-app-rankings");
  assert.equal(report.bookSales.royaltiesGBP, null);
  assert.equal(report.bookSales.soldUnits, null);
  assert.equal(report.bookSales.attributableBookSales, null);
  const html = renderMonthlyGrowthAppendix(report);
  assert.match(html, /AI podcast/);
  assert.match(html, /&lt;script&gt;/);
  assert.equal(html.includes("<script>"), false);
  assert.match(html, /not Apple Podcasts/);
  assert.match(html, /£0/);
});

test("missing or stale discovery and KDP source evidence are unavailable, not zero outcomes", async () => {
  const old = normaliseMonthlyGrowthEvidence({ now, snapshot: {
    schemaVersion: "podcast-growth-discovery/v1", date: "2026-09-01",
    status: "complete", evidence: [{ provider: "apple", ownPositionInSample: 1 }],
  } });
  assert.equal(old.discovery.status, "unavailable");
  assert.deepEqual(old.discovery.observations, []);
  assert.equal(old.intelligence.status, "unavailable");
  assert.equal(old.bookSales.workbookCount, null);
  assert.equal(old.bookSales.royaltiesGBP, null);
  const missing = await collectMonthlyGrowthEvidence({
    now, readSnapshot: async () => { throw new Error("R2 unavailable"); },
    readBookSales: async () => { throw new Error("KDP unavailable"); },
  });
  assert.equal(missing.discovery.status, "unavailable");
  assert.equal(missing.bookSales.status, "unavailable");
  assert.match(renderMonthlyGrowthAppendix(missing), /No verified, recent discovery samples/);
});

test("API 'not observed' is never described as rank zero or a failure", async () => {
  const report = normaliseMonthlyGrowthEvidence({ now, snapshot: {
    schemaVersion: "podcast-growth-discovery/v1", date: "2026-11-17",
    status: "partial", evidence: [{ provider: "podcast-index-search", term: "AI news",
      ownPositionInSample: null, sampledResults: 25, competitors: [] }],
    limitations: ["Apple temporarily unavailable"],
  } });
  assert.equal(report.discovery.status, "partial");
  assert.equal(report.discovery.observations[0].ownPositionInSample, null);
  assert.match(renderMonthlyGrowthAppendix(report), /Not observed/);
  assert.match(renderMonthlyGrowthAppendix(report), /Apple temporarily unavailable/);
});

test("intelligence observations project separately from search, private listening and RSS advice", () => {
  const report = normaliseMonthlyGrowthEvidence({ now, snapshot: {
    schemaVersion: "podcast-growth-discovery/v1", date: "2026-11-17", status: "partial", discoveryStatus: "unavailable",
    intelligence: {
      schemaVersion: "podcast-intelligence/v1", status: "partial", observedAt: "2026-11-17T09:00:00Z",
      catalogue: { status: "partial", provider: "podcast-index", rows: [
        { id: 42, role: "competitor", title: "<script>fake</script>", status: "observed", episodeCount: 3, medianDurationSeconds: 168.5, downloads: 999_999 },
      ] },
      charts: { status: "available", charts: [{
        scope: { provider: "apple_podcasts", market: "GB", category: "1318", surface: "top_shows" },
        sourceUrl: "https://podcasts.apple.com/gb/charts/1318",
        status: "complete", observedAt: "2026-11-17T09:00:00Z", depth: 25, shows: [{ showId: "42", rank: 10, status: "ranked" }],
      }] },
      performance: { status: "available", series: [
        { showId: "1862839712", scope: "show", status: "available", provider: "apple", metric: "listeners", value: 123, unit: "people", observedAt: "2026-11-17T09:00:00Z" },
        { showId: "42", scope: "show", provider: "apple", metric: "listeners", value: 999_999, observedAt: "2026-11-17T09:00:00Z" },
      ] },
      feedQuality: { status: "observed", sampledEpisodes: 8, duplicateTitleGroups: [["a", "b"]], numberGaps: [{ season: 1, from: 3, to: 4 }] },
      limitations: ["RSS flags are advisory only."],
    },
  } });
  assert.equal(report.discovery.status, "unavailable");
  assert.equal(report.intelligence.catalogue.rows[0].episodeCount, 3);
  assert.equal(report.intelligence.catalogue.rows[0].medianDurationSeconds, 168.5);
  assert.equal(report.intelligence.charts.charts[0].shows[0].rank, 10);
  assert.equal(report.intelligence.performance.series.length, 1);
  assert.equal(report.intelligence.performance.series[0].value, 123);
  assert.equal(report.intelligence.feedQuality.duplicateTitleGroups, 1);
  assert.equal(report.intelligence.feedQuality.status, "observed");
  assert.doesNotMatch(JSON.stringify(report), /999999/);
  const html = renderMonthlyGrowthAppendix(report);
  assert.match(html, /Search-result positions are not chart ranks/);
  assert.match(html, /No competitor listening or download figures inferred/);
  assert.match(html, /season 1 3–4/);
  assert.match(html, /people/);
  assert.match(html, /&lt;script&gt;fake&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test("monthly reading ages chart ranks and aggregate comparisons independently of the discovery snapshot", () => {
  const chart = { scope: { provider: "apple_podcasts", market: "GB", category: "1318", surface: "top_shows" },
    sourceUrl: "https://podcasts.apple.com/gb/charts/1318", status: "complete", observedAt: "2026-12-04T09:00:00Z",
    depth: 25, shows: [{ showId: "1862839712", status: "ranked", rank: 3, comparison: { positionsUp: 2 } }] };
  const performance = { status: "available", series: [{
    showId: "1862839712", scope: "show", status: "available", provider: "host", metric: "downloads",
    value: 10, unit: "count", period: { start: "2026-10-15", end: "2026-10-21" }, observedAt: "2026-10-23T09:00:00Z", comparison: { delta: 4 },
  }] };
  const snapshot = { schemaVersion: "podcast-growth-discovery/v1", date: "2026-12-05", status: "complete",
    intelligence: { schemaVersion: "podcast-intelligence/v1", status: "complete", observedAt: "2026-12-05T09:00:00Z",
      charts: { status: "available", charts: [chart] }, performance } };
  const stale = normaliseMonthlyGrowthEvidence({ snapshot, now: new Date("2026-12-17T09:00:00Z") }).intelligence;
  assert.equal(stale.charts.status, "stale");
  assert.equal(stale.charts.charts[0].shows[0].rank, null);
  assert.equal(stale.charts.charts[0].shows[0].positionsUp, null);
  assert.equal(stale.performance.status, "stale");
  assert.equal(stale.performance.series[0].delta, null);
  const report = normaliseMonthlyGrowthEvidence({ snapshot, now: new Date("2026-12-06T09:00:00Z") });
  assert.equal(report.intelligence.charts.charts[0].shows[0].rank, 3);
  assert.match(renderMonthlyGrowthAppendix(report), /href="https:\/\/podcasts\.apple\.com\/gb\/charts\/1318"/);
  chart.sourceUrl = "https://example.test/charts/1318";
  const wrong = normaliseMonthlyGrowthEvidence({ snapshot, now: new Date("2026-12-06T09:00:00Z") }).intelligence.charts;
  assert.equal(wrong.status, "unavailable");
  assert.equal(wrong.charts[0].shows[0].rank, null);
});
