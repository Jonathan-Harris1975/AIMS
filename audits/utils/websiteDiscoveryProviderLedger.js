import { createHash } from "node:crypto";
import { DISCOVERY_PROVIDER_SPECS, DISCOVERY_PROVIDER_POLICY_VERSION, namedDiscoveryProvider, validReleaseId,
  createDiscoveryProviderRequest, executeDiscoveryProviderRequest, compactRetainedDiscoverySample } from "./websiteDiscoveryProviderAdapters.js";
import { readBoundedAuditJson, writeBoundedAuditJson } from "./publishAuditArtifacts.js";

const POLICY_SCHEMA = "website-discovery-provider-approval/v1";
const LEDGER_SCHEMA = "website-discovery-provider-ledger/v1";
const HISTORY_SCHEMA = "website-discovery-provider-history/v1";
const MAX_MONTH_ROWS = 160;
const ROOT = "audits/evidence/website-discovery/providers/v1";
const DAY = 86_400_000;
const RESET_GUARD_MS = 120_000;
const MAX_WORK = 80;
const MAX_KNOWN_GRAPH_RELEASES = 120;
const MIN_COOLDOWN_MS = 5 * 60_000;
const OUTSIDE_MINIMUM = Object.freeze({ "seo-metrics-api": 10, crawlgraph: 3, cloro: 50 });
const WEBSITE_HARD_CAP = Object.freeze({ "seo-metrics-api": 40, crawlgraph: 5, cloro: 72 });
export const DISCOVERY_PROVIDER_APPROVAL_OBJECT = `${ROOT}/approvals.json`;
const ATTEMPT_STATES = new Set(["reserved", "observed", "uncertain"]);
const EVIDENCE_STATES = new Set(["observed", "not_observed_within_sample", "verified_zero", "partial"]);
const isInteger = (value, lo, hi) => Number.isSafeInteger(value) && value >= lo && value <= hi;
const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const panelId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,48}\/v[1-9]\d{0,5}$/.test(value);
const hash = text => createHash("sha256").update(text).digest("hex");
export const crawlGraphScheduledCredentialFingerprint = credential => typeof credential === "string" &&
  /^[\x21-\x7e]{12,256}$/.test(credential) ? hash("website-discovery-crawlgraph/v1:" + credential) : null;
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
    approvalRef: row.ownerApprovalRef, allowanceEvidenceId: row.allowanceEvidenceId, termsEvidenceId: row.termsEvidenceId,
    scheduledGraphCredential: provider === "crawlgraph" && row.recurrence?.retentionApproved === true &&
      /^[a-f0-9]{64}$/.test(row.recurrence?.credentialFingerprint ?? "") ? row.recurrence.credentialFingerprint : null,
    recurringApprovalRef: row.recurrence?.mode === "scheduled-one-probe" && id(row.recurrence.ownerApprovalRef) &&
      row.recurrence.ownerApprovalRef !== row.ownerApprovalRef ? row.recurrence.ownerApprovalRef : null,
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
function historyKey(provider, period) {
  return `${ROOT}/history/${period}/${provider}.json`;
}
function monthBefore(period) {
  const date = new Date(`${period}-01T00:00:00.000Z`);
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date.toISOString().slice(0, 7);
}
function canonicalReceipt(provider, row, cache) {
  const receipt = observedReceipt(provider, row, cache);
  return receipt.status === "retained" ? receipt : null;
}
function retainedRows(state, provider, period) {
  return state.entries.filter(row => row.state === "observed" && utc(row.completedAt).startsWith(period))
    .map(row => canonicalReceipt(provider, row, "retained-only")).filter(Boolean);
}
function safeHistoryReceipt(provider, period, raw) {
  const evidence = compactRetainedDiscoverySample(provider, raw?.evidence);
  const observed = timestamp(raw?.observedAt);
  if (raw?.provider !== provider || !evidence || !id(raw.probeId) ||
      !/^wdp-[0-9a-f]{18}$/.test(raw?.evidenceId ?? "") || observed === null || !utc(observed).startsWith(period) ||
      !isInteger(raw.reservedUnits, 1, DISCOVERY_PROVIDER_SPECS[provider].maxFree) ||
      !createDiscoveryProviderRequest({ provider, probeId: raw.probeId, releaseId: evidence.releaseId })) return null;
  const panelVersion = panelId(raw.panelVersion) ? raw.panelVersion : null;
  return { provider, status: "retained", cache: "retained-only", probeId: raw.probeId, evidenceId: raw.evidenceId,
    observedAt: utc(observed), panelVersion, evidence, reservedUnits: raw.reservedUnits };
}
function readHistory(item, provider, period) {
  if (!item) return [];
  const data = item.value;
  if (data?.schemaVersion !== HISTORY_SCHEMA || data.provider !== provider || data.period !== period ||
      !Array.isArray(data.samples) || data.samples.length > MAX_MONTH_ROWS) throw new Error("invalid-provider-history");
  const rows = data.samples.map(raw => safeHistoryReceipt(provider, period, raw));
  if (rows.some(row => !row) || new Set(rows.map(row => row.evidenceId)).size !== rows.length) {
    throw new Error("invalid-provider-history");
  }
  return rows;
}
function mergeReceipts(...groups) {
  const merged = new Map();
  for (const row of groups.flat()) {
    const previous = merged.get(row.evidenceId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(row)) throw new Error("conflicting-provider-history");
    merged.set(row.evidenceId, row);
  }
  return [...merged.values()].sort((a, b) => b.observedAt.localeCompare(a.observedAt) || a.evidenceId.localeCompare(b.evidenceId));
}
async function archiveBeforeRollover(store, state) {
  const { provider } = state;
  const periods = new Set(state.entries.filter(row => row.state === "observed").map(row => utc(row.completedAt).slice(0, 7)));
  for (const period of periods) {
    const candidates = retainedRows(state, provider, period);
    const key = historyKey(provider, period);
    let archived = false;
    for (let attempt = 0; attempt < 4 && !archived; attempt += 1) {
      const existing = await store.read(key);
      const previous = readHistory(existing, provider, period);
      const samples = mergeReceipts(previous, candidates);
      if (samples.length > MAX_MONTH_ROWS) throw new Error("provider-history-bounded-limit");
      archived = samples.length === previous.length || await store.write(key, {
        schemaVersion: HISTORY_SCHEMA, provider, period, samples,
      }, existing?.etag);
    }
    if (!archived) throw new Error("provider-history-unverified");
  }
}
function verifyState(state, provider) {
  if (!state || state.schemaVersion !== LEDGER_SCHEMA || state.provider !== provider ||
      !Number.isSafeInteger(state.windowStart) || !Number.isSafeInteger(state.windowEnd) ||
      state.windowStart >= state.windowEnd || !isInteger(state.grossReserved, 0, DISCOVERY_PROVIDER_SPECS[provider].maxFree) ||
      !Array.isArray(state.entries) || state.entries.length > MAX_WORK || !Number.isSafeInteger(state.blockUntil)) {
    throw new Error("invalid-provider-ledger");
  }
  if (Object.hasOwn(state, "knownGraphReleases") && (provider !== "crawlgraph" ||
      !Array.isArray(state.knownGraphReleases) || state.knownGraphReleases.length > MAX_KNOWN_GRAPH_RELEASES ||
      new Set(state.knownGraphReleases).size !== state.knownGraphReleases.length ||
      !state.knownGraphReleases.every(validReleaseId))) throw new Error("invalid-scheduled-graph-release-claims");
  const ids = new Set();
  let pending = 0;
  let units = 0;
  for (const row of state.entries) {
    if (!/^[a-f0-9]{64}$/.test(row?.fingerprint ?? "") || ids.has(row.fingerprint) ||
        (!ATTEMPT_STATES.has(row.state) && !(provider === "crawlgraph" && row.state === "not_sent")) ||
        !isInteger(row.units, 1, DISCOVERY_PROVIDER_SPECS[provider].maxFree) ||
        !Number.isSafeInteger(row.claimedAt) || row.claimedAt < state.windowStart || row.claimedAt >= state.windowEnd) {
      throw new Error("invalid-provider-ledger");
    }
    if (row.state === "observed" && (!EVIDENCE_STATES.has(row.evidence?.state) || !Number.isSafeInteger(row.completedAt) || row.completedAt < row.claimedAt || !id(row.probeId))) {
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
// Preserve observed manual releases (including from older ledger versions)
// for scheduled deduplication without modifying manual grants or dispatch.
function rememberGraphReleases(state, releases) {
  const known = new Set(state.knownGraphReleases ?? []);
  for (const release of releases) {
    if (known.size >= MAX_KNOWN_GRAPH_RELEASES) break;
    if (validReleaseId(release)) known.add(release);
  }
  if (known.size) state.knownGraphReleases = [...known];
}
function currentWindowState(existing, policy) {
  if (!existing) return newState(policy);
  verifyState(existing.value, policy.provider);
  const state = structuredClone(existing.value);
  if (state.windowStart === policy.start && state.windowEnd === policy.end) return state;
  if (policy.start < state.windowEnd) return null;
  // A prior cycle with an unresolved transmission is not safe to automatically roll forward.
  if (state.entries.some(row => row.state === "reserved")) return null;
  const next = newState(policy);
  if (policy.provider === "crawlgraph") {
    if (state.knownGraphReleases) next.knownGraphReleases = state.knownGraphReleases;
    rememberGraphReleases(next, state.entries.filter(row => row.state === "observed").map(row => row.evidence?.releaseId));
  }
  return next;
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
    observedAt: utc(row.completedAt), panelVersion: panelId(row.panelVersion) ? row.panelVersion : null, evidence: compact, reservedUnits: row.units };
}

async function reserve({ store, provider, request, policy, now, key, scheduledGraphGuard }) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await store.read(key);
    const state = currentWindowState(existing, policy);
    if (!state) return { receipt: fail(provider, "quota_window_mismatch_or_unresolved") };
    if (scheduledGraphGuard) {
      if (!scheduledGraphGuard()) return { receipt: fail(provider, "scheduled_slot_closed") };
      // A Common Crawl graph is immutable for this panel. Keep both successful
      // and uncertain scheduled attempts across billing windows; a reset is
      // never another reason to query the same release.
      if (state.knownGraphReleases?.includes(request.releaseId) || existing?.value.entries.some(row =>
        row.state === "observed" && row.evidence?.releaseId === request.releaseId)) {
        return { receipt: { provider, status: "no_work", reason: "release_already_attempted_or_retained" } };
      }
      if ((state.knownGraphReleases?.length ?? 0) >= MAX_KNOWN_GRAPH_RELEASES) {
        return { receipt: fail(provider, "scheduled_release_claim_limit") };
      }
    }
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
    // Archive only before the conditional replacement of a resolved previous cycle.
    // A vanished/ambiguous archive write cannot make a paid call eligible.
    if (existing && existing.value.windowStart !== state.windowStart) await archiveBeforeRollover(store, existing.value);
    const claimedAt = now();
    if (claimedAt >= policy.expires || claimedAt + RESET_GUARD_MS >= policy.end || (scheduledGraphGuard && !scheduledGraphGuard())) {
      return { receipt: fail(provider, "approval_expired") };
    }
    const row = { fingerprint, probeId: request.probeId, panelVersion: request.panelVersion,
      units: policy.units, state: "reserved", claimedAt };
    state.grossReserved += row.units;
    state.entries.push(row);
    if (scheduledGraphGuard) (state.knownGraphReleases ??= []).push(request.releaseId);
    verifyState(state, provider);
    if (await store.write(key, state, existing?.etag)) return { reservation: row };
  }
  return { receipt: fail(provider, "quota_reservation_contended") };
}
async function finish({ store, provider, key, reservation, result, now, notSent = false }) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await store.read(key);
    verifyState(current?.value, provider);
    const state = structuredClone(current.value);
    const row = state.entries.find(row => row.fingerprint === reservation.fingerprint);
    if (row?.state !== "reserved" || row.claimedAt !== reservation.claimedAt) return fail(provider, "ledger_completion_unverified");
    const completedAt = now();
    const accepted = result?.ok === true ? compactRetainedDiscoverySample(provider, result.evidence) : null;
    if (notSent) Object.assign(row, { state: "not_sent", completedAt });
    else if (accepted) {
      Object.assign(row, { state: "observed", completedAt, evidence: accepted });
      if (provider === "crawlgraph") rememberGraphReleases(state, [accepted.releaseId]);
    }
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
      if (notSent) return fail(provider, "reserved_not_sent_approval_changed");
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
export async function runWebsiteDiscoveryProviderSample({ provider, probeId, approvalRef, recurring = false }, {
  configured = process.env.WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED === "true",
  recurringConfigured = process.env.WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED === "true",
  store = privateWebsiteDiscoveryProviderStore, now = Date.now,
  readCredential = approvedRuntimeCredential, send = executeDiscoveryProviderRequest, scheduledGraphGuard = null,
} = {}) {
  if (!configured) return fail(provider, "disabled");
  if (recurring && !recurringConfigured) return fail(provider, "recurrence_disabled");
  if (!namedDiscoveryProvider(provider) || !id(probeId) || !id(approvalRef)) return fail(provider, "unsupported_or_invalid_request");
  if (scheduledGraphGuard && (provider !== "crawlgraph" || !recurring || !scheduledGraphGuard())) {
    return fail(provider, "scheduled_slot_closed");
  }
  let policy, request, credential, key, reserved;
  try {
    const stored = await store.read(DISCOVERY_PROVIDER_APPROVAL_OBJECT);
    policy = parseDiscoveryProviderApproval(stored?.value, provider, now());
    const expectedRef = recurring ? policy?.recurringApprovalRef : policy?.approvalRef;
    if (!expectedRef || expectedRef !== approvalRef || (scheduledGraphGuard && (policy.websiteAllocation !== 1 || !policy.scheduledGraphCredential))) {
      return fail(provider, "current_free_plan_gate_unverified");
    }
    request = createDiscoveryProviderRequest({ provider, probeId, releaseId: policy.releaseId });
    if (!request) return fail(provider, "outside_frozen_panel");
    if (!policy.allowedProbeIds.includes(probeId)) return fail(provider, "probe_not_in_owner_approval");
    credential = readCredential(provider);
    if (typeof credential !== "string" || !/^[\x21-\x7e]{12,256}$/.test(credential)) return fail(provider, "credential_not_available");
    if (scheduledGraphGuard && crawlGraphScheduledCredentialFingerprint(credential) !== policy.scheduledGraphCredential) {
      return fail(provider, "current_free_plan_gate_unverified");
    }
    key = ledgerKey(provider);
    reserved = await reserve({ store, provider, request, policy, now, key, scheduledGraphGuard });
  } catch { return fail(provider, "quota_store_unavailable_no_call"); }
  if (!reserved.reservation) return reserved.receipt;
  if (scheduledGraphGuard) {
    let current;
    try { current = parseDiscoveryProviderApproval((await store.read(DISCOVERY_PROVIDER_APPROVAL_OBJECT))?.value, provider, now()); }
    catch { /* Failure to verify the exact grant is a pre-send veto. */ }
    if (!current || JSON.stringify(current) !== JSON.stringify(policy) || !scheduledGraphGuard() ||
        readCredential(provider) !== credential || now() >= policy.expires || now() + RESET_GUARD_MS >= policy.end) {
      try { return await finish({ store, provider, key, reservation: reserved.reservation, now, notSent: true }); }
      catch { return fail(provider, "ledger_completion_unverified"); }
    }
  }
  // A successful compare-and-set alone does not permit a late call across the approval or provider reset boundary.
  if (now() >= policy.expires || now() + RESET_GUARD_MS >= policy.end) return fail(provider, "reserved_not_sent_approval_expired");
  let result;
  try { result = await send({ provider, probeId, releaseId: policy.releaseId, credential, now }); }
  catch { result = null; }
  try { return await finish({ store, provider, key, reservation: reserved.reservation, result, now }); }
  catch { return fail(provider, "ledger_completion_unverified"); }
}

