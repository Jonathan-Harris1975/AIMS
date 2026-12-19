import { createHash } from "node:crypto";
import { readBoundedAuditJson, writeBoundedAuditJson } from "../../../audits/utils/publishAuditArtifacts.js";

const ROOT = "audits/evidence/shared-discovery-quota/v1";
export const SHARED_DISCOVERY_APPROVAL_KEY = `${ROOT}/approvals.json`;
const APPROVAL_SCHEMA = "shared-discovery-approvals/v1";
const LEDGER_SCHEMA = "shared-discovery-ledger/v1";
const SAMPLE_SCHEMA = "shared-discovery-sample/v1";
const DAY = 86_400_000;
const RESET_GUARD_MS = 120_000;
const MAX_ROWS = 250;
const MAX_SAMPLE_BYTES = 32_768;
const CAS_ATTEMPTS = 4;
const LANES = ["website", "outreach"];
const SURFACES = Object.freeze({ serpapi: ["google-organic"], openpagerank: ["current-bulk", "legacy-domain"] });
const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const digest = value => createHash("sha256").update(value).digest("hex");
const sha = (tag, ...parts) => digest(JSON.stringify([tag, ...parts]));
const unavailable = reason => ({ status: "unavailable", reason });

function runtimeQuotaFlags() {
  return {
    SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED: process.env.SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED,
    SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED: process.env.SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED,
    SHARED_DISCOVERY_OPENPAGERANK_QUOTA_ENABLED: process.env.SHARED_DISCOVERY_OPENPAGERANK_QUOTA_ENABLED,
  };
}

export function sharedDiscoveryQuotaEnabled(provider, env = runtimeQuotaFlags()) {
  const both = env?.SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED === "true";
  if (provider === "serpapi") return both || env?.SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED === "true";
  if (provider === "openpagerank") return both || env?.SHARED_DISCOVERY_OPENPAGERANK_QUOTA_ENABLED === "true";
  return false;
}
const permittedSurface = (provider, operation) => Object.hasOwn(SURFACES, provider) && SURFACES[provider].includes(operation);
const credentialValid = credential => typeof credential === "string" && /^[\x21-\x7e]{12,256}$/.test(credential);
export const sharedDiscoveryCredentialFingerprint = credential =>
  credentialValid(credential) ? sha("shared-discovery-credential/v1", credential) : null;
export function sharedDiscoveryRequestKey(provider, operation, identity) {
  if (!permittedSurface(provider, operation) || !Array.isArray(identity) || !identity.length || identity.length > 10 ||
      identity.some(value => !(typeof value === "string" || Number.isSafeInteger(value) || value === null))) return null;
  const json = JSON.stringify(identity);
  if (Buffer.byteLength(json) > 512) return null;
  return sha("shared-discovery-request/v1", provider, operation, identity);
}

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
  const n = Date.parse(value);
  return Number.isSafeInteger(n) && new Date(n).toISOString().replace(".000Z", "Z") === value.replace(".000Z", "Z") ? n : null;
}

