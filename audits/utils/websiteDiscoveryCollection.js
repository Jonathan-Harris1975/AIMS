import { createHash, createPrivateKey } from "node:crypto";
import panels from "../../config/website-discovery-panels.json" with { type: "json" };
import { sharedDiscoveryQuotaEnabled } from "../../services/shared/utils/sharedDiscoveryProviderQuota.js";
import { approvedRuntimeCredential, privateWebsiteDiscoveryProviderStore, runWebsiteDiscoveryProviderSample, runWebsiteDiscoveryRecurringProbe } from "./websiteDiscoveryProviderLedger.js";

import { crawlerStandingSlotDeadline, parseCrawlerStandingPolicy, verifyCrawlerFreeAdmission } from "./cloudflareCrawlerStandingAdmission.js";

export const COLLECTION_ROOT = "audits/evidence/website-discovery/collection/v1";
export const COLLECTION_APPROVAL_KEY = `${COLLECTION_ROOT}/owned-source-approvals.json`;
export const CRAWLER_STANDING_POLICY_KEY = `${COLLECTION_ROOT}/cloudflare-ua-standing-policy.json`;
const UA_STANDING_FLAG = "WEBSITE_DISCOVERY_CF_UA_STANDING_RENEWAL_ENABLED";
const DAY = 86_400_000;
const CRAWLGRAPH = "crawlgraph";
const CRAWLGRAPH_FLAG = "WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_ENABLED";
function isCrawlGraphSlot(slotDate, at) {
  const midnight = Date.parse(slotDate);
  return new Date(midnight).getUTCDay() === 5 && at >= midnight + (9 * 60 + 40) * 60_000 &&
    at < midnight + (10 * 60 + 10) * 60_000;
}
const TIMEOUT_MS = 7_000;
const MAX_BODY = 192 * 1024;
const OWN_ORIGIN = "https://jonathan-harris.online";
const OWN_HOST = new URL(OWN_ORIGIN).hostname;
const INSPECTION_URL = OWN_ORIGIN + "/";
const SERP_PANEL = panels.search.find(item => item.id === "S01");
const CRAWLER_DETECTION_IDS = [123815556, 126255384];
const SELF_IDENTIFIED_CRAWLER = "cloudflare-self-identified-crawler";
const VERIFIED_CRAWLER = "cloudflare-crawler";
const isCrawler = provider => provider === SELF_IDENTIFIED_CRAWLER || provider === VERIFIED_CRAWLER;
const SCOPED_SEARCH_CONSOLE = "https://www.googleapis.com/auth/webmasters.readonly";
export const WEBSITE_COLLECTION_PROVIDERS = Object.freeze([
  "seo-metrics-api", "cloro", CRAWLGRAPH, "serpapi", "openpagerank", VERIFIED_CRAWLER, SELF_IDENTIFIED_CRAWLER, "google-index-inspection",
]);
const LEGACY = new Set(["seo-metrics-api", "cloro"]);
const SHARED = new Set(["serpapi", "openpagerank"]);
const OWNED = new Set([VERIFIED_CRAWLER, SELF_IDENTIFIED_CRAWLER, "google-index-inspection"]);
const REF_NAMES = Object.freeze({
  "seo-metrics-api": "WEBSITE_DISCOVERY_SEO_RECURRING_APPROVAL_REF",
  cloro: "WEBSITE_DISCOVERY_CLORO_RECURRING_APPROVAL_REF",
  [CRAWLGRAPH]: "WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_APPROVAL_REF",
  serpapi: "WEBSITE_DISCOVERY_SERPAPI_RECURRING_APPROVAL_REF",
  openpagerank: "WEBSITE_DISCOVERY_OPENPAGERANK_RECURRING_APPROVAL_REF",
  [VERIFIED_CRAWLER]: "WEBSITE_DISCOVERY_CRAWLER_RECURRING_APPROVAL_REF",
  [SELF_IDENTIFIED_CRAWLER]: "WEBSITE_DISCOVERY_CRAWLER_UA_RECURRING_APPROVAL_REF",
  "google-index-inspection": "WEBSITE_DISCOVERY_INDEX_RECURRING_APPROVAL_REF",
});
const iso = n => new Date(n).toISOString();
const day = n => iso(n).slice(0, 10);
const opaque = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const token = value => typeof value === "string" && /^[\x21-\x7e]{20,2048}$/.test(value) &&
  !/^(?:changeme|placeholder|replace[-_]?me|example|test)/i.test(value);
