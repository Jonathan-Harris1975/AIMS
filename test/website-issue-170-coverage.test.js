import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getWebsiteAuditPolicy } from "../audits/utils/websiteAuditPolicy.js";
import { buildWebsiteAuditHtml } from "../audits/utils/websiteAuditCouncil.js";
import {
  extractIssue170Checklist,
  buildWebsiteIssue170Coverage,
  issue170CoverageLedger,
} from "../audits/utils/websiteIssue170Coverage.js";

const site = "https://jonathan-harris.online";
const deployedSha = "a".repeat(40);
const staticSitemap = "https://raw.githubusercontent.com/Jonathan-Harris1975/jonathan-harris-website/" + deployedSha + "/sitemap.xml";
const issueApi = "https://api.github.com/repos/Jonathan-Harris1975/jonathan-harris-website/issues/170";
const acceptance = getWebsiteAuditPolicy().issue170Acceptance;

function mockFetch({
  issueAvailable = true, extraIssueLine = "", amendedIssue = false,
  sitemapMissing = false, staticMissing = false, dateMissing = false, headersValid = true,
  staticDate = "", builtDate = staticDate, checksumAvailable = true,
  releaseAvailable = true, releaseChanges = false,
  manifest = [{ slug: "2026-w46-weekly-publish", published_at: "2026-11-16T09:00:00Z" }],
} = {}) {
  const checklist = acceptance.rules.filter((r) => r.issueText)
    .map((r) => "- [ ] " + r.issueText);
  if (amendedIssue) checklist[4] += " A second independent accessibility certification is now required.";
  if (extraIssueLine) checklist.push("- [ ] " + extraIssueLine);

  const staticRows = [site + "/", site + "/blog/", site + "/ebooks/"];
  const asStaticRows = (date) => staticRows.map((loc) => ({ loc, date: loc.endsWith("/ebooks/") ? date : "" }));
  const postRows = manifest.filter((_, index) => !sitemapMissing || index > 0)
    .map((row) => ({
      loc: site + "/blog/posts/" + row.slug + "/",
      date: dateMissing ? "" : String(row.published_at).slice(0, 10),
    }));
  const xml = (rows) => '<?xml version="1.0"?><urlset>'
    + rows.map((row) => "<url><loc>" + row.loc + "</loc>"
      + (row.date ? "<lastmod>" + row.date + "</lastmod>" : "") + "</url>").join("")
    + "</urlset>";
  const staticXml = xml(asStaticRows("2026-06-22"));
  const generatedXml = xml(asStaticRows(builtDate || "2026-06-22"));
  const liveXml = xml([
    ...asStaticRows(staticDate || "2026-06-22").filter((row) => !staticMissing || !row.loc.endsWith("/ebooks/")),
    ...postRows,
  ]);

  let releaseReads = 0;
  return async (url) => {
    if (url === issueApi) {
      if (!issueAvailable) return new Response("not found", { status: 503 });
      return Response.json({
        number: 170, state: "open", updated_at: "2026-11-19T01:00:00Z",
        body: checklist.join("\n"),
      });
    }
    if (url === site + "/blog/posts.json") {
      return new Response(JSON.stringify({ items: manifest }), {
        status: 200, headers: { "x-blog-manifest-source": headersValid ? "r2" : "static" },
      });
    }
    if (url === site + "/sitemap.xml") {
      return new Response(liveXml, {
        status: 200,
        headers: {
          "x-blog-sitemap-source": headersValid ? "r2" : "static",
          "x-blog-posts-in-sitemap": String(manifest.length),
        },
      });
    }
    if (url === site + "/release.json") {
      releaseReads += 1;
      if (!releaseAvailable) return new Response("not found", { status: 503 });
      return Response.json({
        branch: "main", deployment: "cloudflare-pages",
        commit_sha: releaseChanges && releaseReads > 1 ? "b".repeat(40) : deployedSha,
      });
    }
    if (url === site + "/config/crawler-checksums.json") {
      if (!checksumAvailable) return new Response("not found", { status: 404 });
      return Response.json({ files: { "sitemap.xml": {
        url: site + "/sitemap.xml", sha256: createHash("sha256").update(generatedXml).digest("hex"),
      } } });
    }
    if (url === staticSitemap) return new Response(staticXml);
    throw Error("Unexpected fetch: " + url);
  };
}

