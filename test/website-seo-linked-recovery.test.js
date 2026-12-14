import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { testCredential } from "./helpers/testCredentials.js";
import websiteRoutes from "../audits/routes/website.js";
import { startWebsiteSeoRecovery, __websiteAuditPipelineTestHooks } from "../audits/utils/websiteAuditPipeline.js";
import { buildWebsiteAuditHtml, evaluateWebsiteAuditStageHealth } from "../audits/utils/websiteAuditCouncil.js";
import { isVerifiedMonthlyCompletion } from "../audits/utils/monthlyAuditRecovery.js";
import {
  WEBSITE_SEO_RECOVERY_POLICY, acceptWebsiteSeoRecoverySource, budgetWebsiteSeoRecoveryRequest,
  claimWebsiteSeoRecoveryDispatch, claimWebsiteSeoRecoveryPhase, finishWebsiteSeoRecoveryPhase,
  loadVerifiedWebsiteSeoRecoverySource, loadWebsiteSeoRecoverySnapshot, makeWebsiteSeoRecoverySnapshot,
  prepareWebsiteSeoRecovery, prepareWebsiteSeoRecoveryAnalysis, readWebsiteSeoRecovery, readWebsiteSeoRecoveryAnalysis,
  updateWebsiteSeoRecovery, websiteRecoveryDigest, websiteSeoRecoveryForSuccessor, websiteSeoRecoveryIds,
  websiteSeoRecoveryProvenance, websiteSeoRecoveryReferenceKeys, websiteSeoRecoveryStageProjection, websiteSeoRecoveryStatus,
} from "../audits/utils/websiteSeoRecovery.js";

process.env.R2_BUCKET_AUDITS = "audits";

function memoryStore() {
  const records = new Map(); let version = 0;
  return { records,
    async read(key) { return records.has(key) ? structuredClone(records.get(key)) : null; },
    async write(key, value, etag) {
      const current = records.get(key);
      if (etag ? current?.etag !== etag : Boolean(current)) return false;
      records.set(key, { value: structuredClone(value), etag: String(++version) }); return true;
    },
  };
}

function fixture({ now = new Date(), root = "AUD-WEBSITE-acceptance-cea52942ed8f4a12-website" } = {}) {
  const oldDate = new Date(now.getTime() - 4 * 86400000).toISOString();
  const stages = Object.fromEntries([["digitalGrowth", "digital-growth"], ["seoAeoGeo", "seo-aeo-geo"], ["mobileUx", "mobile-ux"]]
    .map(([key, type]) => [key, { sessionId: `original-${type}`, auditType: type, status: key === "seoAeoGeo" ? "failed" : "completed",
      reportPrefix: `audits/_tmp/website/${root}/${type}`, finishedAt: oldDate }]));
  const parent = { sessionId: root, status: "failed", websiteUrl: "https://jonathan-harris.online", stages,
    phase: "controlled-audit-failure", finalisationAttempt: 1, ramsDispatch: { ok: false, skipped: true },
    finalReportKeys: { json: `audits/website/${now.toISOString().slice(0, 7)}/${root}/website-audit.json` } };
  const report = { schemaVersion: "website-audit-report/v2", sessionId: root, websiteUrl: parent.websiteUrl,
    reportStatus: "incomplete", generatedAt: oldDate };
  const stageReports = Object.fromEntries(["digitalGrowth", "mobileUx"].map(key => [key, {
    ...stages[key], generatedAt: oldDate, auditCompletionState: "Complete", requiredArtifactSetReady: true, reportJsonLoaded: true,
    reportJsonUrl: `r2://audits/${stages[key].reportPrefix}/report.json`,
    artifactLoadDiagnostics: { artefacts: Object.fromEntries((key === "digitalGrowth" ? ["reportJson", "summary", "evidence"]
      : ["reportJson", "summary", "coverage", "evidence", "execution", "preflight"]).map(name => [name, {
      loaded: true, loadedFrom: `${stages[key].reportPrefix}/${name === "reportJson" ? "report" : name}.json`,
    }])) },
    ...(key === "digitalGrowth" ? { scorecard: { trafficGrowth: { score: 6, scale: 10 } }, overallVerdict: "Original measured findings retained" }
      : { coverage: { complete: true }, mobileQualityScore: 70, screenshotCount: 12 }),
  }]));
  const raw = new Map(websiteSeoRecoveryReferenceKeys(parent).map(key => [key, { key, generatedAt: oldDate }]));
  raw.set(parent.finalReportKeys.json, report);
  raw.set(`${stages.seoAeoGeo.reportPrefix}/report.json`, { schemaVersion: "seo-aeo-geo-stage-report-v2", status: "failed",
    auditCompletionState: "Failed-gate", analysis: {}, generatedAt: oldDate });
  const references = [...raw].map(([key, value]) => ({ key, digest: websiteRecoveryDigest(value) }));
  const snapshot = makeWebsiteSeoRecoverySnapshot({ parent, report, stageReports, references,
    expectedReportDigest: websiteRecoveryDigest(report), now });
  return { now, parent, report, stageReports, raw, snapshot,
    read: async ({ key }) => { assert.ok(raw.has(key), key); return structuredClone(raw.get(key)); } };
}

