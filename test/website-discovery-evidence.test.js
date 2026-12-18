import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWebsiteDiscoveryEvidence, DISCOVERY_IMPORT_SCHEMA, DISCOVERY_ORIGIN, loadWebsiteDiscoveryImport, websiteDiscoveryImportKey,
} from "../audits/utils/websiteDiscoveryEvidence.js";
import { buildWebsiteAuditHtml, evaluateWebsiteAuditStageHealth } from "../audits/utils/websiteAuditCouncil.js";

const generatedAt = "2026-12-31T10:00:00Z";
const live = "a".repeat(40);
const date = { start: "2026-12-01T00:00:00Z", end: "2026-12-29T00:00:00Z", observedAt: "2026-12-30T00:00:00Z" };
const old = { start: "2026-11-01T00:00:00Z", end: "2026-11-29T00:00:00Z", observedAt: "2026-11-30T00:00:00Z" };
const sample = overrides => ({
  ...date, checked: 8, planned: 8, cohortId: "prompts-v1", scopeId: "google-ai-overviews",
  method: "manual-logged-out", market: "GB", locale: "en-GB", device: "desktop",
  state: "observed", reason: "verified", value: 2, evidenceId: "capture-dec", ...overrides,
});
const envelope = (observations, peers = []) => ({
  schemaVersion: DISCOVERY_IMPORT_SCHEMA, origin: DISCOVERY_ORIGIN, period: "2026-12", observations, peers,
});
const citation = overrides => ({
  kind: "citation", provider: "operator-answer-sample", current: sample(),
  baseline: sample({ ...old, value: 0, state: "verified_zero", evidenceId: "capture-nov" }), ...overrides,
});
const call = overrides => buildWebsiteDiscoveryEvidence({ origin: DISCOVERY_ORIGIN, generatedAt, sessionId: "WEBSITE-test", ...overrides });
const seo = urls => ({
  sessionId: "SEO-test", liveReleaseSha: live, sourceRevisionSha: live,
  discoverySourceCoverage: { generatedAt: "2026-12-30T00:00:00Z", urls },
  artifactLoadDiagnostics: { artefacts: { coverage: { loaded: true } }, mismatches: [] },
});

test("fixed coverage is bounded and an observed failure produces advisory manual review only", () => {
  const urls = [
    { route: "/blog/", statusCode: "404", canonical: "/blog/" },
    { route: "/podcast/", statusCode: 200, canonical: "/podcast/" },
    { route: "https://external.example/blog/posts/1", statusCode: 200 },
    { route: "/podcast/episodes/a/?token=not-evidence", statusCode: 200 },
    ...Array.from({ length: 80 }, (_, i) => ({ route: `/blog/posts/a${i}/`, statusCode: 200 })),
  ];
  const report = call({ stageReports: { seoAeoGeo: seo(urls) } });
  assert.equal(report.technical.routes.length, 24);
  assert.equal(report.technical.coverage.checked, 14);
  assert.equal(report.technical.deployedSha, live);
  assert.equal(report.technical.sourceCaptureId, "SEO-test");
  assert.equal(report.actions.length, 1);
  assert.equal(report.actions[0].priority, "P0");
  assert.equal(report.actions[0].disposition, "manual_review");
  assert.ok(!JSON.stringify(report).includes("not-evidence"));
  assert.ok(!JSON.stringify(report).includes("external.example"));
  assert.equal(report.advisoryOnly, true);
  assert.deepEqual(call({ stageReports: { seoAeoGeo: seo([...urls].reverse()) } }).technical.routes, report.technical.routes);
});

test("conflicting retained observations give no status and no invented failure", () => {
  const report = call({ stageReports: { seoAeoGeo: seo([
    { route: "/blog/", statusCode: 500 }, { route: "/blog/", statusCode: 200 },
  ]) } });
  const blog = report.technical.routes.find(row => row.url.endsWith("/blog/"));
  assert.equal(blog.reason, "conflicting_source_rows");
  assert.equal(blog.httpStatus, null);
  assert.deepEqual(report.actions, []);
});

test("never reads the model-generated appendix or untrusted artefact names as coverage", () => {
  const report = call({
    stageReports: { seoAeoGeo: { ...seo([]), coverage: { urls: [{ route: "/blog/", statusCode: 500 }] } } },
  });
  assert.equal(report.technical.coverage.checked, 0);
  assert.deepEqual(report.actions, []);
  const source = seo([{ route: "/blog/", statusCode: 500 }]);
  source.artifactLoadDiagnostics.mismatches.push("wrong session");
  assert.equal(call({ stageReports: { seoAeoGeo: source } }).technical.state, "unavailable");
  assert.equal(call({ stageReports: { seoAeoGeo: null } }).technical.state, "unavailable");
});

test("compare only same provider, scope, cohort, mode, market, device and equal nonoverlapping windows", () => {
  const good = call({ imported: envelope([citation()]) });
  assert.deepEqual(good.observations[0].comparison, { state: "observed", reason: "compatible_samples", difference: 2 });
  for (const patch of [{ device: "mobile" }, { scopeId: "gemini" }, { checked: 7, planned: 7 }, { ...date },
    { start: "2026-11-02T00:00:00Z" }, { method: "signed-in-account" }]) {
    const row = citation();
    Object.assign(row.baseline, patch);
    const comparison = call({ imported: envelope([row]) }).observations[0].comparison;
    assert.equal(comparison.difference, null, JSON.stringify(patch));
  }
});

