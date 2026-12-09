import test from "node:test";
import assert from "node:assert/strict";
import { authoritativeScore, reconcileWebsiteScores, finaliseWebsiteEvidence, reviewWebsiteFinding } from "../audits/utils/websiteAuditIntegrity.js";

test("explicit score scales preserve zero, decimals and source authority", () => {
  assert.equal(authoritativeScore(95, 100), 9.5);
  assert.equal(authoritativeScore(5, 100), 0.5);
  assert.equal(authoritativeScore(0, 100), 0);
  assert.equal(authoritativeScore(8.5, 10), 8.5);
  assert.equal(authoritativeScore(95, 10), null);
  assert.equal(authoritativeScore(null, 100), null);
  assert.equal(authoritativeScore(true, 100), null);
  const scorecard = reconcileWebsiteScores({ technicalSeo: { score: 1 }, ebookSalesPath: { score: 1 } }, {
    seoAeoGeo: { scores: { seo: { score: 95 }, aeo: { score: 69 }, geo: { score: 95 }, entityAuthority: { score: 85 }, conversionSupport: { score: 100 } } },
  });
  assert.equal(scorecard.technicalSeo.score, 9.5);
  assert.equal(scorecard.aeo.score, 6.9);
  assert.equal(scorecard.geo.score, 9.5);
  assert.equal(scorecard.entityAuthority.score, 8.5);
  assert.equal(scorecard.linkConversionRouteIntegrity.score, null);
  assert.equal(scorecard.ebookSalesPath, undefined);
});

test("KDP metrics and intentional confirmation routes are excluded without discarding valid website journeys", () => {
  assert.equal(reviewWebsiteFinding({ title: "Export KDP sales data" }), null);
  assert.equal(reviewWebsiteFinding({ issueId: "X", exactRemediation: "Remove noindex from /contact/thanks" }), null);
  assert.equal(reviewWebsiteFinding({ title: "Fix broken external buy-now link", exactRemediation: "Correct the observed incorrect destination" }).title, "Fix broken external buy-now link");
  const legacy = reviewWebsiteFinding({ objective: "Ebook Sales Maximisation", title: "Optimise ebook sales journey with on-page CTAs", exactChange: "Fix CTA visibility" });
  assert.equal(legacy.objective, "Website ebook discovery and CTA continuity");
  assert.equal(reviewWebsiteFinding({ title: "Conversion score 2/20" }).classification, "manual_review");
});

test("source IDs prevent misleading actions from bypassing filters and group repeated mobile symptoms", () => {
  const stages = {
    digitalGrowth: { findings: [
      { findingId: "DG-008", title: "Export KDP sales data" },
      { findingId: "DG-001", title: "Missing analytics tracking", evidence: ["Analytics export not supplied"] },
    ] },
    mobileUx: { findings: [
      { issueId: "MUX-001", groupId: "MUX-G001", check: "hamburgerNavigation", route: "/", viewport: "320", affectedFilePath: "index.html" },
      { issueId: "MUX-002", groupId: "MUX-G001", check: "hamburgerNavigation", route: "/contact", viewport: "390", affectedFilePath: "contact/index.html" },
      { issueId: "MUX-003", check: "touchTargetUsability", affectedFilePath: "assets/css/site.css" },
    ] },
  };
  const result = finaliseWebsiteEvidence({
    scorecard: { ebookSalesPath: { score: 1 } },
    topActions: [
      { actionId: "A-1", title: "Build revenue report", sourceFindingIds: ["DG-008"] },
      { actionId: "A-2", title: "Install tracking", sourceFindingIds: ["DG-001"] },
    ],
    masterIssueLedger: [
      { findingId: "C-1", title: "Fix navigation", sourceFindingIds: ["MUX-001"], classification: "code_fix",
        confidence: "Confirmed", affectedPaths: ["invented.js"], evidence: ["Observed nav"],
        exactRemediation: "Change the navigation" },
      { findingId: "C-2", title: "Verify another navigation symptom", sourceFindingIds: ["MUX-002"], classification: "manual_review" },
      { findingId: "C-3", title: "Fix target sizing", sourceFindingIds: ["MUX-003"], classification: "code_fix",
        confidence: "Confirmed", affectedPaths: ["assets/css/site.css"], evidence: ["Observed target sizing"],
        fixClass: "css_fix", exactRemediation: "Set the observed undersized control to its required size",
        acceptanceCriterion: "The primary control reaches 44 CSS px", verificationMethod: "Rerun the rendered control-size test" },
    ],
  }, stages);
  assert.deepEqual(result.topActions.map(row => row.actionId), ["A-2"]);
  assert.equal(result.topActions[0].classification, "manual_review");
  assert.equal(result.masterIssueLedger.length, 2);
  assert.deepEqual(result.masterIssueLedger[0].sourceFindingIds, ["MUX-001", "MUX-002"]);
  assert.equal(result.masterIssueLedger[0].classification, "manual_review");
  assert.deepEqual(result.masterIssueLedger[0].affectedPaths, []);
  assert.equal(result.masterIssueLedger[1].classification, "code_fix");
  assert.equal(result.evidenceIntegrity.executableFindings, 1);
  assert.deepEqual(result.evidenceIntegrity.excludedSourceFindingIds, ["DG-008"]);
});
