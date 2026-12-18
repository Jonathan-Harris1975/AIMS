import test from "node:test";
import assert from "node:assert/strict";
import { actionableReport, compareActionableEvidence, loadPriorActionableEvidence, measureActionableEvidence,
  modelEvidenceBrief, nextAuditActions, renderActionableEvidence, validatePriorActionableEvidence, verifyPriorActions }
  from "../audits/utils/contentActionableEvidence.js";
import { normaliseMonthlyGrowthEvidence } from "../services/podcast-growth/monthlyEvidence.js";

const at = "2027-01-02T12:00:00.000Z";
const later = "2027-02-02T12:00:00.000Z";
const feed = "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml";
const janKey = "audits/content-master/2027-01/january/content-audit.json";
const febKey = "audits/content-master/2027-02/february/content-audit.json";
const snapshot = (at, count, sampled = 39, source = feed, sampleCapped = false) =>
  ({ intelligence: { observedAt: at, feedQuality: { status: "observed", wholeOwnFeed: source === feed,
    sampleCapped, sampledEpisodes: sampled, duplicateLinkGroups: count } } });
const make = (rank, suffix) => ({ rank, owner: "Editor", exactChange: "Review the measured sample " + suffix,
  acceptanceCriterion: "Match each verified title to its source", verificationMethod: "Review saved citations and compare titles",
  sourceFindingIds: ["finding-" + suffix] });
const council = { synthesisState: "Complete", councilVerification: { status: "verified" }, topActions: [make(3,"c"), make(1,"a"), make(2,"b"), make(4,"d")] };
const quality = { status: "measured", sourceComplete: true, version: "aims-editorial-quality/v1", dictionary: "cspell-en-gb-mit@3.1.35+aims-terms/v1",
  profile: "social", comparisonScope: "provider/platform account scope" };
const social = (at, fromDate, toDate, key, score, report = {}) => ({
  socialPerformance: { report: { generatedAt: at, period: {fromDate,toDate}, editorialQuality: {
    ...quality, ...report, groups: { platformFormat: [{ key, readingEaseMean: score, readabilityDocs: 9, eligible: 10, analysed: 10 }] },
  } } },
});

test("feed evidence requires a fresh complete owned source and adds measured zero only for a valid sample", () => {
  assert.equal(measureActionableEvidence({}, snapshot(at, 2), at)[0].value, 2);
  assert.equal(measureActionableEvidence({}, snapshot(at, 0), at)[0].value, 0);
  assert.deepEqual(measureActionableEvidence({}, snapshot(at, 0, 39, feed, true), at), []);
  assert.deepEqual(measureActionableEvidence({}, snapshot(at, 0, 39, "https://wrong.example"), at), []);
  assert.deepEqual(measureActionableEvidence({}, snapshot(at, 0), later), []);
  assert.deepEqual(measureActionableEvidence({}, snapshot(at, 0, 4), at), []);
  const normal = normaliseMonthlyGrowthEvidence({ now: new Date(at), snapshot: { schemaVersion:"podcast-growth-discovery/v1", date:"2027-01-02",
    intelligence: { schemaVersion:"podcast-intelligence/v1", observedAt:at, feedQuality:{ source:feed, status:"observed", sampleCapped:false,
      sampledEpisodes:39, duplicateLinkGroups:[] } } } });
  assert.equal(measureActionableEvidence({}, normal, at)[0].value, 0);
});

test("social comparison matches platform plus format, exact measurement rules and nonoverlapping periods", () => {
  const first = measureActionableEvidence(social(at, "2026-12-01", "2026-12-31", "youtube:video", 60), {}, at);
  const second = (key = "youtube:video", config = {}) =>
    measureActionableEvidence(social(later, "2027-01-01", "2027-01-31", key, 64, config), {}, later);
  assert.equal(first.length, 1);
  assert.equal(compareActionableEvidence("2027-01", first).state, "january_baseline");
  const prior = { month:"2027-01", observations:first };
  assert.equal(compareActionableEvidence("2027-02", second(), prior).rows[0].difference, 4);
  assert.equal(compareActionableEvidence("2027-02", second("youtube:image"), prior).rows[0].state, "not_comparable");
  assert.equal(compareActionableEvidence("2027-02", second("youtube:video", { dictionary:"new-edition" }), prior).rows[0].state, "not_comparable");
  assert.equal(compareActionableEvidence("2027-02", second("youtube:video", { status:"partial" }), prior).state, "insufficient_evidence");
  const overlapping = measureActionableEvidence(social(later, "2026-12-31", "2027-01-30", "youtube:video", 65), {}, later);
  assert.equal(compareActionableEvidence("2027-02", overlapping, prior).rows[0].difference, null);
});

