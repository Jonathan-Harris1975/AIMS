import test from "node:test";
import assert from "node:assert/strict";
import { CONTENT_FINALISATION_POLICY, makeContentSourceSnapshot, contentFinalisationKeys, persistContentSourceSnapshot,
  loadContentSourceSnapshot, claimContentFinalisation, updateContentFinalisation, budgetContentCouncilRequest } from "../audits/utils/contentMasterCheckpoint.js";
import { CONTENT_MASTER_COUNCIL_MEMBERS } from "../audits/utils/contentMasterCouncil.js";
import { __contentMasterPipelineTestHooks } from "../audits/utils/contentMasterPipeline.js";
import { readCompleteMonthlyReport, inspectContentFinalisation } from "../audits/utils/monthlyAuditRecoveryAdapters.js";
import { normaliseMonthlyGrowthEvidence } from "../services/podcast-growth/monthlyEvidence.js";
import { buildMonthlyMediaEvidence } from "../audits/utils/contentMasterMediaEvidence.js";
import { testCredential } from "./helpers/testCredentials.js";

process.env.R2_BUCKET_AUDITS = "audits";

function fixture() {
  const objects = new Map();
  let revision = 0;
  const store = {
    async read(key) { return objects.has(key) ? structuredClone(objects.get(key)) : null; },
    async write(key, value, etag) {
      if (objects.has(key) ? objects.get(key).etag !== etag : etag !== undefined) return false;
      objects.set(key, { value: structuredClone(value), etag: String(++revision) });
      return true;
    },
  };
  const sourceSessions = {};
  const sources = {};
  for (const name of ["onBrand", "socialPerformance", "newsletter", "podcastEpisode", "podcastTranscript", "brandSocialCouncil"]) {
    sourceSessions[name] = `original-${name}`;
    const key = `audits/${name}/2026-12/original-${name}/report.json`;
    const report = { sessionId: sourceSessions[name], findings: [] };
    objects.set(key, { value: report, etag: String(++revision) });
    sources[name] = { latest: { sessionId: sourceSessions[name], reportJsonUrl: `r2://audits/${key}` }, report, status: "complete", errors: [] };
  }
  sources.publishedContent = { status: "partial", report: { items: [], limitations: ["No pages in the inspected sample"] } };
  const capturedAt = new Date().toISOString();
  const snapshot = makeContentSourceSnapshot({ sessionId: "content-original", auditMonth: "2026-12", sources, sourceSessions,
    podcastGrowth: normaliseMonthlyGrowthEvidence(), visualQuality: { video: { status: "unavailable" }, artwork: { status: "unavailable" } },
    mediaEvidence: buildMonthlyMediaEvidence({ podcastGrowth: normaliseMonthlyGrowthEvidence(), visualQuality: {} }), generatedAt: capturedAt, capturedAt });
  const reads = [];
  const read = async ({ key }) => {
    reads.push(key);
    if (!objects.has(key)) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    return structuredClone(objects.get(key).value);
  };
  return { objects, store, snapshot, read, reads };
}

function report() {
  return { synthesisState: "Complete", executiveSummary: "The retained source samples have explicit limitations", councilVerdict: { overallDiagnosis: "No additional defect established" },
    scorecard: Object.fromEntries(["overallContentQuality", "zernioSocial", "blotatoShorts", "ebookConversion", "hashtagStrategy", "weeklyBlog",
      "blogSocial", "podcastTranscript", "podcastKeywords", "newsletter", "newsletterImageBrandFit", "crossChannelCoherence", "councilConfidence"]
      .map(key => [key, { score: null, basis: "No independent observation for a numeric score" }])),
    laneFindings: Object.fromEntries(["zernioSocial", "blotatoShorts", "ebookPosts", "hashtagStrategy", "weeklyBlog", "blogSocial",
      "podcastTranscript", "podcastKeywords", "newsletter"].map(key => [key, []])),
    crossChannelFindings: [], retryAndQuarantinePolicy: { maxTotalAttempts: 5, rules: [] }, modelRoutingRecommendations: [], ramsUpdateContract: {},
    masterIssueLedger: [], topActions: [], definitionOfDone: ["Verify source identities against the retained session references"],
    councilRecord: { seats: CONTENT_MASTER_COUNCIL_MEMBERS.map(({ seat, role }) =>
      ({ seat, role, evidenceStatus: "unverified", evidenceRefs: [], reviewNote: `Seat ${seat} lacks the independent observations required for scoring` })) } };
}

