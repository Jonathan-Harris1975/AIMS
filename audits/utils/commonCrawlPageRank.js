import panel from "../../config/common-crawl-rank-panel.json" with { type: "json" };
import retained from "../../config/common-crawl-rank-snapshot.json" with { type: "json" };

const releasePattern = /^cc-main-\d{4}(?:-(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)){3}$/;
const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const validDate = /^\d{4}-\d{2}-\d{2}$/;
const maxAge = 180 * 86400000;
const schemaVersion = "common-crawl-domain-rank/v1";
const integer = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max;
const hex = /^[0-9a-f]{64}$/;

export function readCommonCrawlPageRank(generatedAt, snapshot = retained) {
  const unavailable = { state: "unavailable", source: "Common Crawl PageRank", rows: [] };
  if (typeof generatedAt !== "string" || !stamp.test(generatedAt) || !snapshot ||
      snapshot.schemaVersion !== schemaVersion || snapshot.panelVersion !== panel.version ||
      typeof snapshot.release !== "string" || !releasePattern.test(snapshot.release) ||
      typeof snapshot.publishedDate !== "string" || !validDate.test(snapshot.publishedDate) ||
      typeof snapshot.extractedAt !== "string" || !stamp.test(snapshot.extractedAt) ||
      typeof snapshot.archiveSha256 !== "string" || !hex.test(snapshot.archiveSha256) ||
      !integer(snapshot.compressedBytes, 4_000_000_000) || !integer(snapshot.nodes, 250_000_000) ||
      !Array.isArray(snapshot.rows) || snapshot.rows.length !== panel.domains.length) return unavailable;
  const published = Date.parse(snapshot.publishedDate + "T00:00:00Z");
  const asOf = Date.parse(generatedAt);
  const extracted = Date.parse(snapshot.extractedAt);
  if (!Number.isFinite(published) || !Number.isFinite(asOf) || !Number.isFinite(extracted) ||
      new Date(published).toISOString().slice(0, 10) !== snapshot.publishedDate ||
      extracted < published || extracted > asOf) return unavailable;

  const rows = [];
  for (const [index, domain] of panel.domains.entries()) {
    const row = snapshot.rows[index];
    if (!row || row.domain !== domain) return unavailable;
    if (row.state === "not_observed") {
      if (Object.keys(row).length !== 2) return unavailable;
      rows.push({ domain, state: row.state });
    } else if (row.state === "observed" && integer(row.pageRankPosition, snapshot.nodes) &&
        integer(row.harmonicPosition, snapshot.nodes) &&
        typeof row.pageRank === "number" && row.pageRank > 0 && row.pageRank <= 1) {
      rows.push({ domain, state: row.state, pageRankPosition: row.pageRankPosition,
        pageRank: row.pageRank, harmonicPosition: row.harmonicPosition });
    } else return unavailable;
  }

  const stale = asOf - published > maxAge;
  const { release, publishedDate, extractedAt, nodes, archiveSha256 } = snapshot;
  return { source: "Common Crawl PageRank", state: stale ? "stale" : "available",
    release, publishedDate, extractedAt, nodes, archiveSha256,
    evidenceUrl: `https://data.commoncrawl.org/projects/hyperlinkgraph/${release}/domain/${release}-domain-ranks.txt.gz`,
    rows: stale ? [] : rows };
}