test("keep three actions, evaluate only typed feed evidence, and never infer a manual verification", () => {
  const observations = measureActionableEvidence({}, snapshot(at, 2), at);
  const actions = nextAuditActions(council, observations);
  assert.equal(actions.length, 3);
  assert.equal(actions[0].baseline.value, 2);
  assert.deepEqual(actions.slice(1).map(x => x.sourceFindingIds[0]), ["finding-a", "finding-b"]);
  const prior = { nextActions: actions };
  assert.equal(verifyPriorActions(prior, measureActionableEvidence({}, snapshot(later, 0, 41), later))[0].status, "feed_check_pass");
  assert.equal(verifyPriorActions(prior, measureActionableEvidence({}, snapshot(later, 1, 41), later))[0].status, "feed_check_fail");
  assert.equal(verifyPriorActions(prior, measureActionableEvidence({}, snapshot(later, 0, 38), later))[0].status, "insufficient_evidence");
  assert.equal(verifyPriorActions(prior, [])[1].status, "verification_required");
  assert.deepEqual(nextAuditActions({ ...council, councilVerification: { status:"unverified" } }, observations), []);
});

test("load only the exact prior completed report and carry its January anchor", async () => {
  const rows = measureActionableEvidence({}, snapshot(at, 2), at);
  const jan = actionableReport("2027-01", rows, null, council);
  const calls = [];
  const data = { "audits/content-master/latest.json":{ sessionId:"january", synthesisState:"Complete", reportJsonUrl:janKey },
    [janKey]:{ schemaVersion:"content-audit-report/v2", sessionId:"january", council, reportSet:{json:{key:janKey}}, actionableEvidence:jan } };
  const prior = await loadPriorActionableEvidence("2027-02", async ({ key }) => { calls.push(key); return data[key]; }, key => key);
  assert.deepEqual(calls,[ "audits/content-master/latest.json", janKey ]);
  assert.equal(prior.january.observations[0].value, 2);
  const secondRows = measureActionableEvidence({}, snapshot(later, 1, 41), later);
  const feb = actionableReport("2027-02", secondRows, prior, council);
  const asPrior = validatePriorActionableEvidence({ month:"2027-02", key:febKey, observations:feb.observations,
    nextActions:feb.nextActions, january:feb.january }, "2027-03");
  const marchRows = measureActionableEvidence({}, snapshot("2027-03-02T12:00:00.000Z", 0, 44), "2027-03-02T12:00:00.000Z");
  assert.equal(actionableReport("2027-03", marchRows, asPrior, council).januaryChanges[0].difference, -2);
  data["audits/content-master/latest.json"].reportJsonUrl = "audits/content-master/2027-02/january/content-audit.json";
  assert.equal(await loadPriorActionableEvidence("2027-02", async ({ key }) => data[key], key => key), null);
});

test("model projection is bounded and contains no URLs, private identifiers or arbitrary source text", () => {
  const rows = measureActionableEvidence({}, snapshot(at, 2), at);
  const model = modelEvidenceBrief(Array(20).fill({ ...rows[0], source: "https://private.example", label: "private recipient" }));
  const parsed = JSON.parse(model);
  assert.equal(parsed.length, 6);
  for (const row of parsed) {
    assert.equal(row.length, 4);
    assert.match(row[0], /^[a-z0-9_.:-]+$/u);
    assert.equal(typeof row[1], "number");
    assert.equal(typeof row[2], "number");
    assert.match(row[3], /^\d{4}-\d{2}-\d{2}$/u);
  }
  const value = actionableReport("2027-01", rows, null, council);
  const html = renderActionableEvidence(value);
  assert.match(html, /January 2027/);
  assert.match(html, /first-party RSS feed/);
  assert.match(html, /Carry into the next audit/);
});
