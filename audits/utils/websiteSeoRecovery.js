import crypto from "node:crypto";
import { getObjectAsTextWithMetadata, putPrivateJson } from "../../services/shared/utils/r2-client.js";
import { auditKeyFromPublicUrl, readAuditJson } from "./publishAuditArtifacts.js";
import { publicationTimestampMs } from "../../services/social/publishingSlo.js";

// A single, narrower source recovery authorised by the linked-recovery policy.
// It never creates or resets a monthly full-source attempt. The same allowance
// covers the new SEO analysis and the existing Website Council, across restarts.
export const WEBSITE_SEO_RECOVERY_POLICY = Object.freeze({
  version: "website-seo-recovery/v1", maxSourceAttempts: 1, maxSourceAgeMs: 14 * 86400000,
  maxElapsedMs: 75 * 60000, maxModelCalls: 64, maxPaidCalls: 20,
  maxRequestedOutputTokens: 240000, maxInputCharacters: 3000000,
});
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const websiteRecoveryDigest = value => crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const missing = error => error?.$metadata?.httpStatusCode === 404 || ["NoSuchKey", "NotFound"].includes(error?.name || error?.code);
const conflict = error => [409, 412].includes(error?.$metadata?.httpStatusCode);
const fail = message => Object.assign(new Error(message), { status: 409, code: "WEBSITE_SEO_RECOVERY_HELD" });
export const websiteSeoRecoveryStore = {
  async read(key) {
    try {
      const item = await getObjectAsTextWithMetadata("audits", key);
      if (!item.eTag) throw fail("Website recovery object has no conditional-write identity");
      return { value: JSON.parse(item.text), etag: item.eTag };
    } catch (error) { if (missing(error)) return null; throw error; }
  },
  async write(key, value, etag) {
    try { await putPrivateJson("audits", key, value, etag ? { ifMatch: etag } : { ifNoneMatch: "*" }); return true; }
    catch (error) { if (conflict(error)) return false; throw error; }
  },
};

export function websiteSeoRecoveryIds(rootSessionId) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(rootSessionId || "") || rootSessionId.includes("seo-recovery-")) {
    throw fail("A linked SEO recovery must be anchored to an original Website session");
  }
  const sessionId = `AUD-WEBSITE-seo-recovery-${websiteRecoveryDigest(rootSessionId).slice(0, 20)}`;
  const prefix = `audits/_recovery/website-seo/${rootSessionId}`;
  return { rootSessionId, sessionId, seoSessionId: `AUD-SEO-AEO-GEO-${sessionId}-seo-aeo-geo`,
    key: `${prefix}/state.json`, snapshotKey: `${prefix}/source-snapshot.json`,
    indexKey: `audits/_recovery/website-seo/by-successor/${sessionId}.json`,
    seoPrefix: `audits/_tmp/website/${sessionId}/seo-aeo-geo` };
}