function ioFixture(f, invalid = false) {
  const calls = [];
  const dispatches = [];
  const write = async (key, value) => {
    f.objects.set(key, { value: structuredClone(value), etag: `report-${key}` });
    return { key, url: `r2://audits/${key}` };
  };
  const io = {
    request: async (_route, options) => {
      calls.push(options.section);
      if (options.section === "audit-council-red-team-content") return { content: JSON.stringify({ verdict: "pass", reason: "Explicit source limitations are retained", approvedFindingIds: [] }) };
      if (options.section.startsWith("monthly-evidence-")) return { content: JSON.stringify({ summary: "Source inspected", findings: [], limitations: [] }) };
      const value = report();
      if (invalid && options.section.includes("remediation")) value.definitionOfDone = [];
      return JSON.stringify(value);
    },
    renderPdf: async () => Buffer.from("isolated PDF fixture"),
    publishBuffer: ({ key, body }) => write(key, [...body]),
    publishText: ({ key, text }) => write(key, text),
    publishJson: ({ key, payload, ifMatch, ifNoneMatch }) => {
      if ((ifMatch && f.objects.get(key)?.etag !== ifMatch) || (ifNoneMatch === "*" && f.objects.has(key))) throw new Error("conditional-write-conflict");
      return write(key, payload);
    },
    publishLatest: ({ payload, ifMatch, ifNoneMatch }) => {
      const key = "audits/content-master/latest.json";
      if ((ifMatch && f.objects.get(key)?.etag !== ifMatch) || (ifNoneMatch === "*" && f.objects.has(key))) throw new Error("conditional-latest-conflict");
      return write(key, payload);
    },
    read: f.read,
    readArtifact: async key => Buffer.from(f.objects.get(key).value),
    head: async key => f.objects.has(key) ? { bytes: JSON.stringify(f.objects.get(key).value).length,
      url: `r2://audits/${key}`, etag: f.objects.get(key).etag } : null,
    dispatch: async ({ sessionId, auditJsonKey }) => {
      dispatches.push({ sessionId, auditJsonKey });
      return { ok: true, status: "awaiting-remediation", pipeline: "content", runId: "rams-original", auditJsonKey };
    },
  };
  return { io, calls, dispatches };
}

test("snapshot recovery reads original keys and rejects changed, missing, stale or incompatible evidence", async () => {
  const f = fixture();
  await persistContentSourceSnapshot(f.snapshot, f.store);
  f.objects.set("audits/on-brand/latest.json", { value: { sessionId: "new-unrelated-session" }, etag: "new" });
  assert.equal((await loadContentSourceSnapshot("content-original", "2026-12", f)).digest, f.snapshot.digest);
  assert.ok(f.reads.every(key => !key.endsWith("/latest.json")));
  const key = f.snapshot.references[0].key;
  const original = f.objects.get(key);
  f.objects.set(key, { value: { ...original.value, altered: true }, etag: "altered" });
  await assert.rejects(loadContentSourceSnapshot("content-original", "2026-12", f), /source changed/);
  f.objects.delete(key);
  await assert.rejects(loadContentSourceSnapshot("content-original", "2026-12", f), /missing/);
  f.objects.set(key, original);
  await assert.rejects(loadContentSourceSnapshot("content-original", "2026-12", { ...f,
    now: new Date(Date.parse(f.snapshot.capturedAt) + CONTENT_FINALISATION_POLICY.maxSourceAgeMs + 1) }), /freshness allowance/);
  const snapshotKey = contentFinalisationKeys("content-original", "2026-12").snapshot;
  f.objects.get(snapshotKey).value.validationPolicy = "obsolete-policy";
  await assert.rejects(loadContentSourceSnapshot("content-original", "2026-12", f), /policy or digest mismatch/);
});

