import { createHash } from "node:crypto";
import panels from "../../config/website-discovery-panels.json" with { type: "json" };
import { sharedDiscoveryQuotaEnabled } from "../../services/shared/utils/sharedDiscoveryProviderQuota.js";
import { privateWebsiteDiscoveryProviderStore as defaultStore } from "./websiteDiscoveryProviderLedger.js";

const PROVIDER = "serpapi";
const ROOT = "audits/evidence/website-discovery/collection/v1";
export const SERPAPI_WEBSITE_POLICY_KEY = `${ROOT}/serpapi-free-website-policy.json`;
export const SERPAPI_WEBSITE_LEDGER_KEY = `${ROOT}/serpapi-free-website-ledger.json`;
const QUERY = panels.search.find(row => row.id === "S01")?.query;
const DAY = 86400000;
const MIN = 60000;
const COOLDOWN = 28 * DAY;
const POLICY_FIELDS = ["schemaVersion", "scope", "ownerApprovalRef", "permissionEvidenceRef", "keyFingerprint",
  "accountFingerprint", "approvedAt", "expiresAt", "revoked", "freeOnly", "allowSharedFreeExhaustion",
  "internalUseOnly", "maxSearchesPerRenewalDate", "cooldownDays"];
const ref = /^[A-Za-z0-9_-]{1,64}$/;
const hex = /^[a-f0-9]{64}$/;
const iso = t => new Date(t).toISOString();
const day = t => iso(t).slice(0, 10);
const hash = (tag, value) => createHash("sha256").update(tag + ":" + value).digest("hex");
const match = (value, pattern) => typeof value === "string" && pattern.test(value);
const validKey = value => match(value, /^[A-Za-z0-9_-]{20,192}$/);
export const serpApiWebsiteKeyFingerprint = value => validKey(value) ? hash("serpapi-website-key/v1", value) : null;
export const serpApiWebsiteAccountFingerprint = value => match(value, /^[A-Za-z0-9_-]{12,80}$/)
  ? hash("serpapi-website-account/v1", value) : null;

export const serpApiFreeWebsiteEnabled = env => env.WEBSITE_DISCOVERY_SERPAPI_STANDING_ENABLED === "true";

function policy(doc, key, ownerRef, at) {
  const p = doc?.value;
  if (!p || Array.isArray(p) || Object.keys(p).length !== POLICY_FIELDS.length ||
      !POLICY_FIELDS.every(k => Object.hasOwn(p, k)) || p.schemaVersion !== "website-discovery-serpapi-free-website/v1" ||
      p.scope !== "s01-gb-organic-top10-owned-ebooks" || !doc.etag || p.revoked !== false ||
      !match(ownerRef, ref) || p.ownerApprovalRef !== ownerRef || !match(p.permissionEvidenceRef, ref) ||
      p.keyFingerprint !== serpApiWebsiteKeyFingerprint(key) || !match(p.accountFingerprint, hex) ||
      p.freeOnly !== true || p.allowSharedFreeExhaustion !== true || p.internalUseOnly !== true ||
      p.maxSearchesPerRenewalDate !== 1 || p.cooldownDays !== 28 ||
      !match(p.approvedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) ||
      !match(p.expiresAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)) return null;
  const start = Date.parse(p.approvedAt), end = Date.parse(p.expiresAt);
  if (!(start <= at && at < end && end - start <= 90 * DAY) ||
      iso(start) !== p.approvedAt || iso(end) !== p.expiresAt) return null;
  return { revision: doc.etag, accountFingerprint: p.accountFingerprint, expiresAt: end, identity: JSON.stringify(p) };
}

function providerDate(value, now) {
  if (!match(value, /^\d{4}-\d\d-\d\d$/)) return null;
  const t = Date.parse(value);
  if (!Number.isFinite(t) || day(t) !== value) return null;
  // This is an opaque cycle marker, never a claimed UTC billing instant.
  if (t < Date.parse(day(now)) || t > now + 35 * DAY) return null;
  return value;
}

