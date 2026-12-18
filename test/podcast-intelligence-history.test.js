import test from "node:test";
import assert from "node:assert/strict";
import { summarisePodcastCharts, summarisePodcastPerformance } from "../services/podcast-growth/intelligenceHistory.js";

const now = "2026-12-17T20:00:00Z";
const performanceOptions = { now, showId: "turings-torch" };
const chartOptions = { now, showIds: ["1000", "1001"] };
const metric = { provider: "apple_podcasts", showId: "turings-torch", metric: "listeners", definition: "apple-listeners-v1",
  scope: "show", period: { start: "2026-12-08", end: "2026-12-14" }, observedAt: "2026-12-16T07:00:00Z", reference: "export-42", value: 56 };
const chart = { provider: "apple_podcasts", market: "GB", category: "1318", surface: "top_shows", observedAt: "2026-12-17T09:00:00Z",
  sourceUrl: "https://podcasts.apple.com/gb/charts/1318", status: "complete", depth: 2,
  positions: [{ showId: "1000", rank: 1 }, { showId: "1002", rank: 2 }] };
const performance = (rows) => summarisePodcastPerformance({ version: 1, rows }, performanceOptions);
const charts = (snapshots) => summarisePodcastCharts({ version: 1, snapshots }, chartOptions);

test("own-show imports compare adjacent equal-length periods for the same exact metric and definition", () => {
  const previous = { ...metric, period: { start: "2026-12-01", end: "2026-12-07" }, observedAt: "2026-12-09T07:00:00Z",
    reference: "export-41", value: 40 };
  const { status, provenance, series } = performance([previous, { ...metric, cookie: "must-not-leak" }]);
  assert.equal(status, "available");
  assert.equal(provenance, "operator_imported_first_party_aggregates");
  assert.equal(series[0].comparison.delta, 16);
  assert.equal(series[0].comparison.previousReference, "export-41");
  assert.equal(Object.hasOwn(series[0], "cookie"), false);
  assert.equal(performance([{ ...previous, provider: "spotify" }, metric]).series.every(s => s.comparison === null), true);
  assert.equal(performance([{ ...previous, definition: "apple-listeners-v2" }, metric]).series.every(s => s.comparison === null), true);
  assert.equal(performance([{ ...previous, period: { start: "2026-12-02", end: "2026-12-07" } }, metric]).series[0].comparison, null);
});

test("own-show imports fail closed on malformed, foreign, duplicate and impossible rows", () => {
  const bad = [{ ...metric, showId: "competitor" }, { ...metric, value: -1 }, { ...metric, value: "0" },
    { ...metric, metric: "completion_rate", value: 45 }, { ...metric, observedAt: "2026-12-14T22:00:00Z" },
    { ...metric, period: { start: "2026-11-31", end: "2026-12-14" } }];
  for (const row of bad) assert.equal(performance([row]).status, "invalid");
  assert.equal(performance([metric, { ...metric, value: 40 }]).reason, "duplicate_period");
  assert.equal(performance([{ ...metric, value: 0 }]).series[0].value, 0);
  assert.equal(summarisePodcastPerformance(null, performanceOptions).status, "unavailable");
  const stale = { ...metric, period: { start: "2026-09-01", end: "2026-09-07" }, observedAt: "2026-09-10T09:00:00Z" };
  assert.equal(performance([stale]).status, "stale");
});

test("Apple snapshot absence is qualified by depth and exact official scope; movement needs matching fresh ranks", () => {
  const previous = { ...chart, observedAt: "2026-12-16T09:00:00Z", positions: [{ showId: "1002", rank: 1 }, { showId: "1000", rank: 2 }] };
  const { status, charts: [result] } = charts([previous, chart]);
  assert.equal(status, "available");
  assert.equal(result.sourceUrl, chart.sourceUrl);
  assert.deepEqual(result.scope, { provider: "apple_podcasts", market: "GB", category: "1318", surface: "top_shows" });
  assert.equal(result.shows[0].comparison.positionsUp, 1);
  assert.equal(result.shows[1].rank, null);
  assert.equal(result.shows[1].status, "not_listed_in_observed_chart");
  const us = { ...previous, market: "US", sourceUrl: "https://podcasts.apple.com/us/charts/1318" };
  assert.equal(charts([us, chart]).charts.every(c => c.shows[0].comparison === null), true);
  assert.equal(charts([{ ...previous, observedAt: "2026-12-04T09:00:00Z" }, chart]).charts[0].shows[0].comparison, null);
});

test("latest partial, unavailable and stale observations do not fabricate rank, absence or movement", () => {
  const latest = { ...chart, observedAt: "2026-12-17T18:00:00Z" };
  const failed = charts([chart, { ...latest, status: "unavailable", depth: 0, positions: [] }]).charts[0];
  assert.deepEqual(failed.shows.map(({ rank, status }) => [rank, status]), [[null, "unknown"], [null, "unknown"]]);
  const partial = charts([chart, { ...latest, status: "partial", positions: [{ showId: "1000", rank: 2 }] }]).charts[0];
  assert.equal(partial.shows[0].rank, 2);
  assert.equal(partial.shows[0].comparison, null);
  assert.equal(partial.shows[1].status, "unknown");
  const old = charts([{ ...chart, observedAt: "2026-12-09T09:00:00Z" }]).charts[0];
  assert.equal(old.shows[0].status, "stale");
  assert.equal(old.shows[0].rank, null);
});

test("Apple snapshots refuse wrong provenance, incomplete claimed coverage and duplicate/malformed identities", () => {
  assert.equal(charts([{ ...chart, sourceUrl: "https://podcasts.apple.com/us/charts/1318" }]).reason, "invalid_source_url");
  assert.equal(charts([{ ...chart, sourceUrl: chart.sourceUrl + "?source=x" }]).reason, "invalid_source_url");
  assert.equal(charts([{ ...chart, positions: chart.positions.slice(0, 1) }]).reason, "invalid_coverage");
  assert.equal(charts([{ ...chart, positions: [chart.positions[0], { showId: "1002", rank: 1 }] }]).reason, "invalid_positions");
  assert.equal(charts([chart, chart]).reason, "duplicate_observation");
  assert.equal(charts([{ ...chart, positions: [{ showId: "1e4", rank: 1 }, chart.positions[1]] }]).reason, "invalid_positions");
});