async function admitted() {
  const f = fixture(), store = memoryStore();
  const state = await prepareWebsiteSeoRecovery(f.snapshot, { store });
  const dispatch = await claimWebsiteSeoRecoveryDispatch(state, { store });
  return { ...f, store, state: dispatch.state };
}

async function sourceFixture() {
  const f = await admitted();
  const payload = { sessionId: f.state.seoSessionId, generatedAt: new Date().toISOString(), baseUrl: f.parent.websiteUrl,
    inventory: { routes: 1 }, priorityPages: [{ route: "/" }], allRoutes: [{ route: "/", title: "Fresh captured title" }], repoSignals: {} };
  const forensicDigest = "d".repeat(64);
  const claim = await prepareWebsiteSeoRecoveryAnalysis(payload, { store: f.store, forensicDigest });
  const analysis = { auditCompletionState: "Complete", scoreTable: { seo: { score: 60 } }, executiveSummary: "Actual test provider analysis" };
  await finishWebsiteSeoRecoveryPhase(claim.state, "analysis", { result: analysis }, { store: f.store });
  const state = await readWebsiteSeoRecovery(f.parent.sessionId, f.store);
  const generatedAt = new Date().toISOString();
  const report = { schemaVersion: "seo-aeo-geo-stage-report-v2", sessionId: state.seoSessionId,
    websiteUrl: state.websiteUrl, generatedAt, status: "completed", auditCompletionState: "Complete", analysis };
  const summary = { generatedAt, auditCompletionState: "Complete" };
  const coverage = { generatedAt, pageFamilyCoverage: [{ family: "home", audited: 1 }] };
  const result = { sessionId: state.seoSessionId, status: "completed", job: { sessionId: state.seoSessionId,
    pipelineSessionId: state.sessionId, reportPrefix: state.seoPrefix } };
  const workflow = { runId: 123, displayTitle: `SEO AEO GEO - ${state.seoSessionId}`, createdAt: state.dispatch.startedAt,
    workflowRunUrl: "https://github.com/Jonathan-Harris1975/jonathan-harris-website/actions/runs/123",
    path: ".github/workflows/seo-aeo-geo-forensic.yml", event: "workflow_dispatch", headBranch: "main", headSha: "a".repeat(40) };
  return { ...f, state, payload, forensicDigest, analysis, callback: { result, report, summary, coverage, workflow } };
}

test("the historical failed SEO source remains immutable and only exact retained successful sources are eligible", async () => {
  const f = fixture(), before = JSON.stringify(f.parent), failedSource = JSON.stringify([...f.raw][1]);
  const store = memoryStore();
  const state = await prepareWebsiteSeoRecovery(f.snapshot, { store });
  const loaded = await loadWebsiteSeoRecoverySnapshot(state, { store, read: f.read });
  assert.equal(loaded.originalParent.sessionId, "AUD-WEBSITE-acceptance-cea52942ed8f4a12-website");
  assert.equal(loaded.originalParent.stages.seoAeoGeo.status, "failed");
  assert.equal(JSON.stringify(f.parent), before);
  assert.equal(JSON.stringify([...f.raw][1]), failedSource);
  assert.notEqual(state.sessionId, f.parent.sessionId);
  assert.equal(state.source.status, "pending");
  f.raw.set(f.snapshot.references[2].key, { changed: true });
  await assert.rejects(loadWebsiteSeoRecoverySnapshot(state, { store, read: f.read }), /Original retained source changed/);
  assert.throws(() => websiteSeoRecoveryIds(state.sessionId), /original Website session/);
});