test("issue 170 acceptance policy enumerates nine non-KDP checkboxes plus the seasonal and weekly sitemap contracts", () => {
  assert.equal(acceptance.issueNumber, 170);
  assert.equal(acceptance.rules.length, 11);
  assert.ok(!acceptance.rules.some(row => row.id === "W170-07"));
  assert.equal(new Set(acceptance.rules.map((row) => row.id)).size, 11);
  assert.equal(acceptance.rules.filter((row) => row.issueAnchor).length, 9);
  const parsed = extractIssue170Checklist("- [ ] First\n- [x] Second\n- [X] Third\nordinary text");
  assert.deepEqual(parsed.map((item) => item.checked), [false, true, true]);
});

test("the monthly audit never mistakes source-stage completion or a GitHub checkbox for website acceptance", async () => {
  const coverage = await buildWebsiteIssue170Coverage({ fetchImpl: mockFetch(), githubToken: "test-token" });
  assert.equal(coverage.liveIssueSynced, true);
  assert.equal(coverage.checklistItemsOnIssue, 9);
  assert.equal(coverage.requiredCount, 11);
  assert.equal(coverage.passed, 1);
  assert.equal(coverage.failed, 0);
  assert.equal(coverage.notVerified, 10);
  assert.equal(coverage.acceptanceComplete, false);
  assert.equal(coverage.rows.find((row) => row.id === "W170-12").status, "passed");
  const delegated = coverage.rows.find((row) => row.id === "W170-08");
  assert.deepEqual(delegated.evidenceSources.slice(0, 2), ["delegatedBlog", "delegatedTranscripts"]);
  assert.equal(delegated.status, "not_verified");
  const ledger = issue170CoverageLedger(coverage);
  assert.equal(ledger.length, 10);
  assert.ok(ledger.every((row) => row.classification === "manual_review"));
  assert.ok(ledger.every((row) => row.affectedPaths.length === 0));
  assert.ok(ledger.every((row) => row.sourceFindingIds.length === 1));
});

test("live issue additions and changed requirements are not silently lost", async () => {
  const added = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch({ extraIssueLine: "Audit the new checkout widget when the provider changes." }),
  });
  assert.equal(added.requiredCount, 12);
  assert.equal(added.rows.filter((row) => row.id.startsWith("W170-UNMAPPED-")).length, 1);
  assert.equal(added.acceptanceComplete, false);

  const amended = await buildWebsiteIssue170Coverage({ fetchImpl: mockFetch({ amendedIssue: true }) });
  assert.ok(amended.rows.some((row) => row.id.startsWith("W170-UNMAPPED-")));
  assert.equal(amended.rows.find((row) => row.id === "W170-05").status, "not_verified");
  assert.equal(amended.acceptanceComplete, false);
});

test("a GitHub API failure adds a synchronisation blocker, not an empty successful checklist", async () => {
  const coverage = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch({ issueAvailable: false }),
  });
  assert.equal(coverage.liveIssueSynced, false);
  assert.ok(coverage.rows.some((row) => row.id === "W170-SYNC"));
  assert.equal(coverage.acceptanceComplete, false);
});

test("the sitemap probe records missing weekly R2 pages as a confirmed failure", async () => {
  const coverage = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch({ sitemapMissing: true }),
  });
  const sitemap = coverage.rows.find((row) => row.id === "W170-12");
  assert.equal(sitemap.status, "failed");
  assert.match(sitemap.reason, /absent from live sitemap/);
  const ledger = issue170CoverageLedger(coverage);
  assert.equal(ledger.find((row) => row.findingId === "W170-12").severity, "High");
});