test("concurrent claims and restart preserve one recovery allowance and fence the previous worker", async () => {
  const f = fixture();
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const claims = await Promise.all([claimContentFinalisation(f.snapshot, f), claimContentFinalisation(f.snapshot, f)]);
  assert.equal(claims.filter(value => value.claimed).length, 1);
  const initial = claims.find(value => value.claimed);
  await updateContentFinalisation(initial, state => { state.attempts.at(-1).status = "incomplete"; return state; });
  const recovery = await claimContentFinalisation(f.snapshot, { ...f, recovery: true });
  assert.equal(recovery.claimed, true);
  await assert.rejects(updateContentFinalisation(initial, state => state), /no longer owned/);
  await updateContentFinalisation(recovery, state => { state.attempts.at(-1).status = "failed"; return state; });
  assert.equal((await claimContentFinalisation(f.snapshot, { ...f, recovery: true })).reason, "finalisation-recovery-allowance-exhausted");
  assert.equal((await f.store.read(recovery.key)).value.attempts.length, 2);
});

test("model cost allowance is durably reserved before calls and cannot be renewed by an uncertain response", async () => {
  const f = fixture();
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const claim = await claimContentFinalisation(f.snapshot, f);
  let calls = 0;
  const request = budgetContentCouncilRequest(claim, async () => {
    calls++;
    const state = (await f.store.read(claim.key)).value;
    assert.equal(state.attempts[0].calls.at(-1).status, "reserved");
    throw new Error("response lost");
  });
  for (let i = 0; i < 9; i++) await assert.rejects(request("auditFinalReport", { max_tokens: 10000, messages: [], section: "test" }), /response lost/);
  await assert.rejects(request("auditFinalReport", { max_tokens: 10000, messages: [], section: "test" }), /budget exhausted/);
  assert.equal(calls, 9);
  assert.equal((await f.store.read(claim.key)).value.attempts[0].requestedOutputTokens, 90000);
});

