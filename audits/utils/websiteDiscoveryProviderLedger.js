import { createHash } from "node:crypto";
import { DISCOVERY_PROVIDER_SPECS, DISCOVERY_PROVIDER_POLICY_VERSION, namedDiscoveryProvider, validReleaseId,
  createDiscoveryProviderRequest, executeDiscoveryProviderRequest, compactRetainedDiscoverySample } from "./websiteDiscoveryProviderAdapters.js";
import { readBoundedAuditJson, writeBoundedAuditJson } from "./publishAuditArtifacts.js";

const POLICY_SCHEMA = "website-discovery-provider-approval/v1";
const LEDGER_SCHEMA = "website-discovery-provider-ledger/v1";
const ROOT = "audits/evidence/website-discovery/providers/v1";
const DAY = 86_400_000;
const RESET_GUARD_MS = 120_000;
const MAX_WORK = 80;
const MIN_COOLDOWN_MS = 5 * 60_000;
const OUTSIDE_MINIMUM = Object.freeze({ "seo-metrics-api": 10, crawlgraph: 3, cloro: 50 });
const WEBSITE_HARD_CAP = Object.freeze({ "seo-metrics-api": 40, crawlgraph: 5, cloro: 72 });
export const DISCOVERY_PROVIDER_APPROVAL_OBJECT = `${ROOT}/approvals.json`;
const EVIDENCE_STATES = new Set(["observed", "not_observed_within_sample", "verified_zero", "partial"]);
const isInteger = (value, lo, hi) => Number.isSafeInteger(value) && value >= lo && value <= hi;
const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const hash = text => createHash("sha256").update(text).digest("hex");
const utc = epoch => new Date(epoch).toISOString();
const dayStart = epoch => Date.parse(utc(epoch).slice(0, 10) + "T00:00:00.000Z");
const missing = error => error?.$metadata?.httpStatusCode === 404 || ["NoSuchKey", "NotFound"].includes(error?.name);
const conflict = error => [409, 412].includes(error?.$metadata?.httpStatusCode);

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
  const n = Date.parse(value);
  return Number.isFinite(n) && utc(n).replace(".000Z", "Z") === value.replace(".000Z", "Z") ? n : null;
}
function oneMonth(start) {
  const begin = new Date(start);
  begin.setUTCMonth(begin.getUTCMonth() + 1, 1);
  return begin.getTime();
}
function fail(provider, reason, extra = {}) {
  return { provider: namedDiscoveryProvider(provider) ? provider : null, status: "unavailable", reason, ...extra };
}

export function parseDiscoveryProviderApproval(document, provider, nowMs) {
  if (!namedDiscoveryProvider(provider) || !Number.isSafeInteger(nowMs) || document?.schemaVersion !== POLICY_SCHEMA ||
      !Array.isArray(document.providers) || document.providers.length > 3) return null;
  const matches = document.providers.filter(row => row?.provider === provider);
  const row = matches.length === 1 ? matches[0] : null;
  const spec = DISCOVERY_PROVIDER_SPECS[provider];
  const observed = timestamp(row?.checkedAt), expires = timestamp(row?.expiresAt);
  const start = timestamp(row?.windowStart), end = timestamp(row?.windowEnd);
  if (!row || !["provider_dashboard", "provider_api_readback"].includes(row.allowanceEvidenceType) ||
      !id(row.allowanceEvidenceId) || !id(row.termsEvidenceId) || !id(row.ownerApprovalRef) || row.surface !== spec.surface ||
      row.active !== true || row.freeOnly !== true || row.noOveragesOrPaidBalance !== true || row.outputUseApproved !== true ||
      row.targetPlatformTermsApproved !== true || row.allAccountUsageAccountedFor !== true ||
      [observed, expires, start, end].some(value => value === null) || start > observed || observed > nowMs ||
      expires <= nowMs || expires - observed > DAY || expires > end || end - start < 15 * DAY || end - start > 32 * DAY ||
      nowMs < start + RESET_GUARD_MS || nowMs + RESET_GUARD_MS >= end ||
      row.verifiedPerCallUpperBound !== spec.units ||
      !isInteger(row.verifiedFreeCycleCap, 1, spec.maxFree) || !isInteger(row.verifiedFreeRemaining, 0, row.verifiedFreeCycleCap) ||
      !isInteger(row.outsideReserve, OUTSIDE_MINIMUM[provider], row.verifiedFreeCycleCap) ||
      !isInteger(row.websiteAllocation, spec.units, WEBSITE_HARD_CAP[provider]) ||
      row.websiteAllocation + row.outsideReserve > row.verifiedFreeRemaining) return null;
  if (provider === "crawlgraph" && (!validReleaseId(row.releaseId) || start !== dayStart(start) ||
      new Date(start).getUTCDate() !== 1 || end !== oneMonth(start))) return null;
  if (!Array.isArray(row.allowedProbeIds) || row.allowedProbeIds.length < 1 ||
      row.allowedProbeIds.length > Math.floor(row.websiteAllocation / spec.units) ||
      new Set(row.allowedProbeIds).size !== row.allowedProbeIds.length || row.allowedProbeIds.some(probeId =>
        !createDiscoveryProviderRequest({ provider, probeId, releaseId: row.releaseId }))) return null;
  return Object.freeze({
    provider, start, end, expires, observed, cap: row.verifiedFreeCycleCap, units: row.verifiedPerCallUpperBound,
    allowedProbeIds: Object.freeze([...row.allowedProbeIds]),
    websiteAllocation: row.websiteAllocation, outsideReserve: row.outsideReserve,
    remaining: row.verifiedFreeRemaining, releaseId: provider === "crawlgraph" ? row.releaseId : null,
    approvalRef: row.ownerApprovalRef,
  });
}