test("missing, duplicated, wrong-digest, stale and future original evidence cannot buy a successor", () => {
  const f = fixture();
  const build = overrides => makeWebsiteSeoRecoverySnapshot({ parent: f.parent, report: f.report, stageReports: f.stageReports,
    references: f.snapshot.references, expectedReportDigest: websiteRecoveryDigest(f.report), now: f.now, ...overrides });
  assert.throws(() => build({ references: f.snapshot.references.slice(1) }), /exact original/);
  assert.throws(() => build({ references: f.snapshot.references.map((x, i) => i === 1 ? f.snapshot.references[0] : x) }), /exact original/);
  assert.throws(() => build({ expectedReportDigest: "0".repeat(64) }), /exact retained failed/);
  for (const days of [15, -1]) {
    const stages = structuredClone(f.stageReports); stages.mobileUx.generatedAt = new Date(f.now.getTime() - days * 86400000).toISOString();
    assert.throws(() => build({ stageReports: stages }), /14-day allowance/);
  }
  assert.throws(() => build({ parent: { ...f.parent, ramsDispatch: { runId: "already-accepted" } } }), /no accepted RAMS/);
  const redirected = structuredClone(f.stageReports);
  redirected.digitalGrowth.artifactLoadDiagnostics.artefacts.reportJson.loadedFrom = "audits/digital-growth/latest.json";
  assert.throws(() => build({ stageReports: redirected }), /exact original source keys/);
  const wrongParent = structuredClone(f.parent);
  wrongParent.stages.mobileUx.reportPrefix = "audits/_tmp/website/other/mobile-ux";
  assert.throws(() => websiteSeoRecoveryReferenceKeys(wrongParent), /prefix identity mismatch/);
});

test("original report key rejects regex metacharacters in the session segment", () => {
  const f = fixture();
  const hostile = structuredClone(f.parent);
  hostile.sessionId = "session.*";
  for (const [name, type] of [["digitalGrowth", "digital-growth"], ["seoAeoGeo", "seo-aeo-geo"], ["mobileUx", "mobile-ux"]]) {
    hostile.stages[name].reportPrefix = `audits/_tmp/website/${hostile.sessionId}/${type}`;
  }
  hostile.finalReportKeys.json = `audits/website/2026-12/${hostile.sessionId}/website-audit.json`;
  assert.throws(() => websiteSeoRecoveryReferenceKeys(hostile), /report key identity mismatch/);
});

test("crash between source snapshot, claim and index heals only the original admission", async () => {
  const f = fixture(), store = memoryStore();
  await store.write(f.snapshot.snapshotKey, f.snapshot);
  const originalWrite = store.write.bind(store); let failIndex = true;
  store.write = async (key, ...args) => {
    if (failIndex && key === f.snapshot.indexKey) { failIndex = false; throw new Error("interrupted index write"); }
    return originalWrite(key, ...args);
  };
  await assert.rejects(prepareWebsiteSeoRecovery(f.snapshot, { store }), /interrupted/);
  const first = await readWebsiteSeoRecovery(f.parent.sessionId, store);
  const retried = await prepareWebsiteSeoRecovery({ rootSessionId: f.parent.sessionId }, { store });
  assert.equal(retried.deadline, first.deadline);
  assert.equal((await websiteSeoRecoveryForSuccessor(first.sessionId, store)).snapshotDigest, first.snapshotDigest);
  assert.equal(retried.dispatch.status, "unclaimed");
});

