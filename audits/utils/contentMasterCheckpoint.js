import { validateContentCommercialEvidence } from "./contentMasterCommercialEvidence.js";
import { validatePriorActionableEvidence } from "./contentActionableEvidence.js";
import crypto from "node:crypto";
import { validateCommsAdvisory } from "./contentMasterCommsAdvisory.js";
import { getObjectAsTextWithMetadata, putPrivateJson } from "../../services/shared/utils/r2-client.js";
import { auditKeyFromPublicUrl, readAuditJson } from "./publishAuditArtifacts.js";
import { safeMonthlyAuditSession } from "./monthlyAuditRecovery.js";

export const CONTENT_FINALISATION_POLICY = Object.freeze({
  version: "content-finalisation/v1", reportSchema: "content-audit-report/v2", maxRecoveryAttempts: 1,
  maxSourceAgeMs: 14 * 86400000, maxElapsedMs: 25 * 60 * 1000,
  maxModelCalls: 48, maxRequestedOutputTokens: 90000, maxInputCharacters: 1200000,
});
const SOURCE_NAMES = ["onBrand", "socialPerformance", "newsletter", "podcastEpisode", "podcastTranscript", "brandSocialCouncil"];
const PROVIDER_ACCOUNTING = "actual-openrouter-post-reservations/v1";
const missing = error => error?.$metadata?.httpStatusCode === 404 || ["NoSuchKey", "NotFound"].includes(error?.name || error?.code);
const conflict = error => [409, 412].includes(error?.$metadata?.httpStatusCode) ||
  ["PreconditionFailed", "ConditionalRequestConflict"].includes(error?.name || error?.code);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const contentEvidenceDigest = value => crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");

export function contentFinalisationKeys(sessionId, month) {
  if (!safeMonthlyAuditSession("aims", sessionId) || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month || "")) {
    throw new Error("Invalid Content finalisation identity");
  }
  const prefix = `audits/content-master/${month}/${sessionId}`;
  return { prefix, snapshot: `${prefix}/source-snapshot.json`, state: `${prefix}/finalisation-state.json` };
}

// Same private-R2 conditional-write contract as the monthly recovery ledger.
export const contentFinalisationStore = {
  async read(key) {
    try {
      const item = await getObjectAsTextWithMetadata("audits", key);
      if (!item.eTag) throw new Error("Content checkpoint has no ETag");
      return { value: JSON.parse(item.text), etag: item.eTag };
    } catch (error) { if (missing(error)) return null; throw error; }
  },
  async write(key, value, etag) {
    try {
      await putPrivateJson("audits", key, value, etag ? { ifMatch: etag } : { ifNoneMatch: "*" });
      return true;
    } catch (error) { if (conflict(error)) return false; throw error; }
  },
};

export function makeContentSourceSnapshot({ sessionId, auditMonth, sources, sourceSessions, podcastGrowth, visualQuality,
  mediaEvidence, generatedAt, capturedAt = new Date().toISOString(), commsAdvisory, priorActionableEvidence, renderedContentQa, commercialEvidence }) {
  contentFinalisationKeys(sessionId, auditMonth);
  const references = [];
  for (const name of SOURCE_NAMES) {
    const bundle = sources?.[name];
    if (!sourceSessions?.[name] || bundle?.latest?.sessionId !== sourceSessions[name] ||
        !["complete", "partial"].includes(bundle.status)) throw new Error(`Content snapshot source identity is invalid: ${name}`);
    const reportKey = auditKeyFromPublicUrl(bundle.latest.reportJsonUrl || bundle.latest.reportUrl);
    if (!reportKey.startsWith("audits/") || reportKey.endsWith("/latest.json")) throw new Error(`Content snapshot lacks an exact source key: ${name}`);
    references.push({ source: name, kind: "report", key: reportKey, digest: contentEvidenceDigest(bundle.report) });
    if (bundle.evidence) {
      const evidenceKey = auditKeyFromPublicUrl(bundle.latest.evidenceUrl);
      if (!evidenceKey.startsWith("audits/") || evidenceKey.endsWith("/latest.json")) throw new Error(`Content snapshot lacks exact evidence: ${name}`);
      references.push({ source: name, kind: "evidence", key: evidenceKey, digest: contentEvidenceDigest(bundle.evidence) });
    }
  }
  if (!sources?.publishedContent?.report || !Array.isArray(sources.publishedContent.report.items)) {
    throw new Error("Content snapshot lacks the original published-content scan");
  }
  const value = { schemaVersion: "content-source-snapshot/v1", validationPolicy: CONTENT_FINALISATION_POLICY.version,
    reportSchema: CONTENT_FINALISATION_POLICY.reportSchema, sessionId, auditMonth, generatedAt, capturedAt,
    sourceSessions, references, sources, podcastGrowth, visualQuality, mediaEvidence,
    ...(commsAdvisory === undefined ? {} : { commsAdvisory: validateCommsAdvisory(commsAdvisory, capturedAt) }),
    ...(priorActionableEvidence === undefined ? {} : { priorActionableEvidence: validatePriorActionableEvidence(priorActionableEvidence, auditMonth) }),
    ...(renderedContentQa === undefined ? {} : { renderedContentQa }),
    ...(commercialEvidence === undefined ? {} : { commercialEvidence: validateContentCommercialEvidence(commercialEvidence, capturedAt) }) };
  return { ...value, digest: contentEvidenceDigest(value) };
}