export const privateWebsiteDiscoveryProviderStore = Object.freeze({
  async read(key) {
    try { return await readBoundedAuditJson({ key, signal: AbortSignal.timeout(4000), withEtag: true }); }
    catch (error) { if (missing(error)) return null; throw error; }
  },
  async write(key, value, etag) {
    try {
      await writeBoundedAuditJson({ key, payload: value, etag, signal: AbortSignal.timeout(4000) });
      return true;
    } catch (error) { if (conflict(error)) return false; throw error; }
  },
});

function ledgerKey(provider) {
  return `${ROOT}/ledger/${provider}.json`;
}
function verifyState(state, provider) {
  if (!state || state.schemaVersion !== LEDGER_SCHEMA || state.provider !== provider ||
      !Number.isSafeInteger(state.windowStart) || !Number.isSafeInteger(state.windowEnd) ||
      state.windowStart >= state.windowEnd || !isInteger(state.grossReserved, 0, DISCOVERY_PROVIDER_SPECS[provider].maxFree) ||
      !Array.isArray(state.entries) || state.entries.length > MAX_WORK || !Number.isSafeInteger(state.blockUntil)) {
    throw new Error("invalid-provider-ledger");
  }
  const ids = new Set();
  let pending = 0;
  let units = 0;
  for (const row of state.entries) {
    if (!/^[a-f0-9]{64}$/.test(row?.fingerprint ?? "") || ids.has(row.fingerprint) ||
        !["reserved", "observed", "uncertain"].includes(row.state) ||
        !isInteger(row.units, 1, DISCOVERY_PROVIDER_SPECS[provider].maxFree) ||
        !Number.isSafeInteger(row.claimedAt) || row.claimedAt < state.windowStart || row.claimedAt >= state.windowEnd) {
      throw new Error("invalid-provider-ledger");
    }
    if (row.state === "observed" && (!EVIDENCE_STATES.has(row.evidence?.state) || !Number.isSafeInteger(row.completedAt) || !id(row.probeId))) {
      throw new Error("invalid-provider-ledger");
    }
    if (row.state === "reserved") pending += 1;
    ids.add(row.fingerprint);
    units += row.units;
  }
  if (pending > 1 || units !== state.grossReserved) throw new Error("invalid-provider-ledger");
}
function newState(policy) {
  return {
    schemaVersion: LEDGER_SCHEMA, provider: policy.provider,
    windowStart: policy.start, windowEnd: policy.end, grossReserved: 0, entries: [], blockUntil: policy.start,
  };
}
function currentWindowState(existing, policy) {
  if (!existing) return newState(policy);
  verifyState(existing.value, policy.provider);
  const state = structuredClone(existing.value);
  if (state.windowStart === policy.start && state.windowEnd === policy.end) return state;
  if (policy.start < state.windowEnd) return null;
  // A prior cycle with an unresolved transmission is not safe to automatically roll forward.
  if (state.entries.some(row => row.state === "reserved")) return null;
  return newState(policy);
}
function probeIdentity(request, policy) {
  return hash(JSON.stringify([DISCOVERY_PROVIDER_POLICY_VERSION, request.panelVersion, request.provider,
    request.probeId, request.releaseId ?? null, policy.start, policy.end]));
}
function sufficientBudget(state, policy) {
  const cap = Math.min(policy.cap, policy.websiteAllocation, policy.remaining - policy.outsideReserve);
  return state.grossReserved + policy.units <= cap;
}
function observedReceipt(provider, row, cache) {
  const compact = compactRetainedDiscoverySample(provider, row.evidence);
  if (!compact) return fail(provider, "retained_sample_invalid");
  return { provider, status: "retained", cache, probeId: row.probeId, evidenceId: `wdp-${row.fingerprint.slice(0, 18)}`,
    observedAt: utc(row.completedAt), evidence: compact, reservedUnits: row.units };
}