export function makeWebsiteSeoRecoverySnapshot({ parent, report, stageReports, references, expectedReportDigest,
  now = new Date() }) {
  const ids = websiteSeoRecoveryIds(parent?.sessionId);
  if (parent.status !== "failed" || parent.linkedRecovery || parent.ramsDispatch?.runId ||
      parent.websiteUrl !== "https://jonathan-harris.online" || report.schemaVersion !== "website-audit-report/v2" ||
      report.sessionId !== parent.sessionId || report.websiteUrl !== parent.websiteUrl || report.reportStatus !== "incomplete" ||
      websiteRecoveryDigest(report) !== expectedReportDigest || parent.stages?.seoAeoGeo?.status !== "failed") {
    throw fail("SEO recovery requires the exact retained failed original Website report and no accepted RAMS handoff");
  }
  const observations = {};
  for (const name of ["digitalGrowth", "mobileUx"]) {
    const stage = stageReports?.[name];
    const observedAt = stage?.generatedAt || parent.stages?.[name]?.finishedAt;
    const age = now.getTime() - publicationTimestampMs(observedAt);
    if (stage?.status !== "completed" || stage.sessionId !== parent.stages?.[name]?.sessionId ||
        !stage.requiredArtifactSetReady || !Number.isFinite(age) || age < 0 || age > WEBSITE_SEO_RECOVERY_POLICY.maxSourceAgeMs) {
      throw fail(`Retained ${name} evidence is missing, mismatched or outside the linked recovery's 14-day allowance`);
    }
    const artefacts = name === "digitalGrowth" ? ["reportJson", "summary", "evidence"] : ["reportJson", "summary", "coverage", "evidence", "execution", "preflight"];
    if (stage.reportPrefix !== parent.stages[name].reportPrefix || artefacts.some(artefact => {
      const load = stage.artifactLoadDiagnostics?.artefacts?.[artefact];
      const expected = `${parent.stages[name].reportPrefix}/${artefact === "reportJson" ? "report" : artefact}.json`;
      return load?.loaded !== true || auditKeyFromPublicUrl(load.loadedFrom) !== expected;
    })) throw fail(`Retained ${name} was not loaded from its exact original source keys`);
    observations[name] = { sessionId: stage.sessionId, observedAt, mode: "retained-original-observation",
      reportKey: parent.stages[name].reportPrefix + "/report.json" };
  }
  const expectedKeys = websiteSeoRecoveryReferenceKeys(parent);
  if (!Array.isArray(references) || references.length !== expectedKeys.length || new Set(references.map(ref => ref.key)).size !== expectedKeys.length ||
      expectedKeys.some(key => !references.some(ref => ref.key === key)) || references.some(ref =>
    !ref.key?.startsWith("audits/") || ref.key.includes("..") || ref.key.endsWith("/latest.json") || !/^[a-f0-9]{64}$/.test(ref.digest))) {
    throw fail("Linked recovery requires exact original report and required source artefact digests");
  }
  const retainedStages = structuredClone(stageReports);
  for (const stage of Object.values(retainedStages)) {
    if (stage.artifactLoadDiagnostics) delete stage.artifactLoadDiagnostics.readinessWait;
  }
  const body = { schemaVersion: "website-seo-recovery-snapshot/v1", policy: WEBSITE_SEO_RECOVERY_POLICY, ...ids,
    capturedAt: now.toISOString(), websiteUrl: parent.websiteUrl, workflowRef: String(process.env.AUDIT_WEBSITE_REPO_REF || "main").trim(),
    originalParent: parent, originalReportDigest: expectedReportDigest,
    references, retainedStages, observations,
    limitation: "The original SEO analysis request and compatible checkpoint are unavailable; only SEO is observed again. Retained observations are not current-production measurements." };
  return { ...body, digest: websiteRecoveryDigest(body) };
}

export function websiteSeoRecoveryReferenceKeys(parent) {
  const stages = parent?.stages;
  for (const [name, type] of [["digitalGrowth", "digital-growth"], ["seoAeoGeo", "seo-aeo-geo"], ["mobileUx", "mobile-ux"]]) {
    if (stages?.[name]?.reportPrefix !== `audits/_tmp/website/${parent.sessionId}/${type}`) throw fail("Original Website source prefix identity mismatch");
  }
  const reportKeyMatch = /^audits\/website\/\d{4}-(?:0[1-9]|1[0-2])\/([A-Za-z0-9_-]{1,80})\/website-audit\.json$/.exec(parent?.finalReportKeys?.json || "");
  if (!reportKeyMatch || reportKeyMatch[1] !== parent?.sessionId) {
    throw fail("Original Website report key identity mismatch");
  }
  const keys = [parent?.finalReportKeys?.json, `${stages?.seoAeoGeo?.reportPrefix}/report.json`,
    ...["report", "summary", "evidence"].map(name => `${stages?.digitalGrowth?.reportPrefix}/${name}.json`),
    ...["report", "summary", "coverage", "evidence", "execution", "preflight"].map(name => `${stages?.mobileUx?.reportPrefix}/${name}.json`)];
  if (keys.some(key => !key?.startsWith("audits/") || key.includes("..") || key.includes("undefined") || key.endsWith("/latest.json"))) {
    throw fail("Original Website source reference contract is unavailable");
  }
  return keys;
}