test("sitemap requires every governed URL and the actual publication dates", async () => {
  for (const input of [{ staticMissing: true }, { dateMissing: true }]) {
    const coverage = await buildWebsiteIssue170Coverage({ fetchImpl: mockFetch(input) });
    const sitemap = coverage.rows.find((row) => row.id === "W170-12");
    assert.equal(sitemap.status, "failed");
  }
});

test("build-generated static dates pass only with a matching deployed checksum", async () => {
  const matching = await buildWebsiteIssue170Coverage({ fetchImpl: mockFetch({ staticDate: "2026-11-16" }) });
  const verified = matching.rows.find((row) => row.id === "W170-12");
  assert.equal(verified.status, "passed");
  assert.match(verified.reason, /1 build-generated dates verified by checksum/);
  assert.ok(verified.evidence.includes(staticSitemap));

  const tampered = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch({ staticDate: "2026-11-17", builtDate: "2026-11-16" }),
  });
  const mismatch = tampered.rows.find((row) => row.id === "W170-12");
  assert.equal(mismatch.status, "failed");
  assert.match(mismatch.reason, /do not match the deployed build checksum/);

  const unavailable = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch({ staticDate: "2026-11-16", checksumAvailable: false }),
  });
  assert.equal(unavailable.rows.find((row) => row.id === "W170-12").status, "not_verified");
});

test("an inline governed lastmod with no live date is dropped from the projected checksum", async () => {
  const staticXml = '<?xml version="1.0"?><urlset>'
    + `<url><loc>${site}/</loc><lastmod>2026-01-01</lastmod></url>`
    + "</urlset>";
  const liveXml = '<?xml version="1.0"?><urlset>'
    + `<url><loc>${site}/</loc></url>`
    + "</urlset>";
  const projected = staticXml.replace(/<lastmod>[^<]+<\/lastmod>/g, "");
  const matchingSha = createHash("sha256").update(projected).digest("hex");
  const staleSha = createHash("sha256").update(staticXml).digest("hex");

  const checklist = acceptance.rules.filter((r) => r.issueText)
    .map((r) => "- [ ] " + r.issueText).join("\n");
  let checksumSha = matchingSha;
  const fetchImpl = async (url) => {
    if (url === issueApi) {
      return Response.json({
        number: 170, state: "open", updated_at: "2026-11-19T01:00:00Z", body: checklist,
      });
    }
    if (url === site + "/blog/posts.json") {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200, headers: { "x-blog-manifest-source": "r2" },
      });
    }
    if (url === site + "/sitemap.xml") {
      return new Response(liveXml, {
        status: 200,
        headers: {
          "x-blog-sitemap-source": "r2",
          "x-blog-posts-in-sitemap": "0",
        },
      });
    }
    if (url === site + "/release.json") {
      return Response.json({
        branch: "main", deployment: "cloudflare-pages", commit_sha: deployedSha,
      });
    }
    if (url === site + "/config/crawler-checksums.json") {
      return Response.json({ files: { "sitemap.xml": {
        url: site + "/sitemap.xml", sha256: checksumSha,
      } } });
    }
    if (url === staticSitemap) return new Response(staticXml);
    throw Error("Unexpected fetch: " + url);
  };

  // Correct projection drops the inline lastmod; deployed checksum matches.
  let coverage = await buildWebsiteIssue170Coverage({ fetchImpl });
  assert.equal(coverage.rows.find((row) => row.id === "W170-12").status, "passed");

  // Retaining the stale inline lastmod must fail the deployed-checksum gate.
  checksumSha = staleSha;
  coverage = await buildWebsiteIssue170Coverage({ fetchImpl });
  const sitemap = coverage.rows.find((row) => row.id === "W170-12");
  assert.equal(sitemap.status, "failed");
  assert.match(sitemap.reason, /do not match the deployed build checksum/);
});