async function reserve({ store, provider, request, policy, now, key }) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await store.read(key);
    const state = currentWindowState(existing, policy);
    if (!state) return { receipt: fail(provider, "quota_window_mismatch_or_unresolved") };
    const fingerprint = probeIdentity(request, policy);
    const prior = state.entries.find(row => row.fingerprint === fingerprint);
    if (prior?.state === "observed") return {
      receipt: prior.completedAt + DAY < now() && provider !== "crawlgraph"
        ? fail(provider, "cached_sample_stale", { observedAt: utc(prior.completedAt) }) : observedReceipt(provider, prior, "cycle-dedup"),
    };
    if (prior) return { receipt: fail(provider, prior.state === "reserved" ? "request_pending" : "charge_uncertain_no_retry") };
    if (state.entries.some(row => row.state === "reserved")) return { receipt: fail(provider, "account_busy_or_unresolved") };
    if (now() < state.blockUntil) return { receipt: fail(provider, "provider_circuit_held", { retryNotBefore: utc(state.blockUntil) }) };
    if (!sufficientBudget(state, policy) || state.entries.length >= MAX_WORK) return { receipt: fail(provider, "protected_quota_limit") };
    if (now() >= policy.expires || now() + RESET_GUARD_MS >= policy.end) return { receipt: fail(provider, "approval_expired") };
    const row = { fingerprint, probeId: request.probeId, units: policy.units, state: "reserved", claimedAt: now() };
    state.grossReserved += row.units;
    state.entries.push(row);
    verifyState(state, provider);
    if (await store.write(key, state, existing?.etag)) return { reservation: row };
  }
  return { receipt: fail(provider, "quota_reservation_contended") };
}
async function finish({ store, provider, key, reservation, result, now }) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await store.read(key);
    verifyState(current?.value, provider);
    const state = structuredClone(current.value);
    const row = state.entries.find(row => row.fingerprint === reservation.fingerprint);
    if (row?.state !== "reserved" || row.claimedAt !== reservation.claimedAt) return fail(provider, "ledger_completion_unverified");
    const completedAt = now();
    const accepted = result?.ok === true ? compactRetainedDiscoverySample(provider, result.evidence) : null;
    if (accepted) Object.assign(row, { state: "observed", completedAt, evidence: accepted });
    else {
      Object.assign(row, { state: "uncertain", completedAt });
      // No retry or refund. Rate limiting honours Retry-After (bounded by the current provider-cycle end).
      // Other ambiguous outcomes hold this account until the recorded reset; a lost worker keeps its reserved entry.
      const retryAfter = isInteger(result?.retryAfterMs, 0, 60 * DAY) ? result.retryAfterMs : 0;
      state.blockUntil = result?.reason === "rate_limited"
        ? Math.max(state.blockUntil, Math.min(state.windowEnd, completedAt + Math.max(MIN_COOLDOWN_MS, retryAfter))) : state.windowEnd;
    }
    verifyState(state, provider);
    if (await store.write(key, state, current.etag)) {
      if (accepted) return observedReceipt(provider, row, "fresh");
      return fail(provider, result?.reason === "rate_limited" ? "rate_limited_no_retry" : "charge_uncertain_no_retry",
        { reservedUnits: row.units, retryNotBefore: utc(state.blockUntil) });
    }
  }
  return fail(provider, "ledger_completion_unverified");
}