function checkedState(state) {
  const ids = websiteSeoRecoveryIds(state?.rootSessionId);
  const budget = state?.budget;
  const calls = budget?.calls;
  const counters = [budget?.routeCalls, budget?.modelCalls, budget?.paidCalls, budget?.requestedOutputTokens, budget?.inputCharacters];
  const validCalls = Array.isArray(calls) && calls.every(call =>
    ["auditFinalReport", "auditEvidenceReview"].includes(call.route) && ["analysis", "finalisation"].includes(call.phase) &&
    Number.isSafeInteger(call.tokens) && call.tokens > 0 && call.tokens <= 12000 &&
    Number.isSafeInteger(call.characters) && call.characters >= 0 &&
    ["reserved", "returned", "failed-or-uncertain"].includes(call.status) &&
    typeof call.callId === "string" && typeof call.requestId === "string" && Number.isFinite(publicationTimestampMs(call.reservedAt)));
  if (state?.schemaVersion !== WEBSITE_SEO_RECOVERY_POLICY.version ||
      ["sessionId", "seoSessionId", "key", "snapshotKey", "indexKey", "seoPrefix"].some(key => state[key] !== ids[key]) ||
      !/^[a-f0-9]{64}$/.test(state.snapshotDigest || "") ||
      !/^[A-Za-z0-9._/-]{1,120}$/.test(state.workflowRef || "") ||
      !Number.isFinite(publicationTimestampMs(state.createdAt)) || !Number.isFinite(publicationTimestampMs(state.deadline)) ||
      Date.parse(state.deadline) - Date.parse(state.createdAt) !== WEBSITE_SEO_RECOVERY_POLICY.maxElapsedMs ||
      !["unclaimed", "uncertain", "dispatched"].includes(state.dispatch?.status) ||
      !["pending", "completed", "failed"].includes(state.source?.status) ||
      [state.analysis, state.finalisation].some(phase => !["pending", "running", "completed", "failed"].includes(phase?.status) ||
        (phase.status !== "pending" && (!/^[a-f0-9]{64}$/.test(phase.digest || "") || !phase.owner))) ||
      !counters.every(value => Number.isSafeInteger(value) && value >= 0) || !validCalls ||
      new Set(calls.map(call => call.callId)).size !== calls.length || state.budget.modelCalls !== calls.length ||
      budget.routeCalls !== new Set(calls.map(call => call.requestId)).size ||
      calls.some(call => !calls.some(first => first.callId === call.requestId && first.requestId === call.requestId)) ||
      budget.paidCalls !== calls.filter(call => call.route === "auditFinalReport").length ||
      budget.requestedOutputTokens !== calls.reduce((total, call) => total + call.tokens, 0) ||
      budget.inputCharacters !== calls.reduce((total, call) => total + call.characters, 0) ||
      state.budget.modelCalls > WEBSITE_SEO_RECOVERY_POLICY.maxModelCalls || state.budget.paidCalls > WEBSITE_SEO_RECOVERY_POLICY.maxPaidCalls ||
      state.budget.requestedOutputTokens > WEBSITE_SEO_RECOVERY_POLICY.maxRequestedOutputTokens ||
      state.budget.inputCharacters > WEBSITE_SEO_RECOVERY_POLICY.maxInputCharacters) throw fail("Website SEO recovery state is incompatible");
  return state;
}

export async function readWebsiteSeoRecovery(rootSessionId, store = websiteSeoRecoveryStore) {
  const record = await store.read(websiteSeoRecoveryIds(rootSessionId).key);
  return record ? checkedState(record.value) : null;
}

export async function websiteSeoRecoveryForSuccessor(sessionId, store = websiteSeoRecoveryStore) {
  if (!/^AUD-WEBSITE-seo-recovery-[a-f0-9]{20}$/.test(sessionId || "")) return null;
  const index = (await store.read(`audits/_recovery/website-seo/by-successor/${sessionId}.json`))?.value;
  if (!index) throw fail("Linked SEO recovery admission is unavailable");
  const state = await readWebsiteSeoRecovery(index.rootSessionId, store);
  if (!state || state.sessionId !== sessionId || state.snapshotDigest !== index.snapshotDigest) throw fail("Linked SEO recovery identity mismatch");
  return state;
}