/** Inspect the current cycle only. A plan is a non-authorising preview, not an execution grant. */
export async function planWebsiteDiscoveryProviderCycle(provider, {
  configured = false, recurringApprovalRef = null,
  store = privateWebsiteDiscoveryProviderStore, now = Date.now,
} = {}) {
  if (!configured) return fail(provider, "planning_disabled");
  if (!namedDiscoveryProvider(provider)) return fail(provider, "unsupported_provider");
  try {
    const at = now();
    const stored = await store.read(DISCOVERY_PROVIDER_APPROVAL_OBJECT);
    const policy = parseDiscoveryProviderApproval(stored?.value, provider, at);
    if (!policy || (recurringApprovalRef !== null && policy.recurringApprovalRef !== recurringApprovalRef)) {
      return fail(provider, "current_free_plan_gate_unverified");
    }
    const existing = await store.read(ledgerKey(provider));
    const state = currentWindowState(existing, policy);
    if (!state) return fail(provider, "quota_window_mismatch_or_unresolved");
    if (now() >= policy.expires || now() + RESET_GUARD_MS >= policy.end) return fail(provider, "approval_expired");
    const room = Math.min(policy.cap, policy.websiteAllocation, policy.remaining - policy.outsideReserve) - state.grossReserved;
    const ready = now() >= state.blockUntil && !state.entries.some(entry => entry.state === "reserved");
    const wouldFit = ready ? Math.min(Math.floor(room / policy.units), MAX_WORK - state.entries.length) : 0;
    let available = Math.max(0, wouldFit);
    const probes = policy.allowedProbeIds.map(probeId => {
      const request = createDiscoveryProviderRequest({ provider, probeId, releaseId: policy.releaseId });
      const prior = state.entries.find(entry => entry.fingerprint === probeIdentity(request, policy));
      if (prior) {
        const stale = prior.state === "observed" && provider !== "crawlgraph" && prior.completedAt + DAY < at;
        return { probeId, disposition: stale ? "stale_no_refresh" : prior.state };
      }
      const fits = available > 0;
      if (fits) available -= 1;
      return { probeId, disposition: fits ? "fits_verified_cycle_if_separately_admitted" : "held" };
    });
    return {
      provider, status: "preview_only", windowStart: utc(policy.start), windowEnd: utc(policy.end),
      grossReserved: state.grossReserved, outsideReserve: policy.outsideReserve, unitsPerSample: policy.units,
      probes, ...(!ready ? { reason: "account_busy_or_circuit_held" } : {}),
    };
  } catch { return fail(provider, "quota_store_unavailable_no_call"); }
}
/** Trusted runtime entry point only; an existing manual sample grant never permits scheduled transmission. */
export async function runWebsiteDiscoveryRecurringProbe({ provider, approvalRef }, deps = {}) {
  const { recurringConfigured = process.env.WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED === "true",
    configured = process.env.WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED === "true",
    store = privateWebsiteDiscoveryProviderStore, now = Date.now } = deps;
  if (!configured || !recurringConfigured) return fail(provider, "recurrence_disabled");
  if (!namedDiscoveryProvider(provider) || !id(approvalRef)) return fail(provider, "unsupported_or_invalid_request");
  const plan = await planWebsiteDiscoveryProviderCycle(provider, { configured: true, recurringApprovalRef: approvalRef, store, now });
  if (plan.status !== "preview_only") return plan;
  const next = plan.probes.find(probe => probe.disposition === "fits_verified_cycle_if_separately_admitted");
  if (!next) return { provider, status: "no_work", reason: plan.reason ?? "no_new_approved_probe_fits" };
  // Re-read the exact approval and reserve via the original singleton CAS. Preview is not an execution grant.
  return runWebsiteDiscoveryProviderSample({ provider, probeId: next.probeId, approvalRef, recurring: true },
    { ...deps, configured, recurringConfigured, store, now });
}
function compareRetained(provider, current, prior) {
  const distinct = prior && current.evidenceId !== prior.evidenceId && current.observedAt > prior.observedAt;
  if (!distinct || !current.panelVersion || current.panelVersion !== prior.panelVersion) {
    return { state: "unavailable", reason: "no_compatible_prior_probe" };
  }
  const a = current.evidence, b = prior.evidence;
  const basis = { priorEvidenceId: prior.evidenceId, priorObservedAt: prior.observedAt };
  if (provider === "seo-metrics-api" && a.state === "observed" && b.state === "observed" &&
      a.checkedDepth === a.plannedDepth && b.checkedDepth === b.plannedDepth &&
      a.checkedDepth === b.checkedDepth && a.observedUrl === b.observedUrl) {
    return { ...basis, state: "observed", basis: "same_probe_url_and_depth_organic_rank",
      positionDifference: a.organicPosition - b.organicPosition };
  }
  if (provider === "crawlgraph" && a.releaseId !== b.releaseId) {
    return { ...basis, state: "observed", basis: "same_owned_domain_different_graph_snapshot_totals_not_live_link_change",
      previousReleaseId: b.releaseId, currentReleaseId: a.releaseId, domainCountDifference: a.snapshotDomainCount - b.snapshotDomainCount };
  }
  if (provider === "cloro" && a.state !== "partial" && b.state !== "partial" &&
      [a.ownedInlineCitation, b.ownedInlineCitation].every(value => ["observed", "not_observed_within_sample"].includes(value))) {
    return { ...basis, state: "observed", basis: "single_google_ai_mode_inline_citation_samples_not_visibility_rate",
      priorInlineCitation: b.ownedInlineCitation, currentInlineCitation: a.ownedInlineCitation };
  }
  return { ...basis, state: "unavailable", reason: "incompatible_observations" };
}