test("concurrent admission starts only the SEO workflow and a delayed loser cannot reset the successor", async () => {
  const f = fixture(), store = memoryStore(), jobs = new Map([[f.parent.sessionId, structuredClone(f.parent)]]);
  let saves = 0, dispatches = 0;
  const io = { store, getJob: async id => structuredClone(jobs.get(id)), read: f.read,
    loadStage: async (_id, stage) => structuredClone(f.stageReports[stage.key]), assertReady() {},
    saveParent: async (id, value) => { saves++; jobs.set(id, { ...structuredClone(value), sessionId: id, status: "running" }); },
    startSource: async request => {
      dispatches++; assert.equal(request.auditType, "seo-aeo-geo"); assert.equal(request.workflowId, "seo-aeo-geo-forensic.yml");
      assert.equal(request.recoveryAdmission.dispatch.status, "uncertain"); assert.equal(request.body.suppressLatest, true);
      jobs.get(request.body.pipelineSessionId).phase = "source-already-progressing";
      return { dispatch: { workflowRunId: 123, workflowHeadSha: "a".repeat(40) } };
    }, now: f.now };
  const body = { reason: "exact-analysis-inputs-unavailable", originalReportDigest: websiteRecoveryDigest(f.report) };
  const results = await Promise.all([startWebsiteSeoRecovery(f.parent.sessionId, body, io), startWebsiteSeoRecovery(f.parent.sessionId, body, io)]);
  assert.equal(dispatches, 1); assert.equal(saves, 1);
  assert.equal(results[0].sessionId, results[1].sessionId);
  assert.equal(jobs.get(results[0].sessionId).phase, "source-already-progressing");
  assert.deepEqual(jobs.get(f.parent.sessionId), f.parent);
  await startWebsiteSeoRecovery(f.parent.sessionId, body, io);
  assert.equal(dispatches, 1); assert.equal(saves, 1);
});

test("unknown dispatch, restart and expiry never reset the source allowance", async () => {
  const f = await admitted();
  assert.equal((await claimWebsiteSeoRecoveryDispatch(f.state, { store: f.store })).changed, false);
  const expired = new Date(Date.parse(f.state.deadline) + 1);
  const status = websiteSeoRecoveryStatus(f.state, expired);
  assert.equal(status.outcome, "held-expired-unknown"); assert.equal(status.sourceReacquisitionPermitted, false);
  assert.equal((await readWebsiteSeoRecovery(f.parent.sessionId, f.store)).dispatch.status, "uncertain");
});

test("missing or forged budget counters are rejected before the real request wrapper invokes a provider", async () => {
  for (const malformed of [undefined, -1, NaN, Infinity, "0"]) {
    const f = await admitted();
    const claim = await claimWebsiteSeoRecoveryPhase(f.state, "analysis", "c".repeat(64), { store: f.store });
    const raw = f.store.records.get(f.state.key);
    raw.value.budget.paidCalls = malformed;
    let calls = 0;
    const request = budgetWebsiteSeoRecoveryRequest(claim.state, "analysis", async () => { calls++; }, { store: f.store });
    await assert.rejects(request("auditFinalReport", { max_tokens: 10, messages: [] }), /incompatible/);
    assert.equal(calls, 0);
  }
});

test("analysis and Council share one durable model budget and deadline, including uncertain calls", async () => {
  const f = await admitted();
  const claim = await claimWebsiteSeoRecoveryPhase(f.state, "analysis", "c".repeat(64), { store: f.store });
  let calls = 0;
  const request = budgetWebsiteSeoRecoveryRequest(claim.state, "analysis", async (_route, options) => {
    calls++; assert.ok(options.signal); assert.equal(options.maxRetries, 0); throw new Error("lost provider response");
  }, { store: f.store });
  await assert.rejects(request("auditFinalReport", { max_tokens: 100, messages: [{ role: "user", content: "original evidence" }] }), /lost provider/);
  const stored = await readWebsiteSeoRecovery(f.parent.sessionId, f.store);
  assert.equal(calls, 1); assert.equal(stored.budget.modelCalls, 1); assert.equal(stored.budget.paidCalls, 1);
  assert.equal(stored.budget.calls[0].status, "failed-or-uncertain"); assert.equal(stored.deadline, f.state.deadline);
  await assert.rejects(request("unapproved-model", { max_tokens: 100, messages: [] }), /budget exhausted/);
  assert.equal(calls, 1);
});

test("an already expired analysis cannot invoke a provider or renew its deadline", async () => {
  const f = await admitted();
  const claim = await claimWebsiteSeoRecoveryPhase(f.state, "analysis", "c".repeat(64), { store: f.store });
  const record = f.store.records.get(f.state.key);
  record.value.createdAt = new Date(Date.now() - WEBSITE_SEO_RECOVERY_POLICY.maxElapsedMs - 1000).toISOString();
  record.value.deadline = new Date(Date.parse(record.value.createdAt) + WEBSITE_SEO_RECOVERY_POLICY.maxElapsedMs).toISOString();
  let calls = 0;
  const request = budgetWebsiteSeoRecoveryRequest(claim.state, "analysis", async () => { calls++; }, { store: f.store });
  await assert.rejects(request("auditFinalReport", { max_tokens: 100, messages: [] }), /deadline exhausted/);
  assert.equal(calls, 0);
});