function validateSnapshot(value, sessionId, month, now) {
  if (!value) throw new Error("Exact Content source snapshot unavailable; legacy reports do not retain the original published-content scan");
  const { digest, ...body } = value;
  if (value.schemaVersion !== "content-source-snapshot/v1" || value.validationPolicy !== CONTENT_FINALISATION_POLICY.version ||
      value.reportSchema !== CONTENT_FINALISATION_POLICY.reportSchema || value.sessionId !== sessionId || value.auditMonth !== month ||
      digest !== contentEvidenceDigest(body)) throw new Error("Content source snapshot identity, policy or digest mismatch");
  const age = now.getTime() - Date.parse(value.capturedAt);
  if (!Number.isFinite(age) || age < 0 || age > CONTENT_FINALISATION_POLICY.maxSourceAgeMs) {
    throw new Error("Content source snapshot is outside the 14-day finalisation freshness allowance");
  }
  // Reconstruct the reference contract; adding/removing a reference cannot hide a changed source.
  const rebuilt = makeContentSourceSnapshot(value);
  if (rebuilt.digest !== digest) throw new Error("Content source snapshot reference contract mismatch");
  return value;
}

export async function loadContentSourceSnapshot(sessionId, month, { store = contentFinalisationStore, read = readAuditJson, now = new Date() } = {}) {
  const key = contentFinalisationKeys(sessionId, month).snapshot;
  const record = await store.read(key);
  const snapshot = validateSnapshot(record?.value, sessionId, month, now);
  for (const reference of snapshot.references) {
    const original = await read({ key: reference.key });
    if (contentEvidenceDigest(original) !== reference.digest) throw new Error(`Retained Content source changed: ${reference.source}/${reference.kind}`);
  }
  return snapshot;
}

export async function persistContentSourceSnapshot(snapshot, store = contentFinalisationStore) {
  const { snapshot: key, state } = contentFinalisationKeys(snapshot.sessionId, snapshot.auditMonth);
  validateSnapshot(snapshot, snapshot.sessionId, snapshot.auditMonth, new Date(snapshot.capturedAt));
  if (!await store.write(key, snapshot)) {
    if ((await store.read(key))?.value?.digest !== snapshot.digest) throw new Error("Content source snapshot already exists with different inputs");
  }
  await store.write(state, { schemaVersion: "content-finalisation-state/v1", validationPolicy: CONTENT_FINALISATION_POLICY.version,
    sessionId: snapshot.sessionId, auditMonth: snapshot.auditMonth, snapshotDigest: snapshot.digest,
    attempts: [], sections: {}, reviews: null, council: null, reportSet: null, handoff: null });
}

function validProviderAccounting(attempt) {
  // Historical counters remain readable, but they cannot authorise new model
  // work because they did not establish how many HTTP attempts were made.
  if (attempt.providerAccounting === undefined) return true;
  const calls = attempt.calls;
  return attempt.providerAccounting === PROVIDER_ACCOUNTING && Number.isSafeInteger(attempt.routeCalls) && attempt.routeCalls >= 0 &&
    Array.isArray(calls) && calls.every(call => typeof call.callId === "string" && typeof call.requestId === "string" &&
      ["auditFinalReport", "auditEvidenceReview"].includes(call.route) && Number.isSafeInteger(call.maxTokens) && call.maxTokens > 0 && call.maxTokens <= 10000 &&
      Number.isSafeInteger(call.characters) && call.characters >= 0 && ["reserved", "returned", "failed-or-uncertain"].includes(call.status)) &&
    new Set(calls.map(call => call.callId)).size === calls.length && new Set(calls.map(call => call.requestId)).size === attempt.routeCalls &&
    calls.every(call => calls.some(first => first.callId === call.requestId && first.requestId === call.requestId)) &&
    calls.reduce((sum, call) => sum + call.maxTokens, 0) === attempt.requestedOutputTokens &&
    calls.reduce((sum, call) => sum + call.characters, 0) === attempt.inputCharacters;
}

