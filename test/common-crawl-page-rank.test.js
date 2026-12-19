import assert from "node:assert/strict";
import test from "node:test";
import panel from "../config/common-crawl-rank-panel.json" with { type: "json" };
import { readCommonCrawlPageRank } from "../audits/utils/commonCrawlPageRank.js";
import { buildWebsiteAuditHtml } from "../audits/utils/websiteAuditCouncil.js";

const asOf = "2027-01-01T10:00:00.000Z";
const example = () => ({
  schemaVersion: "common-crawl-domain-rank/v1",
  panelVersion: panel.version,
  release: "cc-main-2026-sep-oct-nov",
  publishedDate: "2026-11-25",
  extractedAt: "2026-12-19T07:40:00Z",
  compressedBytes: 2678363435, nodes: 145593231, archiveSha256: "1".repeat(64),
  rows: panel.domains.map((domain, i) => i ? { domain, state: "not_observed" } :
    { domain, state: "observed", pageRankPosition: 12345, harmonicPosition: 54321, pageRank: 1e-8 }),
});

test("keeps exact covered domains and ranks separate from missing observations", () => {
  const rank = readCommonCrawlPageRank(asOf, example());
  assert.equal(rank.state, "available");
  assert.equal(rank.rows[0].pageRankPosition, 12345);
  assert.deepEqual(rank.rows[3], { domain: "garymarcus.substack.com", state: "not_observed" });
  assert.equal(new URL(rank.evidenceUrl).host, "data.commoncrawl.org");
});

test("fails closed on malformed, future, swapped, or fabricated zero rows", () => {
  const mutations = [
    x => { x.extractedAt = "2027-01-02T00:00:00Z"; },
    x => { x.publishedDate = "2026-11-31"; },
    x => { x.rows[3].domain = "substack.com"; },
    x => { x.rows = x.rows.slice(0, -1); },
    x => { x.rows[0].pageRankPosition = 0; },
    x => { x.rows[1].pageRank = 0; },
    x => { x.release = "../external"; },
  ];
  for (const mutate of mutations) {
    const row = example(); mutate(row);
    assert.equal(readCommonCrawlPageRank(asOf, row).state, "unavailable");
  }
  assert.deepEqual(readCommonCrawlPageRank("2027-06-01T00:00:00Z", example()).rows, []);
  assert.equal(readCommonCrawlPageRank("2027-06-01T00:00:00Z", example()).state, "stale");
});

test("shows the release and unavailable domain in the Website Council HTML", () => {
  const html = buildWebsiteAuditHtml({
    websiteUrl: "https://jonathan-harris.online", council: {}, stageReports: {},
    websiteDiscovery: {
      schemaVersion: "website-discovery-evidence/v1",
      commonCrawlPageRank: readCommonCrawlPageRank(asOf, example()),
    },
  });
  assert.match(html, /<h3>Common Crawl PageRank<\/h3>/);
  assert.match(html, /Graph publication: 2026-11-25/);
  assert.match(html, /Not an OpenPageRank score/);
  assert.match(html, /garymarcus\.substack\.com<\/td><td>Not observed/);
});