export function parseSharedDiscoveryApproval(value, { provider, operation, credential, now, fixedEgressFingerprint }) {
  if (!permittedSurface(provider, operation) || !credentialValid(credential) || !Number.isSafeInteger(now) ||
      value?.schemaVersion !== APPROVAL_SCHEMA || !Array.isArray(value.providers) || value.providers.length > 2) return null;
  const candidates = value.providers.filter(row => row?.provider === provider);
  if (candidates.length !== 1) return null;
  const row = candidates[0];
  const start = timestamp(row.windowStart);
  const end = timestamp(row.windowEnd);
  const checked = timestamp(row.checkedAt);
  const expires = timestamp(row.expiresAt);
  if (row.operation !== operation || !id(row.accountRef) || !id(row.allowanceEvidenceRef) || !id(row.termsEvidenceRef) ||
      !id(row.ownerApprovalRef) || !["provider_dashboard", "provider_api_readback"].includes(row.allowanceEvidenceType) ||
      row.credentialFingerprint !== sharedDiscoveryCredentialFingerprint(credential) ||
      row.active !== true || row.freeOnly !== true || row.noOveragesOrPaidBalance !== true ||
      row.allAccountUsageAccountedFor !== true || row.outputUseApproved !== true || row.retentionApproved !== true ||
      (provider === "openpagerank" && operation === "current-bulk" && row.runtimeAddressVerified !== true) ||
      [start, end, checked, expires].some(at => at === null) || !(start <= checked && checked <= now && now < expires && expires <= end) ||
      end - start < 15 * DAY || end - start > 32 * DAY || expires - checked > DAY ||
      now < start + RESET_GUARD_MS || now + RESET_GUARD_MS >= end ||
      row.verifiedPerOperationUpperBound !== 1 || !integer(row.verifiedFreeCycleCap, 1, 100_000) ||
      !integer(row.verifiedFreeRemaining, 1, row.verifiedFreeCycleCap) ||
      !integer(row.outsideReserve, 1, row.verifiedFreeRemaining)) return null;
  const allocations = row.allocations;
  if (!integer(allocations?.website, 1, MAX_ROWS) || !integer(allocations?.outreach, 1, MAX_ROWS) ||
      allocations.website + allocations.outreach > MAX_ROWS ||
      allocations.website + allocations.outreach + row.outsideReserve > row.verifiedFreeRemaining ||
      !Array.isArray(row.allowedWebsiteRequestKeys) || !row.allowedWebsiteRequestKeys.length ||
      row.allowedWebsiteRequestKeys.length > allocations.website ||
      new Set(row.allowedWebsiteRequestKeys).size !== row.allowedWebsiteRequestKeys.length ||
      !row.allowedWebsiteRequestKeys.every(hex)) return null;
  if (fixedEgressFingerprint !== undefined) {
    const window = new Date(start);
    const utcMonthStart = Date.UTC(window.getUTCFullYear(), window.getUTCMonth(), 1);
    const utcMonthEnd = Date.UTC(window.getUTCFullYear(), window.getUTCMonth() + 1, 1);
    if (provider !== "openpagerank" || operation !== "current-bulk" ||
        !hex(fixedEgressFingerprint) || row.fixedEgressFingerprint !== fixedEgressFingerprint ||
        start !== utcMonthStart || end !== utcMonthEnd || allocations.website + allocations.outreach > 100) return null;
  }
  // Use normalized fields for revocation/refresh checking after reservation.
  return { provider, operation, start, end, checked, expires, accountRef: row.accountRef,
    credentialFingerprint: row.credentialFingerprint, allowanceEvidenceRef: row.allowanceEvidenceRef,
    termsEvidenceRef: row.termsEvidenceRef, ownerApprovalRef: row.ownerApprovalRef, cap: row.verifiedFreeCycleCap,
    remaining: row.verifiedFreeRemaining, reserve: row.outsideReserve, allocations: { website: allocations.website, outreach: allocations.outreach },
    keys: row.allowedWebsiteRequestKeys };
}

export const privateSharedDiscoveryStore = Object.freeze({
  async read(key) {
    try { return await readBoundedAuditJson({ key, signal: AbortSignal.timeout(3500), withEtag: true }); }
    catch (error) {
      if (error?.$metadata?.httpStatusCode === 404 || ["NoSuchKey", "NotFound"].includes(error?.name)) return null;
      throw error;
    }
  },
  async write(key, value, etag) {
    try {
      await writeBoundedAuditJson({ key, payload: value, etag, signal: AbortSignal.timeout(3500) });
      return true;
    } catch (error) {
      if ([409, 412].includes(error?.$metadata?.httpStatusCode)) return false;
      throw error;
    }
  },
});

const eligible = (policy, lane, requestKey, approvalRef) => policy && (lane === "outreach" ||
  (approvalRef === policy.ownerApprovalRef && policy.keys.includes(requestKey)));

function initialState(policy) {
  return { schemaVersion: LEDGER_SCHEMA, provider: policy.provider, operation: policy.operation, accountRef: policy.accountRef,
    credentialFingerprint: policy.credentialFingerprint, start: policy.start, end: policy.end,
    initialGrossCap: Math.min(MAX_ROWS, policy.cap, policy.remaining - policy.reserve),
    initialAllocations: policy.allocations, rows: [] };
}

