import assert from "node:assert/strict";
import test from "node:test";
import { buildCouncilEvidenceOwnership } from "../audits/utils/councilEvidenceOwnership.js";

test("projection reuses on-brand collection, but does not promote unavailable sub-evidence", () => {
  const projection = buildCouncilEvidenceOwnership("content", {
    onBrand: { status: "complete" },
    publishedSocial: { status: "partial" },
    publishedPodcast: { status: "missing" },
    socialPerformance: { status: "available", private: "never project raw evidence" },
  });
  assert.equal(projection.distinctSourceContracts, 7);
  assert.deepEqual(projection.inputs.filter(({ source }) => source === "content-on-brand").map(({ status }) => status),
    ["reported", "partial", "unavailable"]);
  assert.equal(projection.inputs.find(({ input }) => input === "socialPerformance").owner, "brandSocial");
  assert.equal(projection.providerRequestsByProjection, 0);
  assert.equal(projection.upstreamCost, null);
  assert.deepEqual(projection.sharedDiscovery.coveredCollectors, ["website", "outreach"]);
  assert.equal(projection.sharedDiscovery.consumerAccess, "retained-projections-only");
  assert.doesNotMatch(JSON.stringify(projection), /never project raw evidence/);
});

test("website is not allowed to borrow commercial or listening evidence", () => {
  const v = buildCouncilEvidenceOwnership("website", { commercial: { status: "complete" }, seoAeoGeo: { status: "completed" } });
  assert.deepEqual(v.inputs.map(({ source, status }) => [source, status]),
    [["website-growth", "unavailable"], ["website-search", "reported"], ["website-rendered-ux", "unavailable"]]);
  assert.throws(() => buildCouncilEvidenceOwnership("constructor"), /Unknown council/);
});

test("both council entry points retain advisory evidence ownership on an incomplete report", async () => {
  const { runWebsiteAuditCouncil } = await import("../audits/utils/websiteAuditCouncil.js");
  const { runContentMasterCouncil } = await import("../audits/utils/contentMasterCouncil.js");
  const website = await runWebsiteAuditCouncil({}, { loadAi: async () => assert.fail("empty report called a model") });
  const content = await runContentMasterCouncil({ onBrand: { status: "partial", report: {} } }, async () => "{}");
  assert.equal(website.evidenceOwnership.consumer, "website");
  assert.equal(content.evidenceOwnership.consumer, "content");
  assert.ok(website.evidenceOwnership.inputs.every(({ status }) => status === "unavailable"));
  assert.equal(content.evidenceOwnership.inputs[0].status, "partial");
  assert.equal(website.synthesisState, "Incomplete");
  assert.equal(content.synthesisState, "Incomplete");
});