export async function prepareWebsiteSeoRecovery(snapshot, { store = websiteSeoRecoveryStore } = {}) {
  const ids = websiteSeoRecoveryIds(snapshot.rootSessionId);
  let existing = await readWebsiteSeoRecovery(snapshot.rootSessionId, store);
  if (!existing) {
    let saved = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      const retained = await store.read(ids.snapshotKey);
      if (retained) {
        const candidate = { ...snapshot, capturedAt: retained.value.capturedAt };
        delete candidate.digest;
        if (websiteRecoveryDigest(candidate) !== retained.value.digest) throw fail("Retained recovery snapshot changed before admission");
        snapshot = retained.value; saved = true; break;
      }
      if (await store.write(ids.snapshotKey, snapshot)) { saved = true; break; }
    }
    if (!saved) throw fail("Recovery snapshot admission contended");
    const createdAt = snapshot.capturedAt;
    const state = { schemaVersion: WEBSITE_SEO_RECOVERY_POLICY.version, ...ids, snapshotDigest: snapshot.digest,
      originalReportDigest: snapshot.originalReportDigest, websiteUrl: snapshot.websiteUrl, workflowRef: snapshot.workflowRef, createdAt,
      deadline: new Date(Date.parse(createdAt) + WEBSITE_SEO_RECOVERY_POLICY.maxElapsedMs).toISOString(),
      dispatch: { status: "unclaimed" }, source: { status: "pending" }, analysis: { status: "pending" }, finalisation: { status: "pending" },
      budget: { routeCalls: 0, modelCalls: 0, paidCalls: 0, requestedOutputTokens: 0, inputCharacters: 0, calls: [] } };
    await store.write(ids.key, state);
    existing = await readWebsiteSeoRecovery(snapshot.rootSessionId, store);
    if (existing.snapshotDigest !== snapshot.digest) throw fail("Recovery admission belongs to different source evidence");
  }
  const index = { rootSessionId: ids.rootSessionId, snapshotDigest: existing.snapshotDigest };
  if (!await store.write(ids.indexKey, index) && websiteRecoveryDigest((await store.read(ids.indexKey))?.value) !== websiteRecoveryDigest(index)) {
    throw fail("Recovery successor index conflicts with its original claim");
  }
  return existing;
}

export async function updateWebsiteSeoRecovery(state, update, { store = websiteSeoRecoveryStore, requireLive = false } = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const record = await store.read(state.key);
    const current = checkedState(record?.value);
    if (current.snapshotDigest !== state.snapshotDigest) throw fail("Recovery source binding changed");
    if (requireLive && Date.now() >= Date.parse(current.deadline)) throw fail("Website SEO recovery deadline exhausted");
    const next = update(structuredClone(current));
    if (next === null) return { changed: false, state: current };
    checkedState(next);
    if (await store.write(state.key, next, record.etag)) return { changed: true, state: next };
  }
  throw fail("Website SEO recovery claim contended; no unclaimed work started");
}

export async function loadWebsiteSeoRecoverySnapshot(state, { store = websiteSeoRecoveryStore, read = readAuditJson } = {}) {
  const snapshot = (await store.read(state.snapshotKey))?.value;
  if (!snapshot) throw fail("Retained recovery source snapshot is unavailable");
  const { digest, ...body } = snapshot;
  if (digest !== state.snapshotDigest || websiteRecoveryDigest(body) !== digest ||
      websiteRecoveryDigest(snapshot.policy) !== websiteRecoveryDigest(WEBSITE_SEO_RECOVERY_POLICY)) throw fail("Recovery snapshot integrity or policy mismatch");
  const keys = websiteSeoRecoveryReferenceKeys(snapshot.originalParent);
  if (snapshot.references.length !== keys.length || new Set(snapshot.references.map(ref => ref.key)).size !== keys.length ||
      keys.some(key => !snapshot.references.some(ref => ref.key === key))) throw fail("Recovery snapshot omitted original source references");
  for (const ref of snapshot.references) {
    if (websiteRecoveryDigest(await read({ key: ref.key })) !== ref.digest) throw fail(`Original retained source changed: ${ref.key}`);
  }
  for (const observation of Object.values(snapshot.observations)) {
    const age = Date.now() - publicationTimestampMs(observation.observedAt);
    if (!Number.isFinite(age) || age < 0 || age > WEBSITE_SEO_RECOVERY_POLICY.maxSourceAgeMs) throw fail("Original linked observation expired");
  }
  return snapshot;
}

