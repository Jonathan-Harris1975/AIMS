import test from "node:test";
import assert from "node:assert/strict";
import { buildMonthlyMediaEvidence } from "../audits/utils/contentMasterMediaEvidence.js";
import { collectPodcastIntelligence, IMPORT_KEYS, OWN_FEED, SHOWS, summariseCatalogue, summariseOwnFeed } from "../services/podcast-growth/intelligence.js";

const now = new Date("2026-12-17T12:00:00.000Z");
const timestamp = Math.floor(now.getTime() / 1000) - 86400;
const item = id => ({ id: 10, feedId: 22, feedItunesId: id, datePublished: timestamp, duration: 1800,
  description: "Never retain this", enclosureUrl: "https://example.test/not-fetched.mp3" });
const payload = id => ({ status: "true", query: String(id), count: 1, items: [item(id)] });
const lead = "One two three four five six seven eight nine ten eleven twelve for tests";
const xml = `<?xml version="1.0"?><rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
  <title>Turing’s Torch: AI Weekly</title>
  <item><title>Artificial Intelligence Weekly</title><link>https://example.com/same</link><description>${lead}</description>
  <itunes:episode>17</itunes:episode><itunes:duration>2:48</itunes:duration></item>
  <item><title>Artificial Intelligence Weekly</title><link>https://example.com/same</link><description>${lead} and extra</description>
  <itunes:episode>19</itunes:episode><itunes:duration>120</itunes:duration><itunes:episodeType>trailer</itunes:episodeType></item>
</channel></rss>`;

test("catalogue checks exact identifiers and rejects mismatches without fabricating zero or audience metrics", () => {
  const [show] = SHOWS;
  const valid = summariseCatalogue(payload(show.id), show, now);
  assert.equal(valid.episodeCount, 1);
  assert.equal(valid.medianDurationSeconds, 1800);
  assert.equal(valid.sampleCapped, false);
  assert.equal(valid.latestEpisodeAt, "2026-12-16T12:00:00.000Z");
  assert.doesNotMatch(JSON.stringify(valid), /Never retain this|not-fetched|downloads/);
  const wrong = summariseCatalogue({ ...payload(show.id), items: [item(22)] }, show, now);
  assert.equal(wrong.status, "unverified");
  assert.equal(wrong.episodeCount, null);
  const empty = summariseCatalogue({ ...payload(show.id), count: 0, items: [] }, show, now);
  assert.equal(empty.status, "not_observed");
  assert.equal(empty.episodeCount, null);
  const cap = Array.from({ length: 30 }, (_, i) => ({ ...item(show.id), id: 20 + i }));
  assert.equal(summariseCatalogue({ ...payload(show.id), count: cap.length, items: cap }, show, now).sampleCapped, true);
});

test("own feed checks workbook findings as advice and excludes labelled trailers", () => {
  const row = summariseOwnFeed(xml);
  assert.equal(row.status, "observed");
  assert.equal(row.advisoryOnly, true);
  assert.equal(row.genericTitleCount, 2);
  assert.equal(row.duplicateTitleGroups, 1);
  assert.equal(row.duplicateLinkGroups, 1);
  assert.equal(row.repeatedDescriptionLeadGroups, 1);
  assert.equal(row.shortUnlabelledEpisodeCount, 1);
  assert.deepEqual(row.numberGaps, [{ season: "unspecified", from: 18, to: 18 }]);
  assert.throws(() => summariseOwnFeed('<!DOCTYPE rss [<!ENTITY bad SYSTEM "https://example.test/entity">]>' + xml));
  assert.throws(() => summariseOwnFeed(xml.replace("Turing’s Torch", "Different Podcast")));
});

test("complete collection keeps restricted publishers reference-only and distinguishes all evidence classes", async () => {
  const indexIds = [];
  const calls = [];
  const r = await collectPodcastIntelligence({ now, indexCredentialsAvailable: true,
    requestIndex: async (path, { query, timeoutMs, redirect, maxResponseBytes }) => {
      assert.equal(path, "/episodes/byitunesid");
      assert.equal(query.max, 30);
      assert.equal(timeoutMs, 4500);
      assert.equal(redirect, "error");
      assert.equal(maxResponseBytes, 1500000);
      indexIds.push(query.id);
      return payload(query.id);
    },
    fetchImpl: async (url, options) => {
      calls.push(url);
      assert.equal(options.redirect, "error");
      return new Response(xml);
    },
    readText: async (bucket, key) => {
      assert.equal(bucket, "audits");
      if (key === IMPORT_KEYS.performance) return JSON.stringify({ version: 1, rows: [
        { provider: "host", showId: "1862839712", metric: "downloads", definition: "unique-downloads-v1", scope: "show",
          period: { start: "2026-12-01", end: "2026-12-07" }, observedAt: "2026-12-08T12:00:00Z", reference: "weekly-export", value: 0 },
      ] });
      assert.equal(key, IMPORT_KEYS.charts);
      return JSON.stringify({ version: 1, snapshots: [
        { provider: "apple_podcasts", market: "GB", category: "1318", surface: "top_shows", observedAt: "2026-12-17T09:00:00Z",
          depth: 1, status: "complete", sourceUrl: "https://podcasts.apple.com/gb/charts/1318", positions: [{ showId: "1680633614", rank: 1 }] },
      ] });
    },
  });
  assert.equal(r.status, "complete");
  assert.deepEqual(indexIds, SHOWS.filter(show => show.collect).map(show => show.id));
  assert.deepEqual(calls, [OWN_FEED]);
  assert.equal(r.catalogue.rows.filter(row => row.status === "reference_only").length, 2);
  assert.equal(r.performance.series[0].value, 0);
  assert.equal(r.performance.series[0].showId, "1862839712");
  assert.ok(r.charts.charts[0].shows.some(row => row.showId === "1680633614" && row.rank === 1));
});

test("unavailable sources are not silently promoted or called without credentials", async () => {
  const r = await collectPodcastIntelligence({ now, indexCredentialsAvailable: false,
    requestIndex: async () => assert.fail("not allowed without credentials"),
    fetchImpl: async () => new Response("error body", { status: 503 }),
    readText: async (_bucket, key) => {
      if (key === IMPORT_KEYS.charts) return "broken json";
      throw Object.assign(new Error("not for publication"), { name: "NoSuchKey" });
    },
  });
  assert.equal(r.status, "unavailable");
  assert.equal(r.feedQuality.status, "unavailable");
  assert.equal(r.performance.status, "not_configured");
  assert.equal(r.charts.status, "invalid_import");
  assert.doesNotMatch(JSON.stringify(r), /not for publication|error body/);
});

test("council media evidence points to retained chart ranks without exposing them to synthesis", () => {
  const chart = { status: "complete", sourceUrl: "https://podcasts.apple.com/gb/charts/1318",
    shows: [{ status: "ranked", rank: 19 }] };
  const packet = buildMonthlyMediaEvidence({ podcastGrowth: { intelligence: { charts: { charts: [chart] } } } });
  assert.equal(packet.podcast.chartRankings, "source-qualified-ranks-in-private-appendix");
  assert.doesNotMatch(JSON.stringify(packet.podcast), /19|https/);
  chart.status = "stale";
  const stale = buildMonthlyMediaEvidence({ podcastGrowth: { intelligence: { charts: { charts: [chart] } } } });
  assert.equal(stale.podcast.chartRankings, "not-observed");
});