const validDate = value => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && day(Date.parse(value)) === value;
const validTime = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && iso(Date.parse(value)) === value;
const count = (n, max = 1e9) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const bad = (provider, slotDate, reason = "collection_unavailable") => ({ ok: false, provider, slotDate, status: "unavailable", reason });
const receipt = (provider, slotDate, status) => ({ ok: true, provider, slotDate, status });
const claimedKey = (provider, slotDate) => `${COLLECTION_ROOT}/slots/${slotDate}/${provider}.json`;
const pointerKey = (provider, period) => `${COLLECTION_ROOT}/monthly/${period}/${provider}.json`;
const PUBLISHABLE = new Set([...SHARED, ...OWNED]);

function readOnlyGoogleKey(value) {
  if (typeof value !== "string" || value.length > 8192) return false;
  try {
    const key = createPrivateKey(value.replace(/\\n/g, "\n"));
    return key.asymmetricKeyType === "rsa" && key.asymmetricKeyDetails?.modulusLength >= 2048;
  } catch { return false; }
}

function scopeFor(provider, env) {
  if (isCrawler(provider)) {
    const zone = env.WEBSITE_DISCOVERY_CF_ZONE_ID;
    const filters = provider === VERIFIED_CRAWLER ? "verified-detections" : "self-identified-gptbot-ua-v1";
    return typeof zone === "string" && /^[a-f0-9]{32}$/.test(zone) && token(env.WEBSITE_DISCOVERY_CF_ANALYTICS_TOKEN)
      ? `${zone}:${OWN_HOST}:${filters}` : null;
  }
  if (provider === "google-index-inspection") {
    const email = env.WEBSITE_DISCOVERY_SEARCH_CONSOLE_CLIENT_EMAIL;
    const key = env.WEBSITE_DISCOVERY_SEARCH_CONSOLE_PRIVATE_KEY;
    return typeof email === "string" && /^[a-z0-9._-]+@[a-z0-9.-]+\.iam\.gserviceaccount\.com$/i.test(email) && readOnlyGoogleKey(key)
      ? `${INSPECTION_URL}:inspect-root:${email}` : null;
  }
  return null;
}

export function ownedCollectionApproval(document, provider, scope, approvalRef, at) {
  if (document?.schemaVersion !== "website-discovery-owned-read-approvals/v1" || !scope ||
      !Array.isArray(document.sources) || document.sources.length > OWNED.size) return null;
  const matches = document.sources.filter(row => row?.provider === provider);
  const row = matches.length === 1 && matches[0];
  if (!row || row.scope !== scope || typeof row.ownerApprovalRef !== "string" || row.ownerApprovalRef !== approvalRef ||
      !opaque(row.entitlementEvidenceRef) || !opaque(row.permissionEvidenceRef) ||
      row.noAdditionalSpend !== true || row.readOnly !== true || row.outputUseApproved !== true ||
      !validTime(row.checkedAt) || !validTime(row.expiresAt) || Date.parse(row.checkedAt) > at ||
      Date.parse(row.expiresAt) <= at || Date.parse(row.expiresAt) - Date.parse(row.checkedAt) > DAY ||
      row.maxQueriesPerUtcDay !== 1) return null;
  return Object.freeze({
    expiresAt: Date.parse(row.expiresAt), checkedAt: Date.parse(row.checkedAt),
    entitlementEvidenceRef: row.entitlementEvidenceRef, permissionEvidenceRef: row.permissionEvidenceRef,
  });
}