export async function claimWebsiteSeoRecoveryDispatch(state, options = {}) {
  return updateWebsiteSeoRecovery(state, current => {
    if (current.dispatch.status !== "unclaimed") return null;
    if (Date.now() >= Date.parse(current.deadline)) throw fail("Website SEO recovery deadline exhausted");
    current.dispatch = { status: "uncertain", startedAt: new Date().toISOString() };
    return current;
  }, options);
}

export async function claimWebsiteSeoRecoveryPhase(state, phase, digest, options = {}) {
  if (!["analysis", "finalisation"].includes(phase)) throw fail("Unsupported linked recovery phase");
  return updateWebsiteSeoRecovery(state, current => {
    if (current[phase].digest && current[phase].digest !== digest) throw fail("Recovery phase belongs to different evidence");
    if (current[phase].status !== "pending") return null;
    if (Date.now() >= Date.parse(current.deadline)) throw fail("Website SEO recovery deadline exhausted");
    if (phase === "analysis" && current.dispatch.status === "unclaimed") throw fail("SEO source work was not admitted");
    if (phase === "finalisation" && current.source.status !== "completed") throw fail("A genuine completed SEO source is required before Council finalisation");
    current[phase] = { status: "running", owner: crypto.randomUUID(), digest, startedAt: new Date().toISOString() };
    return current;
  }, options);
}

export function budgetWebsiteSeoRecoveryRequest(state, phase, request, { store = websiteSeoRecoveryStore } = {}) {
  const owner = state[phase]?.owner;
  return async (route, options) => {
    const tokens = Number(options.max_tokens), characters = JSON.stringify(options.messages).length;
    const requestId = crypto.randomUUID();
    let callId = requestId, providerAttempts = 0;
    const reserve = (attemptTokens, attemptCharacters, provider = null) => updateWebsiteSeoRecovery(state, current => {
      if (current[phase].owner !== owner || current[phase].status !== "running") throw fail("Linked recovery phase is not owned");
      if (current.source.status === "failed") throw fail("The source workflow failed; no further recovery model calls are permitted");
      const budget = current.budget, paid = route === "auditFinalReport";
      const first = provider && providerAttempts === 0 ? budget.calls.find(call => call.callId === requestId) : null;
      const extraTokens = first ? Math.max(0, attemptTokens - first.tokens) : attemptTokens;
      const extraCharacters = first ? Math.max(0, attemptCharacters - first.characters) : attemptCharacters;
      if (!["auditFinalReport", "auditEvidenceReview"].includes(route) || !(attemptTokens > 0 && attemptTokens <= 12000) ||
          budget.modelCalls + Number(!first) > WEBSITE_SEO_RECOVERY_POLICY.maxModelCalls ||
          budget.paidCalls + Number(paid && !first) > WEBSITE_SEO_RECOVERY_POLICY.maxPaidCalls ||
          budget.requestedOutputTokens + extraTokens > WEBSITE_SEO_RECOVERY_POLICY.maxRequestedOutputTokens ||
          budget.inputCharacters + extraCharacters > WEBSITE_SEO_RECOVERY_POLICY.maxInputCharacters) throw fail("Linked SEO/Council recovery budget exhausted");
      budget.requestedOutputTokens += extraTokens; budget.inputCharacters += extraCharacters;
      if (first) {
        first.tokens += extraTokens; first.characters += extraCharacters;
        Object.assign(first, provider);
      } else {
        if (!provider) budget.routeCalls++;
        else {
          const previous = budget.calls.find(call => call.callId === callId);
          if (previous) previous.status = "failed-or-uncertain";
        }
        const nextId = provider ? crypto.randomUUID() : requestId;
        budget.modelCalls++; budget.paidCalls += Number(paid);
        budget.calls.push({ callId: nextId, requestId, phase, route, section: options.section,
          tokens: attemptTokens, characters: attemptCharacters, reservedAt: new Date().toISOString(), status: "reserved", ...provider });
      }
      return current;
    }, { store, requireLive: true });
    // Reserve before queue/Headroom work. The first HTTP attempt consumes this
    // reservation; every additional actual attempt reserves its own allowance.
    const reserved = await reserve(tokens, characters);
    const remaining = Date.parse(reserved.state.deadline) - Date.now();
    if (remaining <= 0) throw fail("Linked recovery request deadline expired");
    const deadlineSignal = AbortSignal.timeout(remaining);
    const signal = options.signal ? AbortSignal.any([options.signal, deadlineSignal]) : deadlineSignal;
    let status = "failed-or-uncertain";
    try {
      signal.throwIfAborted();
      const pending = request(route, { ...options, signal, timeoutMs: Math.min(options.timeoutMs || 90000, remaining), maxRetries: 0,
        beforeProviderAttempt: async attempt => {
          if (attempt.routeKey !== route) throw fail("Linked recovery provider route changed");
          await options.beforeProviderAttempt?.(attempt);
          const receipt = await reserve(Number(attempt.max_tokens), JSON.stringify(attempt.messages).length,
            { providerId: attempt.providerId, model: attempt.model, providerAttempt: true });
          callId = receipt.state.budget.calls.filter(call => call.requestId === requestId).at(-1).callId;
          providerAttempts++;
          signal.throwIfAborted();
        } });
      const result = await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        Promise.resolve(pending).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
      });
      status = "returned";
      return result;
    } finally {
      await updateWebsiteSeoRecovery(state, current => {
        const call = current.budget.calls.find(item => item.callId === callId); if (call) call.status = status;
        return current;
      }, { store }).catch(() => {});
    }
  };
}