function checkedState(value, snapshot) {
  if (!value || value.schemaVersion !== "content-finalisation-state/v1" || value.validationPolicy !== CONTENT_FINALISATION_POLICY.version ||
      value.sessionId !== snapshot.sessionId || value.auditMonth !== snapshot.auditMonth || value.snapshotDigest !== snapshot.digest ||
      !Array.isArray(value.attempts) || value.attempts.length > 2 || value.attempts.some(attempt =>
        !["initial", "recovery"].includes(attempt.kind) || !["running", "interrupted", "completed", "incomplete", "failed"].includes(attempt.status) ||
        !Array.isArray(attempt.calls) || !Number.isInteger(attempt.modelCalls) || attempt.modelCalls !== attempt.calls.length ||
        attempt.modelCalls > CONTENT_FINALISATION_POLICY.maxModelCalls || !Number.isFinite(attempt.requestedOutputTokens) ||
        attempt.requestedOutputTokens < 0 || attempt.requestedOutputTokens > CONTENT_FINALISATION_POLICY.maxRequestedOutputTokens ||
        !Number.isFinite(attempt.inputCharacters) || attempt.inputCharacters < 0 || attempt.inputCharacters > CONTENT_FINALISATION_POLICY.maxInputCharacters ||
        !Number.isFinite(Date.parse(attempt.deadline)) || !validProviderAccounting(attempt))) {
    throw new Error("Content finalisation state is incompatible with its source snapshot");
  }
  return value;
}

export async function claimContentFinalisation(snapshot, { recovery = false, store = contentFinalisationStore, now = new Date() } = {}) {
  validateSnapshot(snapshot, snapshot.sessionId, snapshot.auditMonth, now);
  const { state: key } = contentFinalisationKeys(snapshot.sessionId, snapshot.auditMonth);
  for (let contention = 0; contention < 5; contention++) {
    const record = await store.read(key);
    const state = checkedState(record?.value, snapshot);
    if (state.handoff?.runId) return { claimed: false, state, reason: "handoff-already-recorded" };
    const active = state.attempts.at(-1);
    if (active?.status === "running" && now.getTime() < Date.parse(active.deadline)) return { claimed: false, state, reason: "finalisation-already-running" };
    if (!recovery && state.attempts.length) return { claimed: false, state, reason: "initial-finalisation-already-attempted" };
    if (recovery && state.attempts.filter(a => a.kind === "recovery").length >= CONTENT_FINALISATION_POLICY.maxRecoveryAttempts) {
      return { claimed: false, state, reason: "finalisation-recovery-allowance-exhausted" };
    }
    const owner = crypto.randomUUID();
    const attempt = { owner, kind: recovery ? "recovery" : "initial", startedAt: now.toISOString(),
      deadline: new Date(now.getTime() + CONTENT_FINALISATION_POLICY.maxElapsedMs).toISOString(), status: "running",
      providerAccounting: PROVIDER_ACCOUNTING, routeCalls: 0, modelCalls: 0, requestedOutputTokens: 0, inputCharacters: 0, calls: [] };
    const next = { ...state, attempts: [...state.attempts.map(a => a.status === "running" ? { ...a, status: "interrupted" } : a), attempt] };
    if (await store.write(key, next, record.etag)) return { claimed: true, owner, state: next, snapshot, key, store };
  }
  throw new Error("Content finalisation claim contended; no model request started");
}

export async function updateContentFinalisation(claim, update, { allowExpired = false } = {}) {
  const record = await claim.store.read(claim.key);
  const state = checkedState(record?.value, claim.snapshot);
  const active = state.attempts.at(-1);
  if (active?.owner !== claim.owner || active.status !== "running" || (!allowExpired && Date.now() >= Date.parse(active.deadline))) {
    throw new Error("Content finalisation claim expired or is no longer owned");
  }
  const next = update(structuredClone(state));
  if (!await claim.store.write(claim.key, next, record.etag)) throw new Error("Content finalisation checkpoint changed concurrently");
  claim.state = next;
  return next;
}