test("missing, not shown, partially observed and verified zero are distinct; no missing-to-zero coercion", () => {
  const missing = call();
  assert.equal(missing.sourceStates.find(row => row.kind === "citation").status, "unavailable");
  assert.equal(missing.providerExecution, "disabled");
  assert.ok(missing.providerReadiness.every(row => row.liveCall === "not_attempted"));
  const valid = current => call({ imported: envelope([citation({ current, baseline: null })]) }).observations[0];
  for (const value of [0, null, "0", false]) assert.equal(valid(sample({ value })), undefined);
  assert.equal(valid(sample({ state: "verified_zero", value: 0 })).current.value, 0);
  assert.equal(valid(sample({ state: "verified_zero", value: 0, checked: 7 })), undefined);
  const omitted = valid(sample({ state: "not_observed_within_sample", value: null, reason: "out_of_sample" }));
  assert.equal(omitted.current.value, null);
  const partial = valid(sample({ state: "partial", value: 1, checked: 7, reason: "partial_coverage" }));
  assert.equal(partial.current.value, 1);
  assert.equal(partial.comparison.difference, null);
  assert.equal(valid(sample({ state: "stale", value: 1 })).current.value, null);
});

test("provider inputs cannot merge discoveries, expose arbitrary data or create duplicate rows", () => {
  const row = citation({ current: sample({
    endpoint: "https://not-an-evidence-reference.invalid", extra: "irrelevant private field",
  }) });
  let report = call({ imported: envelope([row]) });
  assert.equal(report.observations.length, 1);
  assert.equal(report.sourceStates.find(x => x.kind === "answer").status, "unavailable");
  assert.ok(!JSON.stringify(report).includes("irrelevant private field"));
  assert.ok(!JSON.stringify(report).includes("not-an-evidence-reference"));
  const wrong = citation({ provider: "arbitrary-vendor" });
  report = call({ imported: envelope([row, wrong, row]) });
  assert.equal(report.observations.length, 0);
});

test("peer sample is exact, editorial, dated and distinct from owned routes", () => {
  const peer = { peerId: "ai-teacher-lounge", url: "https://theaiteacherlounge.com/", state: "observed",
    observedAt: "2026-12-30T00:00:00Z", evidenceId: "peer-capture", httpStatus: 200, note: "not retained" };
  const result = call({ imported: envelope([], [peer]) });
  assert.equal(result.peers.length, 5);
  assert.equal(result.peers.filter(row => row.state === "observed").length, 1);
  assert.equal(result.peers.find(row => row.peerId === peer.peerId).role, "editorial-peer");
  assert.ok(!JSON.stringify(result).includes("not retained"));
  assert.ok(call({ imported: envelope([], [peer, peer]) }).peers.every(row => row.state === "unavailable"));
  peer.url = "https://different.example/";
  assert.ok(call({ imported: envelope([], [peer]) }).peers.every(row => row.state === "unavailable"));
});

test("only an exact owned origin and valid UTC month can admit optional imports", async () => {
  assert.equal(websiteDiscoveryImportKey("2026-12"), "audits/evidence/website-discovery/v1/2026-12.json");
  assert.equal(websiteDiscoveryImportKey("../2026-12"), null);
  assert.equal(call({ origin: "https://other.example" }), null);
  assert.equal(call({ generatedAt: "2026-02-31T23:59:59Z" }), null);
  const read = async ({ key, signal }) => {
    assert.equal(key, websiteDiscoveryImportKey("2026-12"));
    assert.equal(signal.aborted, false);
    return envelope([]);
  };
  assert.equal((await loadWebsiteDiscoveryImport({ origin: DISCOVERY_ORIGIN, generatedAt, read })).importState, "supplied");
  const out = await loadWebsiteDiscoveryImport({ origin: "https://other.example", generatedAt, read: () => assert.fail("read attempted") });
  assert.equal(out.importState, "not_applicable");
});

test("optional private import has a bounded failure, with no error-string or credentials forwarded", async () => {
  let signal;
  const timed = await loadWebsiteDiscoveryImport({
    origin: DISCOVERY_ORIGIN, generatedAt, timeoutMs: 5, read: args => { signal = args.signal; return new Promise(() => {}); },
  });
  assert.deepEqual(timed, { imported: null, importState: "read_timeout" });
  assert.equal(signal.aborted, true);
  const failed = await loadWebsiteDiscoveryImport({
    origin: DISCOVERY_ORIGIN, generatedAt, read: () => { throw new Error("untrusted-provider-output"); },
  });
  assert.deepEqual(failed, { imported: null, importState: "read_unavailable" });
  const notFound = await loadWebsiteDiscoveryImport({
    origin: DISCOVERY_ORIGIN, generatedAt, read: () => { throw Object.assign(new Error("private ref"), { name: "NoSuchKey" }); },
  });
  assert.deepEqual(notFound, { imported: null, importState: "not_supplied" });
});

test("older HTML works without the field, score hard gates stay blocked, and rendering escapes text", () => {
  const base = { websiteUrl: DISCOVERY_ORIGIN, sessionId: "test", generatedAt, council: {}, stageReports: {} };
  const oldHtml = buildWebsiteAuditHtml(base);
  assert.doesNotMatch(oldHtml, /Website discovery: advisory evidence/);
  const advisory = call();
  advisory.actions.push({ url: "<script>not executable</script>" });
  const html = buildWebsiteAuditHtml({ ...base, websiteDiscovery: advisory });
  assert.match(html, /Website discovery: advisory evidence/);
  assert.match(html, /No live provider calls/);
  assert.match(html, /&lt;script&gt;not executable&lt;\/script&gt;/);
  assert.equal(evaluateWebsiteAuditStageHealth({}).ok, false);
});