export async function prepareWebsiteSeoRecoveryAnalysis(payload, { store = websiteSeoRecoveryStore, forensicDigest } = {}) {
  const match = /^AUD-SEO-AEO-GEO-(AUD-WEBSITE-seo-recovery-[a-f0-9]{20})-seo-aeo-geo$/.exec(payload?.sessionId || "");
  if (!match) return null;
  if (!/^[a-f0-9]{64}$/.test(forensicDigest || "")) throw fail("Recovery analysis requires the exact forensic policy/evidence digest");
  const state = await websiteSeoRecoveryForSuccessor(match[1], store);
  const observed = publicationTimestampMs(payload.generatedAt);
  if (payload.baseUrl !== state.websiteUrl || !Number.isFinite(observed) || observed < Date.parse(state.dispatch.startedAt) || observed > Date.now()) {
    throw fail("The successor SEO analysis must contain its new source observation time and original website URL");
  }
  const digest = websiteRecoveryDigest({ payload, forensicDigest }), key = state.key.replace("state.json", "analysis-input.json");
  const saved = { schemaVersion: "website-seo-recovery-input/v1", sessionId: state.seoSessionId, digest, forensicDigest, payload };
  if (!await store.write(key, saved) && (await store.read(key))?.value?.digest !== digest) throw fail("Successor SEO analysis inputs changed");
  const claim = await claimWebsiteSeoRecoveryPhase(state, "analysis", digest, { store });
  let analysis;
  if (claim.state.analysis.status === "completed") {
    analysis = (await store.read(claim.state.analysis.resultKey))?.value;
    if (websiteRecoveryDigest(analysis) !== claim.state.analysis.resultDigest) throw fail("Retained SEO analysis result integrity mismatch");
  }
  return { ...claim, analysis };
}

export async function readWebsiteSeoRecoveryAnalysis(sessionId, { store = websiteSeoRecoveryStore } = {}) {
  const match = /^AUD-SEO-AEO-GEO-(AUD-WEBSITE-seo-recovery-[a-f0-9]{20})-seo-aeo-geo$/.exec(sessionId || "");
  if (!match) return null;
  const state = await websiteSeoRecoveryForSuccessor(match[1], store);
  const input = (await store.read(state.key.replace("state.json", "analysis-input.json")))?.value;
  let analysis;
  if (state.analysis.status === "completed") {
    analysis = (await store.read(state.analysis.resultKey))?.value;
    if (!input || websiteRecoveryDigest({ payload: input.payload, forensicDigest: input.forensicDigest }) !== state.analysis.digest ||
        websiteRecoveryDigest(analysis) !== state.analysis.resultDigest) throw fail("Retained recovery analysis input/result integrity mismatch");
  }
  return { state, input, analysis };
}