export function approvedRuntimeCredential(provider) {
  if (provider === "seo-metrics-api") return process.env.SEO_API_KEY;
  if (provider === "crawlgraph") return process.env.CRAWGRAPH_API_KEY;
  if (provider === "cloro") return process.env.CIORO_API_KEY;
  return undefined;
}

/** Entry point for explicitly authorised runtime operators only; no scheduler, API route or automatic retry. */
export async function runWebsiteDiscoveryProviderSample({ provider, probeId, approvalRef }, {
  configured = process.env.WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED === "true",
  store = privateWebsiteDiscoveryProviderStore, now = Date.now,
  readCredential = approvedRuntimeCredential, send = executeDiscoveryProviderRequest,
} = {}) {
  if (!configured) return fail(provider, "disabled");
  if (!namedDiscoveryProvider(provider) || !id(probeId) || !id(approvalRef)) return fail(provider, "unsupported_or_invalid_request");
  let policy, request, credential, key, reserved;
  try {
    const stored = await store.read(DISCOVERY_PROVIDER_APPROVAL_OBJECT);
    policy = parseDiscoveryProviderApproval(stored?.value, provider, now());
    if (!policy || policy.approvalRef !== approvalRef) return fail(provider, "current_free_plan_gate_unverified");
    request = createDiscoveryProviderRequest({ provider, probeId, releaseId: policy.releaseId });
    if (!request) return fail(provider, "outside_frozen_panel");
    if (!policy.allowedProbeIds.includes(probeId)) return fail(provider, "probe_not_in_owner_approval");
    credential = readCredential(provider);
    if (typeof credential !== "string" || !/^[\x21-\x7e]{12,256}$/.test(credential)) return fail(provider, "credential_not_available");
    key = ledgerKey(provider);
    reserved = await reserve({ store, provider, request, policy, now, key });
  } catch { return fail(provider, "quota_store_unavailable_no_call"); }
  if (!reserved.reservation) return reserved.receipt;
  // A successful compare-and-set alone does not permit a late call across the approval or provider reset boundary.
  if (now() >= policy.expires || now() + RESET_GUARD_MS >= policy.end) return fail(provider, "reserved_not_sent_approval_expired");
  let result;
  try { result = await send({ provider, probeId, releaseId: policy.releaseId, credential, now }); }
  catch { result = null; }
  try { return await finish({ store, provider, key, reservation: reserved.reservation, result, now }); }
  catch { return fail(provider, "ledger_completion_unverified"); }
}

/** Read already retained results without loading approval settings or keys and without calling any provider. */
export async function loadWebsiteDiscoveryRetainedProviderSamples(generatedAt, {
  store = privateWebsiteDiscoveryProviderStore, timeoutMs = 1800,
} = {}) {
  const asOf = timestamp(generatedAt);
  if (asOf === null) return [];
  const period = generatedAt.slice(0, 7);
  return Promise.all(Object.keys(DISCOVERY_PROVIDER_SPECS).map(async provider => {
    let timer;
    try {
      const item = await Promise.race([
        store.read(ledgerKey(provider)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("ledger-read-timeout")), timeoutMs); }),
      ]);
      if (!item) return fail(provider, "not_measured");
      verifyState(item.value, provider);
      const samples = item.value.entries.filter(row => row.state === "observed" && row.completedAt <= asOf &&
        utc(row.completedAt).startsWith(period))
        .map(row => observedReceipt(provider, row, "retained-only")).filter(row => row.status === "retained")
        .slice(0, 20);
      return samples.length ? { provider, status: "retained", samples } : fail(provider, "no_verified_samples_in_this_utc_month");
    } catch { return fail(provider, "retained_provider_evidence_unavailable"); }
    finally { clearTimeout(timer); }
  }));
}