test("the immutable deadline aborts an actual queued source request before paid work begins", async () => {
  const { createAuditCapacityQueue } = await import("../services/shared/utils/auditCapacity.js");
  const f = await admitted();
  const claim = await claimWebsiteSeoRecoveryPhase(f.state, "analysis", "c".repeat(64), { store: f.store });
  const record = f.store.records.get(f.state.key);
  record.value.deadline = new Date(Date.now() + 35).toISOString();
  record.value.createdAt = new Date(Date.parse(record.value.deadline) - WEBSITE_SEO_RECOVERY_POLICY.maxElapsedMs).toISOString();
  const queue = createAuditCapacityQueue();
  let release;
  const blocked = queue(() => new Promise(resolve => { release = resolve; }));
  let providers = 0;
  const request = budgetWebsiteSeoRecoveryRequest(claim.state, "analysis", (_route, options) =>
    queue(() => { providers++; return "provider-result"; }, { signal: options.signal }), { store: f.store });
  const timer = setTimeout(() => release(), 80);
  await assert.rejects(request("auditFinalReport", { max_tokens: 100, messages: [] }), /timeout|aborted|deadline/i);
  assert.equal(providers, 0);
  await blocked;
  clearTimeout(timer);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(providers, 0);
  const stored = await readWebsiteSeoRecovery(f.parent.sessionId, f.store);
  assert.equal(stored.budget.modelCalls, 1);
  assert.equal(stored.budget.calls[0].status, "failed-or-uncertain");
});

test("the paid request cap is shared across source analysis and Council and survives restart", async () => {
  const f = await sourceFixture();
  const accepted = await acceptWebsiteSeoRecoverySource(f.state, f.callback, { store: f.store });
  const claim = await claimWebsiteSeoRecoveryPhase(accepted.state, "finalisation", accepted.state.source.reportDigest, { store: f.store });
  let providers = 0;
  const request = budgetWebsiteSeoRecoveryRequest(claim.state, "finalisation", async () => { providers++; return "result"; }, { store: f.store });
  for (let i = 0; i < WEBSITE_SEO_RECOVERY_POLICY.maxPaidCalls; i++) {
    await request("auditFinalReport", { max_tokens: 10, messages: [] });
  }
  const restored = await readWebsiteSeoRecovery(f.parent.sessionId, f.store);
  const again = budgetWebsiteSeoRecoveryRequest(restored, "finalisation", async () => { providers++; }, { store: f.store });
  await assert.rejects(again("auditFinalReport", { max_tokens: 10, messages: [] }), /budget exhausted/);
  assert.equal(providers, WEBSITE_SEO_RECOVERY_POLICY.maxPaidCalls);
});