async function boundedJson(url, bearer, body, send, signal = AbortSignal.timeout(TIMEOUT_MS)) {
  if (!token(bearer)) return null;
  const response = await send(url, { method: body === undefined ? "GET" : "POST", redirect: "error", signal,
    headers: { authorization: `Bearer ${bearer}`, accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_BODY ||
      !/^application\/json\b/i.test(response.headers.get("content-type") || "")) return null;
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const row = await reader.read();
      if (row.done) break;
      size += row.value.byteLength;
      if (size > MAX_BODY) return null;
      chunks.push(row.value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readCrawlerSample({ provider, slotDate, env, send, checkOwnedAdmission, signal }) {
  const start = iso(Date.parse(slotDate) - DAY);
  const end = iso(Date.parse(slotDate));
  const zone = env.WEBSITE_DISCOVERY_CF_ZONE_ID;
  // Cloudflare AI Crawl Control GraphQL: bot detection IDs require already
  // entitled Bot Management. Free-plan User-Agent evidence is a separate,
  // explicitly self-identified sample: a header can be spoofed.
  const verified = provider === VERIFIED_CRAWLER;
  const identityFilter = verified ? `botDetectionIds_hasany: [${CRAWLER_DETECTION_IDS.join(",")}]` : 'userAgent_like: "%GPTBot%"';
  const query = `{ viewer { zones(filter: { zoneTag: "${zone}" }) { zoneTag httpRequestsAdaptiveGroups(
    filter: { datetime_geq: "${start}", datetime_lt: "${end}", requestSource: "eyeball",
      clientRequestHTTPHost: "${OWN_HOST}", ${identityFilter} }, limit: 2
  ) { count } } } }`;
  if (!await checkOwnedAdmission() || signal?.aborted) return null;
  const json = await boundedJson("https://api.cloudflare.com/client/v4/graphql",
    env.WEBSITE_DISCOVERY_CF_ANALYTICS_TOKEN, { query }, send, signal);
  if (json?.errors != null && (!Array.isArray(json.errors) || json.errors.length)) return null;
  const zones = json?.data?.viewer?.zones;
  if (!Array.isArray(zones) || zones.length !== 1 || zones[0]?.zoneTag !== zone) return null;
  const rows = zones[0].httpRequestsAdaptiveGroups;
  if (!Array.isArray(rows)) return null;
  if (!verified && rows.length === 0) return { value: null, checked: 1, planned: 1 };
  return rows.length === 1 && count(rows[0]?.count) ? { value: rows[0].count, checked: 1, planned: 1 } : null;
}

async function getSearchConsoleToken(env) {
  const { google } = await import("googleapis");
  const client = new google.auth.JWT({
    email: env.WEBSITE_DISCOVERY_SEARCH_CONSOLE_CLIENT_EMAIL,
    key: env.WEBSITE_DISCOVERY_SEARCH_CONSOLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    scopes: [SCOPED_SEARCH_CONSOLE],
  });
  return (await client.getAccessToken()).token;
}

async function readGoogleIndexState({ env, send, acquireGoogleToken, checkOwnedAdmission }) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  if (!await checkOwnedAdmission() || signal.aborted) return null;
  let abort;
  const authTimeout = new Promise(resolve => {
    abort = () => resolve(null);
    signal.addEventListener("abort", abort, { once: true });
  });
  let googleToken;
  try { googleToken = await Promise.race([acquireGoogleToken(env), authTimeout]); }
  finally { signal.removeEventListener("abort", abort); }
  if (signal.aborted || !await checkOwnedAdmission() || signal.aborted) return null;
  const json = await boundedJson("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", googleToken, {
    siteUrl: INSPECTION_URL, inspectionUrl: INSPECTION_URL, languageCode: "en-GB",
  }, send, signal);
  const evidence = json?.inspectionResult?.indexStatusResult;
  if (evidence?.verdict === "PASS" && evidence.googleCanonical === INSPECTION_URL) {
    return { value: 1, checked: 1, planned: 1 };
  }
  if (evidence?.verdict === "NEUTRAL" && evidence.googleCanonical == null) {
    return { value: 0, checked: 1, planned: 1 };
  }
  return null;
}

function inspectOwnedOrganic(res) {
  const rows = res?.evidence?.rows;
  if (res?.status !== "observed" || !Array.isArray(rows) || rows.length > 30 || !rows.length || res.evidence.partial === true) return null;
  const verified = new Map();
  for (const row of rows) {
    if (!count(row?.position, 100) || row.position === 0 || verified.has(row.position)) return null;
    let url;
    try { url = new URL(row.link); } catch { return null; }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    verified.set(row.position, url.origin === OWN_ORIGIN && !url.search && !url.hash ? url.pathname : null);
  }
  if (Array.from({ length: 10 }, (_, i) => i + 1).some(position => !verified.has(position))) return null;
  const match = [...verified].filter(([position, pathname]) => position <= 10 && pathname === SERP_PANEL?.landingPath)
    .sort(([left], [right]) => left - right)[0];
  return { value: match?.[0] ?? null, checked: 10, planned: 10 };
}
function inspectAuthority(res) {
  const value = res?.evidence?.page_rank_decimal;
  return res?.status === "observed" && typeof value === "number" && Number.isFinite(value) &&
    value >= 0 && value <= 10 ? { value, checked: 1, planned: 1 } : null;
}

export async function runWebsiteScheduledCollection({
  provider, slotDate,
} = {}, {
  env = process.env, now = Date.now, store = privateWebsiteDiscoveryProviderStore,
  send = fetch, acquireGoogleToken = getSearchConsoleToken, runLegacy = runWebsiteDiscoveryRecurringProbe,
  runCrawlGraph = runWebsiteDiscoveryProviderSample,
  loadShared = () => import("../../services/shared/utils/sharedDiscoveryProviders.js"),
} = {}) {
  if (!WEBSITE_COLLECTION_PROVIDERS.includes(provider) || !validDate(slotDate) || slotDate !== day(now())) {
    return bad(null, null, "invalid_slot");
  }
  if (env.WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED !== "true") return bad(provider, slotDate, "disabled");
  const approvalRef = env[REF_NAMES[provider]];
  if (!opaque(approvalRef)) return bad(provider, slotDate, "approval_unavailable");
  if ((LEGACY.has(provider) || provider === CRAWLGRAPH) && (env.WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED !== "true" ||
      env.WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED !== "true")) return bad(provider, slotDate, "disabled");
  if (SHARED.has(provider) && !sharedDiscoveryQuotaEnabled(provider, env)) return bad(provider, slotDate, "disabled");
  const checkCrawlGraphRuntime = () => isCrawlGraphSlot(slotDate, now()) &&
    env.WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED === "true" && env[CRAWLGRAPH_FLAG] === "true" &&
    env.WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED === "true" && env.WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED === "true" &&
    env[REF_NAMES[CRAWLGRAPH]] === approvalRef;
  if (provider === CRAWLGRAPH) {
    if (env[CRAWLGRAPH_FLAG] !== "true") return bad(provider, slotDate, "disabled");
    if (!isCrawlGraphSlot(slotDate, now())) return bad(provider, slotDate, "invalid_slot");
  }
  try {
    const usesStandingPolicy = provider === SELF_IDENTIFIED_CRAWLER && env[UA_STANDING_FLAG] === "true";
    const standingEnd = usesStandingPolicy ? crawlerStandingSlotDeadline(slotDate) : null;
    if (usesStandingPolicy && (!standingEnd || now() < standingEnd - 30 * 60_000 || now() >= standingEnd)) {
      return bad(provider, slotDate, "invalid_slot");
    }
    let approval = null;
    let scope = null;
    let ownedEnv = null;
    if (OWNED.has(provider)) {
      const names = isCrawler(provider) ? ["WEBSITE_DISCOVERY_CF_ZONE_ID", "WEBSITE_DISCOVERY_CF_ANALYTICS_TOKEN"] :
        ["WEBSITE_DISCOVERY_SEARCH_CONSOLE_CLIENT_EMAIL", "WEBSITE_DISCOVERY_SEARCH_CONSOLE_PRIVATE_KEY"];
      // Make provider requests from the exact runtime credential and scope
      // first checked, never from a replacement that appeared during CAS or OAuth.
      ownedEnv = Object.freeze(Object.fromEntries(names.map(name => [name, env[name]])));
      scope = scopeFor(provider, ownedEnv);
      approval = await readOwnedApproval();
      if (!approval) return bad(provider, slotDate, "approval_unavailable");
    }
    async function readOwnedApproval() {
      if (usesStandingPolicy) return parseCrawlerStandingPolicy(await store.read(CRAWLER_STANDING_POLICY_KEY), scope, approvalRef, now());
      const doc = await store.read(COLLECTION_APPROVAL_KEY);
      return ownedCollectionApproval(doc?.value, provider, scope, approvalRef, now());
    }
    const beforeSend = () => day(now()) === slotDate && (!approval || now() < approval.expiresAt) &&
      (!usesStandingPolicy || (now() >= standingEnd - 30 * 60_000 && now() < standingEnd));
    let ownedGrantLost = false;
    const unchangedRuntime = () => beforeSend() && env.WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED === "true" &&
      env[REF_NAMES[provider]] === approvalRef && Object.keys(ownedEnv).every(name => env[name] === ownedEnv[name]) &&
      (provider !== SELF_IDENTIFIED_CRAWLER || usesStandingPolicy === (env[UA_STANDING_FLAG] === "true"));
    const checkOwnedAdmission = async () => {
      if (ownedGrantLost || !unchangedRuntime()) { ownedGrantLost = true; return false; }
      const current = await readOwnedApproval();
      // An unrelated edit to another provider can coexist with this grant,
      // but rotation or renewal of this very grant cannot inherit its slot.
      ownedGrantLost = !current || !unchangedRuntime() || Object.keys(approval).some(key => current[key] !== approval[key]);
      return !ownedGrantLost;
    };
    const key = claimedKey(provider, slotDate);
    // If-None-Match: * owns the one day/provider attempt across replicas.
    // A lost acknowledgement or process crash consumes the slot; never rerun it.
    if (!beforeSend()) return bad(provider, slotDate, "slot_expired");
    if (!await store.write(key, { schemaVersion: "website-discovery-slot/v1", provider, slotDate, claimedAt: iso(now()) }, null)) {
      return receipt(provider, slotDate, "duplicate");
    }
    if (!beforeSend()) return bad(provider, slotDate, "slot_expired");
    if (provider === CRAWLGRAPH) {
      const result = await runCrawlGraph({ provider, probeId: "owned-graph", approvalRef, recurring: true }, {
        configured: true, recurringConfigured: true, store, now,
        readCredential: env === process.env ? approvedRuntimeCredential : () => env.CRAWLGRAPH_API_KEY,
        scheduledGraphGuard: checkCrawlGraphRuntime,
      });
      if (result?.status === "retained") return receipt(provider, slotDate, result.cache === "fresh" ? "retained" : "no_work");
      if (result?.status === "no_work") return receipt(provider, slotDate, "no_work");
      return bad(provider, slotDate, result?.reason === "current_free_plan_gate_unverified" ? "approval_unavailable" : "collection_unavailable");
    }
    if (LEGACY.has(provider)) {
      const result = await runLegacy({ provider, approvalRef });
      if (["retained", "no_work"].includes(result?.status)) return receipt(provider, slotDate, result.status);
      return bad(provider, slotDate);
    }
    let data;
    let sourceReceipt = null;
    if (usesStandingPolicy) {
      // No persisted renewal of the 24h grants. Derive a short-lived
      // admission only after the CAS and fresh successful provider checks.
      const deadline = Math.min(now() + 15_000, standingEnd, approval.expiresAt);
      const signal = AbortSignal.timeout(Math.max(0, deadline - now()));
      const live = () => now() < deadline && !signal.aborted;
      const providerCheck = async () => live() && await checkOwnedAdmission() && live();
      const proof = await verifyCrawlerFreeAdmission({ policy: approval, zone: ownedEnv.WEBSITE_DISCOVERY_CF_ZONE_ID, now,
        check: providerCheck, get: url => boundedJson(url, ownedEnv.WEBSITE_DISCOVERY_CF_ANALYTICS_TOKEN, undefined, send, signal) });
      if (!proof || !live()) return bad(provider, slotDate, "approval_unavailable");
      const fresh = async () => now() < proof.tokenExpires && await providerCheck() && now() < proof.tokenExpires;
      data = await readCrawlerSample({ provider, slotDate, env: ownedEnv, send, checkOwnedAdmission: fresh, signal });
      if (data && !await fresh()) return bad(provider, slotDate, "approval_unavailable");
    } else if (isCrawler(provider)) {
      data = await readCrawlerSample({ provider, slotDate, env: ownedEnv, send, checkOwnedAdmission });
    } else if (provider === "google-index-inspection") {
      data = await readGoogleIndexState({ env: ownedEnv, send, acquireGoogleToken, checkOwnedAdmission });
    } else {
      if (!sharedDiscoveryQuotaEnabled(provider, env)) return bad(provider, slotDate, "disabled");
      const shared = await loadShared();
      if (!beforeSend()) return bad(provider, slotDate, "slot_expired");
      if (!sharedDiscoveryQuotaEnabled(provider, env)) return bad(provider, slotDate, "disabled");
      const result = provider === "serpapi"
        ? await shared.readSharedSerpOrganic({ lane: "website", query: SERP_PANEL.query, market: "GB", approvalRef })
        : await shared.readSharedOpenPageRank({ lane: "website", domain: OWN_HOST, approvalRef });
      data = provider === "serpapi" ? inspectOwnedOrganic(result) : inspectAuthority(result);
      if (data && validTime(result.observedAt) && typeof result.evidenceId === "string" &&
          /^[a-z0-9_-]{1,100}$/i.test(result.evidenceId) && Date.parse(result.observedAt) <= now()) {
        // A cache reuse keeps its original provider time and evidence ID. Do
        // not promote a prior day's request into today's separate observation.
        if (!result.observedAt.startsWith(slotDate)) return receipt(provider, slotDate, "no_work");
        sourceReceipt = { observedAt: result.observedAt, sourceEvidenceId: result.evidenceId };
      } else {
        data = null;
      }
    }
    if (ownedGrantLost) return bad(provider, slotDate, "approval_unavailable");
    if (!data || day(now()) !== slotDate) return bad(provider, slotDate);
    const value = { schemaVersion: "website-discovery-observation/v1", provider, slotDate, observedAt: iso(now()), ...sourceReceipt, ...data };
    const storedKey = pointerKey(provider, slotDate.slice(0, 7));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latest = await store.read(storedKey);
      if (latest && (!projectObservation(latest.value, provider) || !latest.etag)) return bad(provider, slotDate);
      if (latest?.value.slotDate >= slotDate) return receipt(provider, slotDate, "retained");
      if (await store.write(storedKey, value, latest?.etag ?? null)) return receipt(provider, slotDate, "retained");
    }
    return bad(provider, slotDate);
  } catch {
    return bad(provider, slotDate);
  }
}

const REPORT = Object.freeze({
  serpapi: { kind: "keyword", provider: "serpapi", method: "uk-organic-top10", cohortId: "s01-uk-discovery-v1", scopeId: "owned-ebooks" },
  openpagerank: { kind: "authority", provider: "openpagerank", method: "vendor-domain-score", cohortId: "own-domain-v1", scopeId: "owned-root" },
  [VERIFIED_CRAWLER]: { kind: "crawler", provider: "cloudflare-ai-crawl-control", method: "verified-crawler-adaptive-groups", cohortId: "detection-set-v1", scopeId: "owned-root" },
  [SELF_IDENTIFIED_CRAWLER]: { kind: "crawler", provider: "cloudflare-self-identified-ua", method: "self-identified-gptbot-ua-adaptive-groups", cohortId: "gptbot-ua-v1", scopeId: "owned-root" },
  "google-index-inspection": { kind: "indexing", provider: "google-search-console-inspection", method: "exact-canonical-index-state", cohortId: "owned-root-property-v1", scopeId: "owned-root" },
});
function projectObservation(raw, provider) {
  if (!PUBLISHABLE.has(provider) || raw?.schemaVersion !== "website-discovery-observation/v1" ||
      raw.provider !== provider || !validDate(raw.slotDate) || !validTime(raw.observedAt) ||
      !raw.observedAt.startsWith(raw.slotDate)) return null;
  if (SHARED.has(provider) && (typeof raw.sourceEvidenceId !== "string" || !/^[a-z0-9_-]{1,100}$/i.test(raw.sourceEvidenceId))) return null;
  const form = REPORT[provider];
  const n = provider === "serpapi" ? 10 : 1;
  if (raw.checked !== n || raw.planned !== n) return null;
  if (provider === "serpapi" ? raw.value !== null && (!count(raw.value, 10) || raw.value < 1) :
      provider === "openpagerank" ? typeof raw.value !== "number" || !Number.isFinite(raw.value) || raw.value < 0 || raw.value > 10 :
      !(provider === SELF_IDENTIFIED_CRAWLER && raw.value === null) &&
        !count(raw.value, provider === "google-index-inspection" ? 1 : 1e9)) return null;
  const isRequestCount = isCrawler(provider);
  // Crawler counts cover the closed UTC day; other surfaces are point
  // observations and must not be presented as a daily measurement window.
  const end = Date.parse(isRequestCount ? raw.slotDate : raw.observedAt);
  const start = end - (isRequestCount ? DAY : 1);
  return { kind: form.kind, provider: form.provider, current: {
    evidenceId: `wdc-${createHash("sha256").update(`${provider}|${raw.sourceEvidenceId ?? raw.slotDate + "|" + raw.observedAt}`).digest("hex").slice(0, 16)}`,
    cohortId: form.cohortId, scopeId: form.scopeId, method: form.method,
    market: provider === "serpapi" ? "GB" : "global", locale: provider === "serpapi" ? "en-GB" : "not_applicable",
    // The shared request does not carry a verified device receipt.
    device: "not_applicable", start: iso(start), end: iso(end), observedAt: raw.observedAt,
    checked: n, planned: n, reason: raw.value === null ? "out_of_sample" : "verified",
    state: raw.value === null ? "not_observed_within_sample" : raw.value === 0 ? "verified_zero" : "observed", value: raw.value,
  } };
}

export async function loadWebsiteCollectedObservations(generatedAt, { store = privateWebsiteDiscoveryProviderStore } = {}) {
  if (!validTime(generatedAt)) return [];
  const period = generatedAt.slice(0, 7);
  const priorMonth = iso(Date.parse(`${period}-01`) - DAY).slice(0, 7);
  async function read(provider, month) {
    try {
      const raw = (await store.read(pointerKey(provider, month)))?.value;
      if (typeof raw?.slotDate !== "string" || !raw.slotDate.startsWith(month) || raw.observedAt > generatedAt) return null;
      return projectObservation(raw, provider);
    } catch { return null; }
  }
  const rows = await Promise.all([...PUBLISHABLE].map(async provider => {
    const [current, prior] = await Promise.all([read(provider, period), read(provider, priorMonth)]);
    return current ? { ...current, ...(prior ? { baseline: prior.current } : {}) } : null;
  }));
  return rows.filter(Boolean);
}