async function getJson(send, url, max, timeout) {
  const response = await send(url.toString(), {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(timeout), headers: { Accept: "application/json" },
  });
  if (!response.ok || !response.body || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) return null;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function freeAllowance(data, p, at) {
  if (data?.plan_name !== "Free Plan" || data.plan_monthly_price !== 0 ||
      (data.account_status != null && data.account_status !== "Active") ||
      serpApiWebsiteAccountFingerprint(data.account_id) !== p.accountFingerprint ||
      data.searches_per_month !== 250 || data.extra_credits !== 0 ||
      !Number.isSafeInteger(data.plan_searches_left) || data.plan_searches_left < 0 || data.plan_searches_left > 250 ||
      data.total_searches_left !== data.plan_searches_left) return null;
  const renewal = providerDate(data.plan_renewal_date, at);
  return renewal ? { renewal, remaining: data.plan_searches_left } : null;
}

function rank(data) {
  const params = data?.search_parameters;
  if (data?.search_metadata?.status !== "Success" || !params || params.engine !== "google" ||
      params.q !== QUERY || params.gl !== "gb" || params.hl !== "en" ||
      !Array.isArray(data.organic_results) || data.organic_results.length < 10 || data.organic_results.length > 40) return null;
  const seen = new Map();
  for (const row of data.organic_results) {
    if (!Number.isSafeInteger(row?.position) || row.position < 1 || row.position > 100 ||
        seen.has(row.position) || typeof row.link !== "string" || row.link.length > 1200) return null;
    let u;
    try { u = new URL(row.link); } catch { return null; }
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password) return null;
    seen.set(row.position, u.origin === "https://jonathan-harris.online" && u.pathname === "/ebooks/" && !u.search && !u.hash);
  }
  for (let i = 1; i <= 10; i += 1) if (!seen.has(i)) return null;
  for (let i = 1; i <= 10; i += 1) if (seen.get(i)) return { value: i };
  return { value: null };
}

function validLedger(item, p, at) {
  const l = item?.value;
  return l?.schemaVersion === "serpapi-free-website-ledger/v1" && item.etag &&
    l.accountFingerprint === p.accountFingerprint && match(l.renewal, /^\d{4}-\d\d-\d\d$/) &&
    Number.isSafeInteger(l.at) && l.at <= at && ["reserved", "retained", "uncertain", "not_sent"].includes(l.state);
}