test("real requester compatibility attempts each reserve paid capacity and stop before a denied POST", async () => {
  const f = await admitted();
  const claim = await claimWebsiteSeoRecoveryPhase(f.state, "analysis", "c".repeat(64), { store: f.store });
  const oldFetch = globalThis.fetch;
  const names = ["OPENROUTER_API_KEY", "OPENROUTER_API_BASE", "OPENROUTER_BASE_URL", "HEADROOM_ENABLED", "AUDIT_PAID_FINAL_MODEL"];
  const oldEnv = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.OPENROUTER_API_KEY = testCredential("openrouter");
  process.env.OPENROUTER_API_BASE = "https://openrouter.example/api/v1";
  delete process.env.OPENROUTER_BASE_URL;
  process.env.HEADROOM_ENABLED = "false";
  process.env.AUDIT_PAID_FINAL_MODEL = "test/paid-audit";
  let providers = 0;
  globalThis.fetch = async (_url, options) => {
    providers++;
    assert.equal(JSON.parse(options.body).max_completion_tokens, 100);
    return providers === 2 ? { ok: true, json: async () => ({ choices: [{ message: { content: "verified response" }, finish_reason: "stop" }] }) }
      : { ok: false, status: 404, text: async () => "No endpoints found that can handle requested parameters" };
  };
  try {
    const { resilientRequest } = await import("../services/shared/utils/ai-service.js");
    const actual = budgetWebsiteSeoRecoveryRequest(claim.state, "analysis", resilientRequest, { store: f.store });
    const options = { max_tokens: 100, messages: [{ role: "user", content: "exact source" }], response_format: { type: "json_object" } };
    assert.equal(await actual("auditFinalReport", options), "verified response");
    let stored = await readWebsiteSeoRecovery(f.parent.sessionId, f.store);
    assert.equal(stored.budget.routeCalls, 1); assert.equal(stored.budget.paidCalls, 2);
    assert.equal(stored.budget.requestedOutputTokens, 200);
    assert.deepEqual(stored.budget.calls.map(call => call.status), ["failed-or-uncertain", "returned"]);
    const remaining = budgetWebsiteSeoRecoveryRequest(claim.state, "analysis", async () => "reserved", { store: f.store });
    for (let i = 2; i < WEBSITE_SEO_RECOVERY_POLICY.maxPaidCalls - 1; i++) await remaining("auditFinalReport", options);
    await assert.rejects(actual("auditFinalReport", options), /budget exhausted/);
    stored = await readWebsiteSeoRecovery(f.parent.sessionId, f.store);
    assert.equal(stored.budget.paidCalls, WEBSITE_SEO_RECOVERY_POLICY.maxPaidCalls);
    assert.equal(providers, 3, "the denied compatibility attempt must never reach fetch");
  } finally {
    globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(oldEnv)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test("the exact SEO input and policy digest survive analysis job pruning without another request", async () => {
  const f = await sourceFixture();
  const restored = await readWebsiteSeoRecoveryAnalysis(f.state.seoSessionId, { store: f.store });
  assert.deepEqual(restored.analysis, f.analysis); assert.deepEqual(restored.input.payload, f.payload);
  const duplicate = await prepareWebsiteSeoRecoveryAnalysis(f.payload, { store: f.store, forensicDigest: f.forensicDigest });
  assert.equal(duplicate.changed, false); assert.deepEqual(duplicate.analysis, f.analysis);
  await assert.rejects(prepareWebsiteSeoRecoveryAnalysis(f.payload, { store: f.store, forensicDigest: "b".repeat(64) }), /inputs changed/);
  await assert.rejects(prepareWebsiteSeoRecoveryAnalysis({ ...f.payload, allRoutes: [{ route: "/different" }] },
    { store: f.store, forensicDigest: f.forensicDigest }), /inputs changed/);
});

test("only the genuine exact workflow and new source analysis can complete the linked source", async () => {
  const f = await sourceFixture();
  for (const patch of [ { displayTitle: "another source" }, { path: ".github/workflows/another.yml" },
    { event: "push" }, { headBranch: "untrusted" }, { headSha: "invalid" } ]) {
    await assert.rejects(acceptWebsiteSeoRecoverySource(f.state, { ...f.callback, workflow: { ...f.callback.workflow, ...patch } },
      { store: f.store }), /admitted real source workflow/);
  }
  await assert.rejects(acceptWebsiteSeoRecoverySource(f.state, { ...f.callback, report: { ...f.callback.report, analysis: {} } },
    { store: f.store }), /genuine completed SEO analysis/);
  await assert.rejects(acceptWebsiteSeoRecoverySource(f.state, { ...f.callback,
    coverage: { ...f.callback.coverage, generatedAt: "2026-02-30T00:00:00Z" } }, { store: f.store }), /observation time/);
  const accepted = await acceptWebsiteSeoRecoverySource(f.state, f.callback, { store: f.store });
  assert.equal(accepted.changed, true); assert.equal(accepted.state.source.status, "completed");
  assert.equal((await acceptWebsiteSeoRecoverySource(accepted.state, f.callback, { store: f.store })).changed, false);
});

test("source receipt survives a crash before parent projection and rejects contradictory callbacks", async () => {
  const f = await sourceFixture();
  const accepted = await acceptWebsiteSeoRecoverySource(f.state, f.callback, { store: f.store });
  // Simulate loss of every mutable child job and the successor stage update.
  const projection = websiteSeoRecoveryStageProjection(await readWebsiteSeoRecovery(f.parent.sessionId, f.store));
  assert.equal(projection.status, "completed"); assert.equal(projection.sessionId, f.state.seoSessionId);
  const raw = new Map(["report", "summary", "coverage"].map(name => [`${f.state.seoPrefix}/${name}.json`, f.callback[name]]));
  const stage = await loadVerifiedWebsiteSeoRecoverySource(accepted.state, { read: async ({ key }) => raw.get(key) });
  assert.equal(stage.status, "completed"); assert.equal(stage.reportJsonLoaded, true);
  assert.equal(evaluateWebsiteAuditStageHealth({ ...f.stageReports, seoAeoGeo: stage }).ok, true);
  await assert.rejects(acceptWebsiteSeoRecoverySource(accepted.state,
    { ...f.callback, result: { ...f.callback.result, status: "failed" } }, { store: f.store }), /cannot be replaced/);
  assert.equal((await loadVerifiedWebsiteSeoRecoverySource(accepted.state, { read: async ({ key }) => raw.get(key) })).status, "completed");
  raw.set(`${f.state.seoPrefix}/report.json`, { changed: true });
  await assert.rejects(loadVerifiedWebsiteSeoRecoverySource(accepted.state, { read: async ({ key }) => raw.get(key) }), /source changed/);
});

test("concurrent finalisation and manual retries can spend only the one linked Council allowance", async () => {
  const f = await sourceFixture();
  const accepted = await acceptWebsiteSeoRecoverySource(f.state, f.callback, { store: f.store });
  const claims = await Promise.all(Array.from({ length: 4 }, () => claimWebsiteSeoRecoveryPhase(accepted.state, "finalisation",
    accepted.state.source.reportDigest, { store: f.store })));
  assert.equal(claims.filter(x => x.changed).length, 1);
  const winner = claims.find(x => x.changed);
  await finishWebsiteSeoRecoveryPhase(winner.state, "finalisation", { result: { status: "failed" }, error: "Council incomplete" }, { store: f.store });
  const state = await readWebsiteSeoRecovery(f.parent.sessionId, f.store);
  assert.equal(state.finalisation.status, "failed");
  assert.equal((await claimWebsiteSeoRecoveryPhase(state, "finalisation", state.source.reportDigest, { store: f.store })).changed, false);
  assert.equal(state.deadline, f.state.deadline);
});

test("JSON and rendered HTML carry mixed observation dates, retain evidence, and cannot satisfy a fresh monthly run", async () => {
  const f = await sourceFixture();
  const accepted = await acceptWebsiteSeoRecoverySource(f.state, f.callback, { store: f.store });
  const provenance = websiteSeoRecoveryProvenance(accepted.state, f.snapshot);
  assert.equal(provenance.currentProductionAudit, false); assert.equal(provenance.originalOutcome, "failed");
  assert.notEqual(provenance.observations.digitalGrowth.observedAt, provenance.observations.seoAeoGeo.observedAt);
  const html = buildWebsiteAuditHtml({ websiteUrl: f.parent.websiteUrl, sessionId: f.state.sessionId,
    council: { synthesisState: "Incomplete" }, stageReports: f.stageReports, linkedRecovery: provenance });
  assert.ok(html.includes(f.parent.sessionId)); assert.ok(html.includes(provenance.observations.digitalGrowth.observedAt));
  assert.ok(html.includes(provenance.observations.seoAeoGeo.observedAt)); assert.match(html, /does not certify a new current-production audit/);
  const cleanup = await __websiteAuditPipelineTestHooks.cleanupWebsiteSources({ linkedRecovery: provenance, tempPrefix: "must-never-delete" });
  assert.equal(cleanup.retained, true); assert.deepEqual(cleanup.deleted, []);
  assert.equal(isVerifiedMonthlyCompletion("website", { status: "completed", linkedRecovery: provenance }), false);
});

test("workflow callback credentials cannot authorise a new paid SEO source capture", async () => {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.aimsAuth = { strategy: "audit-callback-bearer" }; next(); });
  app.use("/audits/website", websiteRoutes);
  const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/audits/website/jobs/original/seo-recovery`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    assert.equal(response.status, 403); assert.equal((await response.json()).error, "seo-source-recovery-requires-suite-bearer");
  } finally { await new Promise(resolve => server.close(resolve)); }
});