export function websiteSeoRecoveryStatus(state, now = new Date()) {
  const uncertain = state.dispatch.status === "uncertain" || state.analysis.status === "running" || state.finalisation.status === "running";
  const expired = now.getTime() >= Date.parse(state.deadline);
  const terminal = state.source.status === "failed" || state.analysis.status === "failed" || state.finalisation.status === "failed";
  return { expired, outcome: terminal ? "failed" : state.finalisation.status === "completed" ? "finalisation-recorded"
    : expired ? "held-expired-unknown" : uncertain ? "in-progress-or-dispatch-uncertain" : "pending",
  retryPermitted: false, sourceReacquisitionPermitted: false };
}

export async function finishWebsiteSeoRecoveryPhase(state, phase, { result, error, checkpoint } = {}, { store = websiteSeoRecoveryStore } = {}) {
  const owner = state[phase]?.owner;
  let resultKey;
  if (result) {
    resultKey = state.key.replace("state.json", `${phase}-result.json`);
    if (!await store.write(resultKey, result) && websiteRecoveryDigest((await store.read(resultKey))?.value) !== websiteRecoveryDigest(result)) {
      throw fail("Linked recovery result already exists with different evidence");
    }
  }
  return updateWebsiteSeoRecovery(state, current => {
    if (current[phase]?.owner !== owner || current[phase].status !== "running") throw fail("Linked recovery phase claim is no longer owned");
    if (checkpoint) current[phase].checkpoint = checkpoint;
    if (result || error) current[phase] = { ...current[phase], status: error ? "failed" : "completed", finishedAt: new Date().toISOString(),
      ...(result ? { resultKey, resultDigest: websiteRecoveryDigest(result) } : {}),
      ...(error ? { error: String(error.message || error).slice(0, 1000) } : {}) };
    return current;
  }, { store });
}