function verifyLedger(state, provider) {
  if (state?.schemaVersion !== LEDGER_SCHEMA || state.provider !== provider || !id(state.accountRef) ||
      !hex(state.credentialFingerprint) || !permittedSurface(provider, state.operation) ||
      !Number.isSafeInteger(state.start) || !Number.isSafeInteger(state.end) || state.start >= state.end ||
      !integer(state.initialGrossCap, 1, MAX_ROWS) || !integer(state.initialAllocations?.website, 1, MAX_ROWS) ||
      !integer(state.initialAllocations?.outreach, 1, MAX_ROWS) || !Array.isArray(state.rows) ||
      state.rows.length > state.initialGrossCap || state.rows.length > MAX_ROWS) throw new Error("invalid-shared-quota-state");
  const requestKeys = new Set();
  const lanes = { website: 0, outreach: 0 };
  let pending = 0;
  for (const row of state.rows) {
    if (!hex(row?.key) || requestKeys.has(row.key) || !LANES.includes(row.lane) ||
        !integer(row.claimedAt, state.start, state.end - 1) || !["reserved", "observed", "uncertain", "not_sent"].includes(row.state) ||
        (row.state === "observed" && (!Number.isSafeInteger(row.observedAt) || row.observedAt < row.claimedAt)) ||
        (row.state === "not_sent" && (!Number.isSafeInteger(row.completedAt) || row.completedAt < row.claimedAt))) {
      throw new Error("invalid-shared-quota-receipt");
    }
    requestKeys.add(row.key);
    lanes[row.lane] += 1;
    if (row.state === "reserved") pending += 1;
  }
  if (pending > 1 || LANES.some(lane => lanes[lane] > state.initialAllocations[lane])) throw new Error("invalid-shared-quota-claims");
}

function selectCycle(item, policy) {
  if (!item) return initialState(policy);
  const previous = item.value;
  verifyLedger(previous, policy.provider);
  if (policy.start >= previous.end) {
    if (previous.rows.some(row => row.state === "reserved")) return null;
    return initialState(policy);
  }
  if (previous.start !== policy.start || previous.end !== policy.end ||
      previous.accountRef !== policy.accountRef || previous.operation !== policy.operation ||
      previous.credentialFingerprint !== policy.credentialFingerprint) return null;
  return structuredClone(previous);
}

const sampleId = (policy, requestKey) => sha("shared-discovery-sample/v1", policy.provider, policy.start, policy.end, requestKey);
const samplePath = id => `${ROOT}/samples/${id}.json`;
const approvalIdentity = policy => JSON.stringify(policy);

async function reserve({ store, ledgerKey, requestKey, provider, getPolicy, lane, now }) {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
    const policy = await getPolicy();
    if (!policy) return unavailable("verified_free_shared_approval_required");
    const item = await store.read(ledgerKey);
    const state = selectCycle(item, policy);
    if (!state) return unavailable("shared_window_mismatch_or_unresolved");
    const prior = state.rows.find(row => row.key === requestKey);
    if (prior?.state === "observed") return { prior, policy };
    if (prior?.state === "not_sent") return unavailable("shared_not_sent_no_retry");
    if (prior || state.rows.some(row => row.state === "reserved" || row.state === "uncertain")) {
      return unavailable("shared_account_busy_or_uncertain");
    }
    const count = state.rows.filter(row => row.lane === lane).length;
    const cap = Math.min(state.initialGrossCap, policy.cap, policy.remaining - policy.reserve);
    if (state.rows.length >= cap || count >= Math.min(state.initialAllocations[lane], policy.allocations[lane])) {
      return unavailable("shared_quota_exhausted");
    }
    const claimedAt = now();
    if (!integer(claimedAt, policy.checked, policy.expires - 1) || claimedAt + RESET_GUARD_MS >= policy.end) {
      return unavailable("shared_approval_expired");
    }
    const row = { key: requestKey, lane, claimedAt, state: "reserved" };
    state.rows.push(row);
    verifyLedger(state, provider);
    // False is a positively identified precondition conflict. Throws abort without any send.
    if (await store.write(ledgerKey, state, item?.etag) === true) return { row, policy };
  }
  return unavailable("shared_quota_contention");
}

