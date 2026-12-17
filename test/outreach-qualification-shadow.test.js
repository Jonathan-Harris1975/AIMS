import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import {
  assignVariantFixture, evaluateQualificationFixture, evaluateVariantFixture, readOutreachQualificationShadow,
} from "../services/outreach/intelligence/qualificationShadow.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";
import { scoreOpportunity } from "../services/outreach/utils/qualification.js";

const ENABLED = { outreachIntelligenceLedgerEnabled: true, outreachIntelligenceQualificationShadowEnabled: true };
const baselineWeights = { evidence: 30, relevance: 25, contact: 20, recentActivity: 10, credibility: 10, historicalEngagement: 5 };
const makeCase = i => ({
  provenance: "outreach-shadow-synthetic/v1", subjectKey: `fixture-test-${i}`, risk: "low", compliancePassed: true,
  at: i, partition: i < 30 ? "train" : "holdout", labels: { reply: i % 2, acceptance: Number(i % 3 === 0), publication: Number(i % 4 === 0) },
  baseline: scoreOpportunity({
    keyword: "ai governance",
    evidence: { classification: "confirmed", supportingExcerpt: "ai governance", recentActivity: Boolean(i % 2) },
    contact: { eligible: true, editorialContact: true }, validation: { status: "valid" }, authority: { openPageRank: i % 3 ? 2 : 4 },
  }),
});
const cohort = () => Array.from({ length: 60 }, (_, i) => makeCase(i));

test("Synthetic chronological holdout fits separate outcomes with monotone bounded v2 weights and unchanged v1 eligibility", () => {
  const rows = cohort();
  const baseline = structuredClone(rows);
  const reply = evaluateQualificationFixture(rows, "reply");
  const acceptance = evaluateQualificationFixture(rows, "acceptance");
  assert.equal(reply.state, "synthetic_evaluated");
  assert.equal(acceptance.state, "synthetic_evaluated");
  assert.notDeepEqual(reply.componentWeights, acceptance.componentWeights);
  assert.equal(reply.promotionEligible, false);
  assert.equal(reply.holdout, 30);
  assert.ok(reply.calibration.candidateBrier <= reply.calibration.baselineBrier);
  const weights = Object.entries(reply.componentWeights);
  assert.ok(weights.every(([name, value]) => value > 0 && Math.abs(value - baselineWeights[name]) <= 2));
  assert.ok(Math.abs(weights.reduce((sum, [, value]) => sum + value, 0) - 100) < 1e-5);
  assert.equal(reply.componentWeights.historicalEngagement, baselineWeights.historicalEngagement);
  assert.equal(reply.featureImportance.historicalEngagement, 0);
  const explain = reply.ranking.exampleExplanation;
  assert.ok(Math.abs(explain.shadow - explain.baseline) <= 6);
  assert.ok(Math.abs(Object.values(explain.scoreComponents).reduce((sum, points) => sum + points, 0) - explain.shadow) < 1e-5);
  assert.deepEqual(rows, baseline);
});

test("Model fit cannot consume production, missing labels, ineligible, duplicate or leaking holdout rows", () => {
  const malformed = [
    rows => { rows[1].provenance = "production"; },
    rows => { rows[1].labels.reply = null; },
    rows => { rows[1].baseline.mandatoryGates.validated = false; },
    rows => { rows[1].baseline.qualified = false; },
    rows => { rows[1].baseline.components.historicalEngagement = 5; rows[1].baseline.total += 5; },
    rows => { rows[1].subjectKey = rows[0].subjectKey; },
    rows => { rows[30].at = 29; },
  ];
  for (const tamper of malformed) {
    const rows = cohort();
    tamper(rows);
    assert.equal(evaluateQualificationFixture(rows, "reply").state, "invalid_fixture");
  }
  assert.equal(evaluateQualificationFixture(cohort().slice(0, 45), "reply").state, "insufficient_fixture");
  assert.equal(evaluateQualificationFixture(cohort(), "optimistic_guess").state, "invalid_fixture");
});

test("Fixed subject-style assignment works once per eligible fixture; weak, adverse or incomplete evidence cannot promote", () => {
  const arms = { baseline: [], descriptive: [] };
  for (let i = 0; i < 300; i++) {
    const row = makeCase(i);
    const arm = assignVariantFixture(row);
    assert.equal(arm, assignVariantFixture(structuredClone(row)));
    if (arms[arm].length < 30) arms[arm].push({ ...row, arm, label: Number(arm === "descriptive"), guardrailBreach: false });
  }
  assert.equal(assignVariantFixture({ ...makeCase(1), risk: "unknown" }), null);
  assert.equal(assignVariantFixture({ ...makeCase(1), compliancePassed: false }), null);
  const rows = Object.values(arms).flat();
  assert.equal(rows.length, 60);
  assert.equal(evaluateVariantFixture(rows.slice(0, -1)).state, "awaiting_fixed_horizon");
  assert.deepEqual(evaluateVariantFixture([{ ...rows[0], label: null, guardrailBreach: true }]), { state: "stopped_guardrail", promotionEligible: false });
  assert.equal(evaluateVariantFixture([rows[0], rows[0]]).state, "invalid_fixture");
  assert.equal(evaluateVariantFixture([{ ...rows[0], arm: "unapproved" }]).state, "invalid_fixture");
  assert.equal(evaluateVariantFixture(rows.map(row => ({ ...row, label: 0 }))).state, "synthetic_inconclusive");
  assert.equal(evaluateVariantFixture(rows.map(row => ({ ...row, label: 1 - row.label }))).state, "synthetic_harm_signal");
  const result = evaluateVariantFixture(rows);
  assert.equal(result.state, "synthetic_candidate_signal");
  assert.equal(result.promotionEligible, false);
  assert.deepEqual(evaluateVariantFixture([...rows].reverse()), result);
});

test("The actual reviewer route accepts no caller corpus and never reports fixture evidence as real", async () => {
  const env = loadCommsHubConfig({});
  assert.equal(env.outreachIntelligenceQualificationShadowEnabled, false);
  assert.deepEqual(readOutreachQualificationShadow({ outreachIntelligenceQualificationShadowEnabled: true }), { state: "disabled" });
  const audit = [];
  const context = { config: { suiteRole: "operator" }, auditService: { async record(entry) { audit.push(entry); } },
    get d1() { assert.fail("fixture replay must not access D1"); } };
  const app = express();
  app.use(express.json());
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const route = "/comms-hub/intelligence/outreach-qualification-shadow";
  assert.equal((await request(app).get(route)).status, 403);
  context.config = { suiteRole: "reviewer" };
  assert.deepEqual((await request(app).get(route)).body, { ok: true, state: "disabled" });
  context.config = { ...context.config, ...ENABLED };
  assert.equal((await request(app).get(route).query({ label: 1 })).status, 400);
  assert.equal((await request(app).get(route).send({ label: 1 })).status, 400);
  const response = await request(app).get(route);
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.body.state, "shadow_only");
  assert.deepEqual(response.body.real, { state: "unavailable_exact_join", ranking: null, variantLift: null, historicalEngagement: null });
  assert.equal(response.body.promotionEligible, false);
  assert.equal(response.body.synthetic.qualification.length, 3);
  assert.doesNotMatch(JSON.stringify(response.body), /fixture-test|subjectKey/);
  assert.deepEqual(audit.filter(entry => entry.action === "outreach_qualification_shadow_read").map(entry => entry.details),
    [{ state: "disabled" }, { state: "shadow_only" }]);
});