export async function acceptWebsiteSeoRecoverySource(state, { result, report, summary, coverage, workflow }, { store = websiteSeoRecoveryStore } = {}) {
  if (result?.sessionId !== state.seoSessionId || result?.job?.reportPrefix !== state.seoPrefix ||
      result?.job?.pipelineSessionId !== state.sessionId ||
      workflow?.displayTitle !== `SEO AEO GEO - ${state.seoSessionId}` ||
      String(workflow?.path || "").split("@")[0] !== ".github/workflows/seo-aeo-geo-forensic.yml" || workflow?.event !== "workflow_dispatch" ||
      !/^[a-f0-9]{40}$/.test(workflow?.headSha || "") ||
      (workflow.headBranch !== state.workflowRef.replace(/^refs\/heads\//, "") && workflow.headSha !== state.workflowRef) ||
      (state.dispatch.workflowHeadSha && state.dispatch.workflowHeadSha !== workflow.headSha) ||
      !/^\d+$/.test(String(workflow.runId || "")) ||
      !Number.isFinite(publicationTimestampMs(workflow.createdAt)) ||
      Date.parse(workflow.createdAt) < Math.floor(Date.parse(state.dispatch.startedAt) / 1000) * 1000 ||
      (state.dispatch.workflowRunId && String(state.dispatch.workflowRunId) !== String(workflow.runId))) {
    throw fail("Linked SEO callback does not match the admitted real source workflow");
  }
  const completed = result.status === "completed";
  if (!["completed", "failed"].includes(result.status)) throw fail("Linked SEO callback is not terminal");
  if (completed) {
    if (state.analysis.status !== "completed" || report?.schemaVersion !== "seo-aeo-geo-stage-report-v2" ||
        report.sessionId !== state.seoSessionId || report.websiteUrl !== state.websiteUrl || report.status !== "completed" ||
        String(report.auditCompletionState).toLowerCase() !== "complete" ||
        websiteRecoveryDigest(report.analysis) !== state.analysis.resultDigest) throw fail("Linked source does not contain the genuine completed SEO analysis");
    for (const source of [report, summary, coverage]) {
      const at = publicationTimestampMs(source?.generatedAt);
      if (!Number.isFinite(at) || at < Date.parse(state.dispatch.startedAt) || at > Date.now()) throw fail("Linked source observation time is invalid");
    }
  }
  return updateWebsiteSeoRecovery(state, current => {
    if (current.source.status !== "pending") {
      if (current.source.status !== result.status || (completed && current.source.reportDigest !== websiteRecoveryDigest(report))) {
        throw fail("A terminal linked source receipt cannot be replaced by a different callback");
      }
      return null;
    }
    current.source = { status: result.status, workflowRunId: workflow.runId, workflowRunUrl: workflow.workflowRunUrl,
      workflowHeadSha: workflow.headSha,
      receivedAt: new Date().toISOString(), ...(completed ? { observedAt: report.generatedAt,
        reportDigest: websiteRecoveryDigest(report), summaryDigest: websiteRecoveryDigest(summary), coverageDigest: websiteRecoveryDigest(coverage) }
        : { error: String(result.job?.error?.message || result.error || "SEO source failed").slice(0, 1000) }) };
    return current;
  }, { store });
}

export function websiteSeoRecoveryStageProjection(state) {
  return { sessionId: state.seoSessionId, auditType: "seo-aeo-geo", reportPrefix: state.seoPrefix,
    status: state.source.status, auditCompletionState: state.source.status === "completed" ? "Complete" : "Failed-gate",
    workflowRunId: state.source.workflowRunId, workflowRunUrl: state.source.workflowRunUrl,
    finishedAt: state.source.observedAt || state.source.receivedAt, sourceRevisionSha: state.source.workflowHeadSha,
    ...(state.source.error ? { error: state.source.error } : {}) };
}

export async function loadVerifiedWebsiteSeoRecoverySource(state, { read = readAuditJson, reference = key => key } = {}) {
  if (state.source.status !== "completed") throw fail("A completed linked source receipt is required");
  const values = {};
  for (const [name, digest] of [["report", state.source.reportDigest], ["summary", state.source.summaryDigest], ["coverage", state.source.coverageDigest]]) {
    values[name] = await read({ key: `${state.seoPrefix}/${name}.json` });
    if (websiteRecoveryDigest(values[name]) !== digest) throw fail("The linked SEO source changed after its genuine callback");
  }
  const artefacts = Object.fromEntries(["reportJson", "summary", "coverage"].map(name => [name, {
    loaded: true, loadedFrom: reference(`${state.seoPrefix}/${name === "reportJson" ? "report" : name}.json`), transport: "r2-digest-verified",
  }]));
  return { ...values.report, ...websiteSeoRecoveryStageProjection(state), pipelineSessionId: state.sessionId,
    summary: values.summary, coverage: values.coverage, reportJsonLoaded: true, requiredArtifactSetReady: true,
    reportJsonUrl: reference(`${state.seoPrefix}/report.json`), reportUrl: reference(`${state.seoPrefix}/report.html`),
    artifactLoadDiagnostics: { expectedParentSessionId: state.sessionId, expectedChildSessionId: state.seoSessionId,
      expectedReportPrefix: state.seoPrefix, artefacts, required: { required: ["reportJson", "summary", "coverage"], missing: [], ready: true } } };
}

export function websiteSeoRecoveryProvenance(state, snapshot) {
  return { schemaVersion: WEBSITE_SEO_RECOVERY_POLICY.version, originalSessionId: state.rootSessionId,
    originalReportKey: snapshot.originalParent.finalReportKeys.json, originalReportDigest: state.originalReportDigest,
    originalOutcome: "failed", recoverySessionId: state.sessionId, reason: snapshot.limitation,
    policy: WEBSITE_SEO_RECOVERY_POLICY, claimKey: state.key, snapshotDigest: state.snapshotDigest,
    fullSourceAttemptsReset: false, fullSourceRefreshPerformed: false, currentProductionAudit: false,
    observations: { ...snapshot.observations, seoAeoGeo: { sessionId: state.seoSessionId,
      observedAt: state.source.observedAt || null, sourceRevisionSha: state.source.workflowHeadSha || null,
      mode: "new-linked-observation", reportKey: `${state.seoPrefix}/report.json` } } };
}