async function finish({ store, ledgerKey, policy, row, evidence, now, notSent = false }) {
  const id = sampleId(policy, row.key);
  const observedAt = now();
  if (evidence) {
    // Publish compact evidence first, commit the ledger receipt second. A lost write never grants retry.
    const object = { schemaVersion: SAMPLE_SCHEMA, provider: policy.provider, id, observedAt, evidence };
    if (await store.write(samplePath(id), object) !== true) return unavailable("shared_receipt_unverified");
  }
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
    const item = await store.read(ledgerKey);
    const state = selectCycle(item, policy);
    const current = state?.rows.find(value => value.key === row.key);
    if (current?.state !== "reserved" || current.claimedAt !== row.claimedAt || current.lane !== row.lane) {
      return unavailable("shared_completion_unverified");
    }
    current.state = notSent ? "not_sent" : evidence ? "observed" : "uncertain";
    if (notSent) current.completedAt = observedAt;
    if (evidence) current.observedAt = observedAt;
    verifyLedger(state, policy.provider);
    if (await store.write(ledgerKey, state, item?.etag) === true) return evidence
      ? { status: "observed", cache: "fresh", evidenceId: id, observedAt: new Date(observedAt).toISOString(), evidence }
      : unavailable(notSent ? "shared_reserved_not_sent" : "shared_charge_uncertain_no_retry");
  }
  return unavailable("shared_completion_unverified");
}

async function readRetained({ store, policy, row, validateRetained, now }) {
  const id = sampleId(policy, row.key);
  if (now() - row.observedAt >= DAY || row.observedAt > now()) return unavailable("shared_sample_stale");
  const item = (await store.read(samplePath(id)))?.value;
  if (item?.schemaVersion !== SAMPLE_SCHEMA || item.id !== id || item.provider !== policy.provider ||
      item.observedAt !== row.observedAt || !item.evidence || typeof item.evidence !== "object" ||
      Buffer.byteLength(JSON.stringify(item.evidence)) > MAX_SAMPLE_BYTES) return unavailable("shared_receipt_unverified");
  const evidence = validateRetained(item.evidence);
  if (!evidence) return unavailable("shared_receipt_unverified");
  return { status: "observed", cache: "shared-reuse", evidenceId: id, observedAt: new Date(row.observedAt).toISOString(), evidence };
}

export async function runSharedDiscoveryProvider({
  provider, operation, lane, identity, credential, approvalRef, send, project, validateRetained, fixedEgressFingerprint,
}, {
  configured, store = privateSharedDiscoveryStore, now = Date.now,
} = {}) {
  const enabled = () => configured === undefined ? sharedDiscoveryQuotaEnabled(provider) : configured === true;
  if (!enabled()) return unavailable("shared_quota_disabled");
  const requestKey = sharedDiscoveryRequestKey(provider, operation, identity);
  if (!requestKey || !LANES.includes(lane) || typeof send !== "function" || typeof project !== "function" ||
      typeof validateRetained !== "function") return unavailable("shared_request_invalid");
  const getPolicy = async () => {
    if (!enabled()) return null;
    const stored = await store.read(SHARED_DISCOVERY_APPROVAL_KEY);
    const policy = parseSharedDiscoveryApproval(stored?.value, { provider, operation, credential, now: now(), fixedEgressFingerprint });
    return enabled() && eligible(policy, lane, requestKey, approvalRef) ? policy : null;
  };
  const ledgerKey = `${ROOT}/ledger/${provider}.json`;
  try {
    const { row, prior, policy, ...rest } = await reserve({ store, ledgerKey, requestKey, provider, getPolicy, lane, now });
    if (prior) {
      const active = await getPolicy();
      return active && approvalIdentity(active) === approvalIdentity(policy) ? await readRetained({ store, policy, row: prior, validateRetained, now })
        : unavailable("shared_approval_changed");
    }
    if (!row) return rest;
    const current = await getPolicy();
    if (!current || !enabled() || approvalIdentity(current) !== approvalIdentity(policy) ||
        now() >= policy.expires || now() + RESET_GUARD_MS >= policy.end) {
      // This branch runs strictly before the transport. A confirmed CAS records why the charged
      // reservation cannot retry; a failed or ambiguous CAS must not grant another attempt.
      return await finish({ store, ledgerKey, policy, row, evidence: null, now, notSent: true });
    }
    let evidence = null;
    try {
      const candidate = validateRetained(project(await send()));
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        const serial = JSON.stringify(candidate);
        if (serial && Buffer.byteLength(serial) <= MAX_SAMPLE_BYTES) evidence = JSON.parse(serial);
      }
    } catch { /* An unknown provider result is never grounds for retry or refund. */ }
    return await finish({ store, ledgerKey, policy, row, evidence, now });
  } catch { return unavailable("shared_store_unavailable_no_retry"); }
}