test("Content actual provider POSTs reserve every compatibility attempt and stop before exceeding the durable token budget", async () => {
  const f = fixture();
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const claim = await claimContentFinalisation(f.snapshot, f);
  const originalDeadline = claim.state.attempts[0].deadline;
  const oldFetch = globalThis.fetch;
  const names = ["OPENROUTER_API_KEY", "OPENROUTER_API_BASE", "OPENROUTER_BASE_URL", "HEADROOM_ENABLED", "AUDIT_PAID_FINAL_MODEL"];
  const oldEnv = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.OPENROUTER_API_KEY = testCredential("openrouter");
  process.env.OPENROUTER_API_BASE = "https://openrouter.example/api/v1";
  delete process.env.OPENROUTER_BASE_URL;
  process.env.HEADROOM_ENABLED = "false";
  process.env.AUDIT_PAID_FINAL_MODEL = "test/content-final";
  let posts = 0;
  globalThis.fetch = async (_url, options) => {
    posts++;
    const attempt = (await f.store.read(claim.key)).value.attempts[0];
    assert.equal(attempt.calls.at(-1).status, "reserved");
    assert.equal(JSON.parse(options.body).max_completion_tokens, 10000);
    return [1, 9].includes(posts) ? { ok: false, status: 404, text: async () => "No endpoints found that can handle requested parameters" }
      : { ok: true, json: async () => ({ choices: [{ message: { content: "verified response" }, finish_reason: "stop" }] }) };
  };
  try {
    const { resilientRequest } = await import("../services/shared/utils/ai-service.js");
    const request = budgetContentCouncilRequest(claim, resilientRequest);
    const options = { max_tokens: 10000, messages: [{ role: "user", content: "original source evidence" }], response_format: { type: "json_object" } };
    assert.equal(await request("auditFinalReport", options), "verified response");
    let attempt = (await f.store.read(claim.key)).value.attempts[0];
    assert.equal(attempt.modelCalls, 2); assert.equal(attempt.routeCalls, 1);
    assert.equal(attempt.requestedOutputTokens, 20000);
    assert.equal(attempt.inputCharacters, 2 * JSON.stringify(options.messages).length);
    for (let i = 2; i < 8; i++) await request("auditFinalReport", options);
    await assert.rejects(request("auditFinalReport", options), /budget exhausted/);
    attempt = (await f.store.read(claim.key)).value.attempts[0];
    assert.equal(posts, 9, "a denied compatibility POST must never reach the provider");
    assert.equal(attempt.requestedOutputTokens, CONTENT_FINALISATION_POLICY.maxRequestedOutputTokens);
    assert.equal(attempt.modelCalls, 9); assert.equal(attempt.routeCalls, 8);
    assert.equal(attempt.calls.at(-1).status, "failed-or-uncertain");
    assert.equal(attempt.deadline, originalDeadline);
    assert.equal((await f.store.read(claim.key)).value.attempts.length, 1);
  } finally {
    globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(oldEnv)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test("legacy or inconsistent Content accounting cannot authorise another model request", async () => {
  for (const corrupt of [
    attempt => { delete attempt.providerAccounting; },
    attempt => { delete attempt.routeCalls; },
    attempt => { attempt.requestedOutputTokens--; },
    attempt => { attempt.calls[0].requestId = "unbound-request"; },
  ]) {
    const f = fixture();
    await persistContentSourceSnapshot(f.snapshot, f.store);
    const claim = await claimContentFinalisation(f.snapshot, f);
    await budgetContentCouncilRequest(claim, async () => "retained result")("auditFinalReport", { max_tokens: 100, messages: [] });
    const before = f.objects.get(claim.key);
    corrupt(before.value.attempts[0]);
    const held = structuredClone(before);
    let requests = 0;
    const request = budgetContentCouncilRequest(claim, async () => { requests++; return "must not start"; });
    await assert.rejects(request("auditFinalReport", { max_tokens: 100, messages: [] }), /accounting|incompatible/);
    assert.equal(requests, 0);
    assert.deepEqual(f.objects.get(claim.key), held, "incompatible accounting must not be reset or repaired into another allowance");
  }
});

test("invalid remediation preserves valid sections; recovery uses exact inputs and produces one coherent handoff", async () => {
  const f = fixture();
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const initial = await claimContentFinalisation(f.snapshot, f);
  const first = ioFixture(f, true);
  const incomplete = await __contentMasterPipelineTestHooks.finaliseContentSnapshot(f.snapshot, initial, first.io);
  assert.equal(incomplete.synthesisState, "Incomplete");
  assert.equal(first.calls.filter(name => name.includes("remediation")).length, 2);
  assert.equal(first.dispatches.length, 0);
  const partial = (await f.store.read(initial.key)).value;
  assert.ok(partial.sections.councilRecord);
  assert.ok(partial.sections.executiveSummary);
  assert.equal(partial.sections.definitionOfDone, undefined);
  const snapshot = await loadContentSourceSnapshot("content-original", "2026-12", f);
  const recovery = await claimContentFinalisation(snapshot, { ...f, recovery: true });
  const second = ioFixture(f);
  const result = await __contentMasterPipelineTestHooks.finaliseContentSnapshot(snapshot, recovery, second.io);
  assert.equal(result.ok, true);
  assert.deepEqual(second.calls, ["content-master-editorial-board-remediation", "audit-council-red-team-content"]);
  assert.equal(second.dispatches.length, 1);
  assert.ok(result.reportUrl.includes("/finalisation-1/content-audit.pdf"));
  const prefix = contentFinalisationKeys("content-original", "2026-12").prefix;
  assert.equal(f.objects.get(`${prefix}/history/content-audit-initial.json`).value.council.synthesisState, "Incomplete");
  const saved = await readCompleteMonthlyReport("aims", "content-original", "2026-12", { read: f.read, head: second.io.head, readArtifact: second.io.readArtifact });
  assert.equal(saved.report.council.synthesisState, "Complete");
  assert.equal(saved.report.sourceCheckpoint.digest, snapshot.digest);
  assert.equal((await claimContentFinalisation(snapshot, { ...f, recovery: true })).reason, "handoff-already-recorded");
  f.objects.get(saved.keys.html).value += "changed report body";
  await assert.rejects(readCompleteMonthlyReport("aims", "content-original", "2026-12", {
    read: f.read, head: second.io.head, readArtifact: second.io.readArtifact,
  }), /digest mismatch/);
});

test("sealed Comms Hub advisory never reaches Council inputs and reaches RAMS only as future guidance", async () => {
  const f = fixture();
  const runId = "hkr_" + "a".repeat(26);
  const advisory = { schemaVersion: "comms-ops-advisory/v1", runId, observedAt: f.snapshot.capturedAt,
    signals: ["cost_coverage_gap"] };
  const snapshot = makeContentSourceSnapshot({ ...f.snapshot, commsAdvisory: advisory });
  await persistContentSourceSnapshot(snapshot, f.store);
  const loaded = await loadContentSourceSnapshot("content-original", "2026-12", f);
  assert.equal(loaded.digest, snapshot.digest);
  assert.deepEqual(loaded.commsAdvisory, advisory);
  assert.notEqual(loaded.digest, f.snapshot.digest);
  const claim = await claimContentFinalisation(loaded, f);
  const runner = ioFixture(f);
  const model = runner.io.request;
  runner.io.request = async (route, options) => {
    assert.doesNotMatch(JSON.stringify(options.messages), new RegExp(runId));
    return model(route, options);
  };
  await __contentMasterPipelineTestHooks.finaliseContentSnapshot(loaded, claim, runner.io);
  assert.equal(runner.dispatches.length, 1);
  const delivered = await f.read({ key: runner.dispatches[0].auditJsonKey });
  assert.equal(delivered.council.masterIssueLedger.length, 1);
  const [finding] = delivered.council.masterIssueLedger;
  assert.equal(finding.classification, "future_guidance");
  assert.deepEqual(finding.affectedPaths, []);
  assert.equal(finding.allowedFixClass, "");
  assert.equal((await f.store.read(claim.key)).value.council.masterIssueLedger.length, 0);
  const snapshotKey = contentFinalisationKeys("content-original", "2026-12").snapshot;
  f.objects.get(snapshotKey).value.commsAdvisory.signals[0] = "provider_degradation";
  await assert.rejects(loadContentSourceSnapshot("content-original", "2026-12", f), /digest mismatch/);
});

test("sealed commercial coverage reaches the private report without financial detail or model input", async () => {
  const f = fixture();
  const at = new Date(f.snapshot.capturedAt);
  const month = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const commercialEvidence = { schemaVersion: "content-commercial-evidence/v1", month, status: "partial",
    sourceCoverage: { kdpEarned: "complete", kdpPaid: "unavailable", affiliateActions: "unavailable",
      affiliatePaid: "unavailable", costs: "unavailable", discovery: "unavailable" },
    rawFinancialMarker: "commercial-private-source-ref", surplusMinor: 987654 };
  const snapshot = makeContentSourceSnapshot({ ...f.snapshot, commercialEvidence });
  assert.notEqual(snapshot.digest, f.snapshot.digest);
  assert.doesNotMatch(JSON.stringify(snapshot), /commercial-private-source-ref|987654/);
  await persistContentSourceSnapshot(snapshot, f.store);
  const loaded = await loadContentSourceSnapshot("content-original", "2026-12", f);
  assert.deepEqual(loaded.commercialEvidence, snapshot.commercialEvidence);
  assert.equal(loaded.digest, snapshot.digest);
  assert.equal(f.reads.some(key => key.includes("commercial-intelligence")), false);
  const claim = await claimContentFinalisation(loaded, f);
  const runner = ioFixture(f);
  const model = runner.io.request;
  runner.io.request = async (route, options) => {
    assert.doesNotMatch(JSON.stringify(options.messages), /sourceCoverage|content-commercial-evidence/);
    return model(route, options);
  };
  await __contentMasterPipelineTestHooks.finaliseContentSnapshot(loaded, claim, runner.io);
  const delivered = await f.read({ key: runner.dispatches[0].auditJsonKey });
  assert.deepEqual(delivered.commercialEvidence, loaded.commercialEvidence);
  assert.equal(delivered.council.masterIssueLedger.length, 0);
  assert.match(f.objects.get(delivered.reportSet.html.key).value, /Reviewed monthly commercial evidence/);
  assert.doesNotMatch(JSON.stringify(delivered), /commercial-private-source-ref|987654/);
});

test("a later independent validation hold preserves all validated sections for bounded verification-only recovery", async () => {
  const f = fixture();
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const initial = await claimContentFinalisation(f.snapshot, f);
  const first = ioFixture(f);
  const request = first.io.request;
  first.io.request = async (route, options) => options.section === "audit-council-red-team-content" ?
    { content: JSON.stringify({ verdict: "hold", reason: "Independent review is temporarily incomplete", approvedFindingIds: [] }) } : request(route, options);
  const incomplete = await __contentMasterPipelineTestHooks.finaliseContentSnapshot(f.snapshot, initial, first.io);
  assert.equal(incomplete.synthesisState, "Incomplete");
  assert.equal(first.dispatches.length, 0);
  const recovery = await claimContentFinalisation(f.snapshot, { ...f, recovery: true });
  const second = ioFixture(f);
  await __contentMasterPipelineTestHooks.finaliseContentSnapshot(f.snapshot, recovery, second.io);
  assert.deepEqual(second.calls, ["audit-council-red-team-content"]);
  assert.equal(second.dispatches.length, 1);
});

test("crash after report persistence reuses the verified Council without another model call", async () => {
  const f = fixture();
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const initial = await claimContentFinalisation(f.snapshot, f);
  const first = ioFixture(f);
  first.io.head = async () => { throw new Error("readback response lost"); };
  await assert.rejects(__contentMasterPipelineTestHooks.finaliseContentSnapshot(f.snapshot, initial, first.io), /readback response lost/);
  assert.equal(first.dispatches.length, 0);
  const recovery = await claimContentFinalisation(f.snapshot, { ...f, recovery: true });
  const second = ioFixture(f);
  await __contentMasterPipelineTestHooks.finaliseContentSnapshot(f.snapshot, recovery, second.io);
  assert.equal(second.calls.length, 0);
  assert.equal(second.dispatches.length, 1);
});

test("historical incomplete report without an exact source snapshot is held without any reacquisition", async () => {
  const f = fixture();
  const operation = await inspectContentFinalisation("content-original", "2026-12", {
    store: f.store, read: async () => ({ sourceRefresh: { freshnessLocked: true }, council: { synthesisState: "Incomplete" } }),
    load: async () => { throw new Error("must not substitute a current source bundle"); },
  });
  assert.equal(operation, "hold-content-exact-input-snapshot-unavailable");
});

test("a delayed original latest write cannot replace the coherent recovered pointer after ownership expires", async () => {
  const f = fixture();
  f.objects.set("audits/content-master/latest.json", { value: { sessionId: "older-report", reportUrl: "r2://audits/older.pdf" }, etag: "older-pointer-version" });
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const initial = await claimContentFinalisation(f.snapshot, f);
  const first = ioFixture(f, true);
  const writeLatest = first.io.publishLatest;
  let release, reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  first.io.publishLatest = async input => { reached(); await gate; return writeLatest(input); };
  const original = __contentMasterPipelineTestHooks.finaliseContentSnapshot(f.snapshot, initial, first.io);
  const rejected = assert.rejects(original, /conditional-latest-conflict/);
  await waiting;
  await updateContentFinalisation(initial, state => { state.attempts.at(-1).deadline = new Date(Date.now() - 1).toISOString(); return state; });
  const recovery = await claimContentFinalisation(f.snapshot, { ...f, recovery: true });
  assert.equal(recovery.claimed, true);
  const second = ioFixture(f);
  const result = await __contentMasterPipelineTestHooks.finaliseContentSnapshot(f.snapshot, recovery, second.io);
  assert.equal(result.ok, true);
  release();
  await rejected;
  const latest = f.objects.get("audits/content-master/latest.json").value;
  assert.ok(latest.reportUrl.endsWith("/finalisation-1/content-audit.pdf"));
  assert.equal(latest.synthesisState, "Complete");
  assert.equal(second.dispatches.length, 1);
});

test("source-snapshot interruption before the first Council claim resumes exact inputs with one persistent recovery allowance", async () => {
  for (const absentState of [false, true]) {
    const f = fixture();
    await persistContentSourceSnapshot(f.snapshot, f.store);
    const keys = contentFinalisationKeys(f.snapshot.sessionId, f.snapshot.auditMonth);
    if (absentState) f.objects.delete(keys.state);
    assert.equal(await inspectContentFinalisation(f.snapshot.sessionId, f.snapshot.auditMonth, f), "resume-content-finalisation");
    const exact = await loadContentSourceSnapshot(f.snapshot.sessionId, f.snapshot.auditMonth, f);
    await persistContentSourceSnapshot(exact, f.store);
    const claim = await claimContentFinalisation(exact, { ...f, recovery: true });
    assert.equal(claim.claimed, true);
    const runner = ioFixture(f);
    const result = await __contentMasterPipelineTestHooks.finaliseContentSnapshot(exact, claim, runner.io);
    assert.equal(result.synthesisState, "Complete");
    assert.equal(runner.calls.filter(name => name.startsWith("monthly-evidence-")).length, 7);
    assert.equal(runner.calls.filter(name => name === "content-master-editorial-board-editorial").length, 1);
    assert.equal(runner.dispatches.length, 1);
    const saved = (await f.store.read(keys.state)).value;
    assert.equal(saved.attempts.length, 1);
    assert.equal(saved.attempts[0].kind, "recovery");
    assert.equal((await claimContentFinalisation(exact, { ...f, recovery: true })).claimed, false);
  }
});

test("whole-attempt deadline aborts an actual queued Council request before any provider work starts", async () => {
  const { createAuditCapacityQueue } = await import("../services/shared/utils/auditCapacity.js");
  const f = fixture();
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const claim = await claimContentFinalisation(f.snapshot, f);
  await updateContentFinalisation(claim, state => { state.attempts[0].deadline = new Date(Date.now() + 35).toISOString(); return state; });
  const queue = createAuditCapacityQueue();
  let release;
  const blocked = queue(() => new Promise(resolve => { release = resolve; }));
  let providers = 0;
  const request = budgetContentCouncilRequest(claim, async (_route, options) => queue(() => { providers++; return "provider-result"; }, { signal: options.signal }));
  const timer = setTimeout(() => release(), 80); // Keeps this isolated queue alive while its reserved request expires.
  await assert.rejects(request("auditFinalReport", { max_tokens: 100, messages: [], section: "queued" }), /timeout|aborted|deadline/i);
  assert.equal(providers, 0);
  await blocked;
  clearTimeout(timer);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(providers, 0);
  const state = (await f.store.read(claim.key)).value;
  assert.equal(state.attempts[0].modelCalls, 1);
  assert.equal(state.attempts[0].calls[0].status, "failed-or-uncertain");
});

test("a measured appendix brief reaches only the existing remediation call without changing review counts", async () => {
  const f = fixture();
  const original = { ...f.snapshot, priorActionableEvidence: null, podcastGrowth: { ...f.snapshot.podcastGrowth, intelligence: {
    ...f.snapshot.podcastGrowth.intelligence, observedAt: f.snapshot.capturedAt,
    feedQuality: { ...f.snapshot.podcastGrowth.intelligence.feedQuality, status: "observed", wholeOwnFeed: true, sampleCapped: false,
      sampledEpisodes: 30, duplicateLinkGroups: 2 },
  } } };
  f.snapshot = makeContentSourceSnapshot(original);
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const claim = await claimContentFinalisation(f.snapshot, f);
  const { io, calls } = ioFixture(f);
  const request = io.request;
  const received = [];
  io.request = (route, options) => {
    received.push({ section: options.section, withBrief: options.messages.some(message => message.content?.includes("Advisory measurements only")) });
    assert.equal(Object.hasOwn(options, "actionableBaseMessages"), false);
    return request(route, options);
  };
  const result = await __contentMasterPipelineTestHooks.finaliseContentSnapshot(f.snapshot, claim, io);
  assert.equal(result.synthesisState, "Complete");
  assert.deepEqual(received.filter(x => x.withBrief).map(x => x.section), ["content-master-editorial-board-remediation"]);
  assert.equal(calls.filter(x => x.startsWith("monthly-evidence-")).length, Object.keys(f.snapshot.sources).length);
  const key = contentFinalisationKeys(f.snapshot.sessionId, f.snapshot.auditMonth).prefix + "/content-audit.json";
  assert.equal(f.objects.get(key).value.actionableEvidence.observations[0].value, 2);
});

test("advisory context is dropped before provider reservation near the existing input ceiling", async () => {
  const f = fixture();
  await persistContentSourceSnapshot(f.snapshot, f.store);
  const claim = await claimContentFinalisation(f.snapshot, f);
  const request = budgetContentCouncilRequest(claim, async (_route, options) => options.messages);
  const long = [{ role: "user", content: "x".repeat(CONTENT_FINALISATION_POLICY.maxInputCharacters - 13000) }];
  await request("auditFinalReport", { max_tokens: 1, section: "fixture", messages: long });
  const brief = [{ role: "user", content: "Existing evidence followed by the optional data" }];
  const base = [{ role: "user", content: "Existing evidence" }];
  const actual = await request("auditFinalReport", { max_tokens: 1, section: "fixture", messages: brief, actionableBaseMessages: base });
  assert.deepEqual(actual, base);
});