// Replaces only the Website SerpApi lane in explicit standing mode. Outreach
// keeps its existing route; no change to its calls, setting or admission.
export async function runSerpApiFreeWebsite({ provider, slotDate } = {}, {
  env = process.env, now = Date.now, store = defaultStore, send = fetch,
} = {}) {
  const bad = reason => ({ ok: false, status: "unavailable", reason });
  const good = status => ({ ok: true, provider: PROVIDER, slotDate, status });
  if (provider !== PROVIDER || slotDate !== day(now()) || !QUERY) return bad("invalid_slot");
  const start = Date.parse(slotDate) + (21 * 60 + 15) * MIN;
  const end = start + 30 * MIN;
  const inSlot = () => new Date(start).getUTCDay() === 2 && now() >= start && now() < end;
  const enabled = () => serpApiFreeWebsiteEnabled(env) && env.WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED === "true" &&
    !sharedDiscoveryQuotaEnabled(PROVIDER, env);
  if (!enabled()) return bad("disabled");
  if (!inSlot()) return bad("invalid_slot");
  const k = env.API_SERP_KEY;
  const owner = env.WEBSITE_DISCOVERY_SERPAPI_RECURRING_APPROVAL_REF;
  const readPolicy = async () => policy(await store.read(SERPAPI_WEBSITE_POLICY_KEY), k, owner, now());
  const runtime = () => enabled() && inSlot() && env.API_SERP_KEY === k &&
    env.WEBSITE_DISCOVERY_SERPAPI_RECURRING_APPROVAL_REF === owner;
  if (!validKey(k)) return bad("approval_unavailable");
  try {
    const grant = await readPolicy();
    if (!grant || !runtime()) return bad("approval_unavailable");
    const slot = `${ROOT}/slots/${slotDate}/${PROVIDER}.json`;
    if (!await store.write(slot, { schemaVersion: "website-discovery-slot/v1", provider: PROVIDER, slotDate, claimedAt: iso(now()) }, null)) return good("duplicate");
    const check = async () => {
      if (!runtime()) return false;
      const p = await readPolicy();
      return p?.revision === grant.revision && p.identity === grant.identity && runtime();
    };
    const old = await store.read(SERPAPI_WEBSITE_LEDGER_KEY);
    if (old && !validLedger(old, grant, now())) return bad("collection_unavailable");
    if (old?.value.state === "reserved") return bad("collection_unavailable");
    if (old && now() - old.value.at < COOLDOWN) return good("no_work");
    if (!await check()) return bad("approval_unavailable");
    const accountUrl = new URL("https://serpapi.com/account.json");
    accountUrl.searchParams.set("api_key", k);
    const budget = freeAllowance(await getJson(send, accountUrl, 16384, 5000), grant, now());
    if (!budget) return bad("approval_unavailable");
    if (budget.remaining === 0 || (old && budget.renewal <= old.value.renewal)) return good("no_work");
    if (!await check()) return bad("approval_unavailable");
    const claim = { schemaVersion: "serpapi-free-website-ledger/v1", accountFingerprint: grant.accountFingerprint,
      renewal: budget.renewal, state: "reserved", at: now() };
    if (!await store.write(SERPAPI_WEBSITE_LEDGER_KEY, claim, old?.etag ?? null)) return good("duplicate");
    const settle = async state => {
      const latest = await store.read(SERPAPI_WEBSITE_LEDGER_KEY);
      return validLedger(latest, grant, now()) && JSON.stringify(latest.value) === JSON.stringify(claim) &&
        await store.write(SERPAPI_WEBSITE_LEDGER_KEY, { ...claim, state }, latest.etag);
    };
    if (now() - claim.at > 5000 || !await check() || now() - claim.at > 5000) {
      await settle("not_sent");
      return bad("approval_unavailable");
    }
    const url = new URL("https://serpapi.com/search.json");
    url.search = new URLSearchParams({
      api_key: k, engine: "google", q: QUERY, gl: "gb", hl: "en", google_domain: "google.co.uk", no_cache: "true",
    }).toString();
    let sample = null;
    try { sample = rank(await getJson(send, url, 524288, 10000)); } catch { /* Never retry the reserved unit. */ }
    if (!sample || !runtime()) { await settle("uncertain"); return bad("collection_unavailable"); }
    const observedAt = iso(now());
    const pointer = `${ROOT}/monthly/${slotDate.slice(0, 7)}/${PROVIDER}.json`;
    const observation = { schemaVersion: "website-discovery-observation/v1", provider: PROVIDER, slotDate, observedAt,
      sourceEvidenceId: `serpapi-s01-${slotDate}`, checked: 10, planned: 10, value: sample.value };
    const previous = await store.read(pointer);
    if (previous && (!previous.etag || previous.value?.schemaVersion !== observation.schemaVersion ||
        previous.value?.provider !== PROVIDER || typeof previous.value?.slotDate !== "string" ||
        previous.value.slotDate >= slotDate)) {
      await settle("uncertain");
      return bad("collection_unavailable");
    }
    if (!await check() || !await store.write(pointer, observation, previous?.etag ?? null)) {
      await settle("uncertain");
      return bad("collection_unavailable");
    }
    return await settle("retained") ? good("retained") : bad("collection_unavailable");
  } catch { return bad("collection_unavailable"); }
}