/** Read already retained results without loading approval settings or keys and without calling any provider. */
export async function loadWebsiteDiscoveryRetainedProviderSamples(generatedAt, {
  store = privateWebsiteDiscoveryProviderStore, timeoutMs = 1800,
} = {}) {
  const asOf = timestamp(generatedAt);
  if (asOf === null) return [];
  const period = generatedAt.slice(0, 7);
  const priorPeriod = monthBefore(period);
  return Promise.all(Object.keys(DISCOVERY_PROVIDER_SPECS).map(async provider => {
    let timer;
    try {
      const [item, history, priorHistory] = await Promise.race([
        Promise.all([
          store.read(ledgerKey(provider)),
          store.read(historyKey(provider, period)),
          store.read(historyKey(provider, priorPeriod)).catch(() => null),
        ]),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("ledger-read-timeout")), timeoutMs); }),
      ]);
      if (!item && !history) return fail(provider, "not_measured");
      if (item) verifyState(item.value, provider);
      const current = item ? retainedRows(item.value, provider, period) : [];
      const samples = mergeReceipts(current, readHistory(history, provider, period))
        .filter(row => timestamp(row.observedAt) <= asOf).slice(0, 20);
      if (!samples.length) return fail(provider, "no_verified_samples_in_this_utc_month");
      let prior = [];
      try {
        prior = mergeReceipts(item ? retainedRows(item.value, provider, priorPeriod) : [], readHistory(priorHistory, provider, priorPeriod));
      } catch { /* Bad comparison data must not erase valid current observations. */ }
      const comparisons = samples.map(sample => ({
        probeId: sample.probeId, evidenceId: sample.evidenceId,
        ...compareRetained(provider, sample, prior.find(row => row.probeId === sample.probeId)),
      }));
      return { provider, status: "retained", samples, comparisons };
    } catch { return fail(provider, "retained_provider_evidence_unavailable"); }
    finally { clearTimeout(timer); }
  }));
}