export function budgetContentCouncilRequest(claim, request) {
  return async (route, options) => {
    if (!["auditFinalReport", "auditEvidenceReview"].includes(route)) throw new Error("Unexpected Content Council model route");
    const { actionableBaseMessages, ...rest } = options;
    const used = claim.state.attempts.at(-1)?.inputCharacters;
    const extendedSize = JSON.stringify(options.messages).length;
    const overHeadroom = !Number.isSafeInteger(used) || used + extendedSize > CONTENT_FINALISATION_POLICY.maxInputCharacters - 14_000;
    options = { ...rest, messages: Array.isArray(actionableBaseMessages) && overHeadroom ? actionableBaseMessages : rest.messages };
    const tokens = Number(options.max_tokens);
    const characters = JSON.stringify(options.messages).length;
    const requestId = crypto.randomUUID();
    let callId = requestId, providerAttempts = 0;
    const reserve = (attemptTokens, attemptCharacters, provider = null) => updateContentFinalisation(claim, current => {
      const attempt = current.attempts.at(-1);
      if (attempt.providerAccounting !== PROVIDER_ACCOUNTING) throw new Error("Legacy Content attempt lacks actual provider-attempt accounting; no further model work permitted");
      const first = provider && providerAttempts === 0 ? attempt.calls.find(call => call.callId === requestId) : null;
      const extraTokens = first ? Math.max(0, attemptTokens - first.maxTokens) : attemptTokens;
      const extraCharacters = first ? Math.max(0, attemptCharacters - first.characters) : attemptCharacters;
      if (!Number.isSafeInteger(attemptTokens) || !(attemptTokens > 0 && attemptTokens <= 10000) ||
          !Number.isSafeInteger(attemptCharacters) || attemptCharacters < 0 ||
          attempt.modelCalls + Number(!first) > CONTENT_FINALISATION_POLICY.maxModelCalls ||
          attempt.requestedOutputTokens + extraTokens > CONTENT_FINALISATION_POLICY.maxRequestedOutputTokens ||
          attempt.inputCharacters + extraCharacters > CONTENT_FINALISATION_POLICY.maxInputCharacters) throw new Error("Content finalisation model budget exhausted");
      attempt.requestedOutputTokens += extraTokens;
      attempt.inputCharacters += extraCharacters;
      if (first) {
        first.maxTokens += extraTokens; first.characters += extraCharacters;
        Object.assign(first, provider);
      } else {
        if (!provider) attempt.routeCalls++;
        else {
          const previous = attempt.calls.find(call => call.callId === callId);
          if (previous) previous.status = "failed-or-uncertain";
        }
        attempt.modelCalls++;
        attempt.calls.push({ callId: provider ? crypto.randomUUID() : requestId, requestId, section: options.section, route,
          maxTokens: attemptTokens, characters: attemptCharacters, reservedAt: new Date().toISOString(), status: "reserved", ...provider });
      }
      return current;
    });
    const state = await reserve(tokens, characters);
    try {
      const remaining = Date.parse(state.attempts.at(-1).deadline) - Date.now();
      if (remaining <= 0) throw new Error("Content finalisation deadline expired before its request");
      const deadlineSignal = AbortSignal.timeout(remaining);
      const signal = options.signal ? AbortSignal.any([options.signal, deadlineSignal]) : deadlineSignal;
      signal.throwIfAborted();
      const pending = request(route, { ...options, signal, timeoutMs: Math.min(options.timeoutMs || 90000, remaining), maxRetries: 0,
        beforeProviderAttempt: async attempt => {
          if (attempt.routeKey !== route) throw new Error("Content provider route changed");
          await options.beforeProviderAttempt?.(attempt);
          const recorded = await reserve(Number(attempt.max_tokens), JSON.stringify(attempt.messages).length,
            { providerId: attempt.providerId, model: attempt.model, providerAttempt: true });
          callId = recorded.attempts.at(-1).calls.filter(call => call.requestId === requestId).at(-1).callId;
          providerAttempts++;
          signal.throwIfAborted();
        } });
      const result = await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        Promise.resolve(pending).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
      });
      await updateContentFinalisation(claim, current => {
        current.attempts.at(-1).calls.find(call => call.callId === callId).status = "returned";
        return current;
      });
      return result;
    } catch (error) {
      await updateContentFinalisation(claim, current => {
        current.attempts.at(-1).calls.find(call => call.callId === callId).status = "failed-or-uncertain";
        return current;
      }, { allowExpired: true }).catch(() => {});
      throw error;
    }
  };
}