test("bad dates and missing R2 rows are not excused by generated static dates", async () => {
  for (const options of [{ staticDate: "2026-02-30" }, { staticDate: "2026-11-16", sitemapMissing: true }]) {
    const coverage = await buildWebsiteIssue170Coverage({ fetchImpl: mockFetch(options) });
    assert.equal(coverage.rows.find((row) => row.id === "W170-12").status, "failed");
  }
});

test("a missing release marker or a deployment race cannot certify static sitemap parity", async () => {
  for (const options of [{ releaseAvailable: false }, { releaseChanges: true }]) {
    const coverage = await buildWebsiteIssue170Coverage({ fetchImpl: mockFetch(options) });
    assert.equal(coverage.rows.find((row) => row.id === "W170-12").status, "not_verified");
  }
});

test("static or unverified blog origins cannot be presented as verified R2 sitemap coverage", async () => {
  const coverage = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch({ headersValid: false }),
  });
  assert.equal(coverage.rows.find((row) => row.id === "W170-12").status, "not_verified");
});

test("an attestation requires completed source evidence, exact revision and private audit artefact", async () => {
  const valid = {
    id: "W170-05", status: "passed", verifiedAt: "2026-11-19T01:00:00Z",
    sourceRevisionSha: "a".repeat(40), artifactUrl: "r2://audits/website/2026-11/accessibility.json",
    summary: "All WCAG 2.2 AA acceptance checks completed with evidence",
  };
  const stage = { status: "completed", requiredArtifactSetReady: true, reportJsonLoaded: true,
    sourceRevisionSha: "a".repeat(40), liveSourceParity: "matched", acceptanceEvidence: [valid] };
  const coverage = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch(), stageReports: { mobileUx: stage },
    now: new Date("2026-11-19T01:05:00Z"),
  });
  assert.equal(coverage.rows.find((row) => row.id === "W170-05").status, "passed");
  const unsafe = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch(), stageReports: { mobileUx: { ...stage, acceptanceEvidence: [{ ...valid, sourceRevisionSha: "guess", artifactUrl: "https://example.com/unverified" }] } },
  });
  assert.equal(unsafe.rows.find((row) => row.id === "W170-05").status, "not_verified");
  const mismatched = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch(), stageReports: { mobileUx: { ...stage, liveSourceParity: "mismatched" } },
  });
  assert.equal(mismatched.rows.find((row) => row.id === "W170-05").status, "not_verified");
  const old = await buildWebsiteIssue170Coverage({
    fetchImpl: mockFetch(), stageReports: { mobileUx: stage }, now: new Date("2027-01-01T01:05:00Z"),
  });
  assert.equal(old.rows.find((row) => row.id === "W170-05").status, "not_verified");
  assert.equal(unsafe.acceptanceComplete, false);
});

test("rendered website HTML and PDF report includes full issue 170 acceptance matrix", async () => {
  const coverage = await buildWebsiteIssue170Coverage({ fetchImpl: mockFetch() });
  const html = buildWebsiteAuditHtml({
    websiteUrl: site,
    sessionId: "monthly-website-audit",
    generatedAt: "2026-11-19T01:00:00Z",
    council: {
      synthesisState: "Complete",
      executiveSummary: "The audit ran, but full site acceptance is not verified.",
      scorecard: {}, targetAssessment: { target: 8.5, belowTarget: [], unscored: [] },
      councilVerdict: {}, councilRecord: {}, implementationProgramme: {},
      issue170Coverage: coverage,
    },
    stageReports: { digitalGrowth: {}, seoAeoGeo: {}, mobileUx: {} },
  });
  assert.ok(html.includes("Issue #170: mandatory monthly website acceptance"));
  assert.ok(html.includes("W170-01 Full live static and dynamic route inventory"));
  assert.ok(html.includes("W170-08 R2 publishing"));
  assert.ok(html.includes("W170-12 Weekly R2 blog sitemap publication parity"));
  assert.ok(html.includes("Website accepted:</strong> No"));
});
