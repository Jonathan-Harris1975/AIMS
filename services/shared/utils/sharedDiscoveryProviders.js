import axios from "axios";
import net from "node:net";
import { runSharedDiscoveryProvider, sharedDiscoveryRequestKey } from "./sharedDiscoveryProviderQuota.js";
import { OPEN_PAGE_RANK_BASE, resolveOpenPageRankFixie } from "./openPageRankFixie.js";
const http = axios.create({ timeout: 15_000, maxRedirects: 0, maxContentLength: 2_000_000, maxBodyLength: 8_192 });
const caps = { maxRedirects: 0, maxContentLength: 2_000_000, maxBodyLength: 8_192 };
const unavailable = reason => ({ status: "unavailable", reason });
const safeText = (value, max) => typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";

function requestQuery(value) {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) return "";
  const clean = value.trim().replace(/ {2,}/g, " ");
  return clean.length <= 220 && Buffer.byteLength(clean) <= 380 ? clean : "";
}
function requestDomain(value) {
  if (typeof value !== "string") return null;
  const domain = value.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  if (domain.length > 253 || net.isIP(domain) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(domain) ||
      /\.(?:localhost|local|invalid|internal|onion)$/.test(domain)) return null;
  return domain;
}
function resultLink(value) {
  if (typeof value !== "string" || value.length > 1000) return null;
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port || !requestDomain(url.hostname)) return null;
    url.search = "";
    url.hash = "";
    return url.href.length <= 460 ? url.href : null;
  } catch { return null; }
}
function projectOrganic(data) {
  const success = String(data?.search_metadata?.status || "").toLowerCase() === "success";
  const fullyEmpty = String(data?.search_information?.organic_results_state || "").toLowerCase() === "fully empty";
  if (!success) return null;
  if (fullyEmpty && (!Array.isArray(data.organic_results) || !data.organic_results.length)) return { fullyEmpty: true, rows: [] };
  if (data.error || !Array.isArray(data.organic_results) || !data.organic_results.length) return null;
  const rows = [];
  const positions = new Set();
  let malformed = false;
  for (const item of data.organic_results.slice(0, 30)) {
    const link = resultLink(item?.link), position = item?.position;
    if (!link || !Number.isSafeInteger(position) || position < 1 || position > 100 || positions.has(position)) {
      malformed = true;
      continue;
    }
    positions.add(position);
    rows.push({ position, link, title: safeText(item.title, 120), snippet: safeText(item.snippet, 200), date: safeText(item.date, 60) });
  }
  return rows.length ? { fullyEmpty: false, partial: malformed || data.organic_results.length > 30, rows } : null;
}
function retainedOrganic(value) {
  if (value?.fullyEmpty === true && Array.isArray(value.rows) && value.rows.length === 0) {
    return { fullyEmpty: true, rows: [] };
  }
  if (value?.fullyEmpty !== false || typeof value.partial !== "boolean" ||
      !Array.isArray(value.rows) || value.rows.length < 1 || value.rows.length > 30) return null;
  const safe = projectOrganic({ search_metadata: { status: "success" }, organic_results: value.rows });
  return safe && !safe.partial && safe.rows.length === value.rows.length ? { ...safe, partial: value.partial } : null;
}
function retainedAuthority(value) {
  if (value?.page_rank_decimal === null && value.rank === null) return { page_rank_decimal: null, rank: null };
  if (typeof value?.page_rank_decimal !== "number" || !Number.isFinite(value.page_rank_decimal) ||
      value.page_rank_decimal < 0 || value.page_rank_decimal > 10 ||
      (value.rank !== null && !(Number.isSafeInteger(value.rank) && value.rank > 0))) return null;
  return { page_rank_decimal: value.page_rank_decimal, rank: value.rank };
}
function projectAuthority(data, operation, domain) {
  const results = operation === "current-bulk" ? data?.results : data?.response;
  if (!Array.isArray(results) || results.length !== 1) return null;
  const top = results[0];
  const root = requestDomain(top?.domain);
  let row = top;
  if (root !== domain) {
    // The current provider reports subdomain data separately. Never attach a root score to a different host.
    if (operation !== "current-bulk" || !root || !domain.endsWith(`.${root}`) || !Array.isArray(top?.hosts) || top.hosts.length !== 1 ||
        requestDomain(top.hosts[0]?.host) !== domain) return null;
    row = top.hosts[0];
  }
  if (row?.error || (row?.status_code != null && row.status_code !== 200)) return null;
  if (operation === "current-bulk" && row?.found === false && row.open_page_rank === null && row.rank == null) {
    return { page_rank_decimal: null, rank: null };
  }
  const score = row?.open_page_rank ?? row?.page_rank_decimal;
  const rank = row?.rank;
  if (row?.found === false || typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 10) return null;
  const validRank = (Number.isSafeInteger(rank) && rank > 0) || (typeof rank === "string" && /^[1-9]\d{0,14}$/.test(rank));
  return { page_rank_decimal: score, rank: validRank ? Number(rank) : null };
}
function marketConfig(market) {
  if (market === "GB") return { gl: "gb", hl: "en" };
  return market === "provider-default" ? {} : null;
}
function authorityOperation(key) {
  return typeof key === "string" && /^opr_(?:live|test)_/i.test(key) ? "current-bulk" : "legacy-domain";
}
export function sharedSerpRequestKey(query, market = "GB") {
  const clean = requestQuery(query);
  return clean && marketConfig(market) ? sharedDiscoveryRequestKey("serpapi", "google-organic", [clean, market]) : null;
}
export function sharedOpenPageRankRequestKey(domain, operation) {
  const clean = requestDomain(domain);
  return clean ? sharedDiscoveryRequestKey("openpagerank", operation, [clean]) : null;
}

export async function readSharedSerpOrganic({ lane, query, market, approvalRef }, {
  apiKey = process.env.API_SERP_KEY, client = http, ...options
} = {}) {
  const clean = requestQuery(query);
  const locale = marketConfig(market);
  if (!clean || !locale || (lane === "website" && market !== "GB")) return unavailable("shared_search_request_invalid");
  return runSharedDiscoveryProvider({
    provider: "serpapi", operation: "google-organic", lane, identity: [clean, market], credential: apiKey, approvalRef,
    send: async () => (await client.get("https://serpapi.com/search", {
      ...caps, timeout: 15_000, params: { engine: "google", q: clean, ...locale, api_key: apiKey },
    })).data,
    project: projectOrganic, validateRetained: retainedOrganic,
  }, options);
}

export async function readSharedOpenPageRank({ lane, domain, approvalRef }, {
  apiKey = process.env.API_OPENPAGERANK_KEY, client = http,
  currentBase = process.env.OPENPAGERANK_API_BASE || "https://openpagerank.keywordseverywhere.com", ...options
} = {}) {
  const clean = requestDomain(domain);
  const fixed = resolveOpenPageRankFixie();
  if (fixed.state === "invalid") return unavailable("shared_authority_egress_invalid");
  if (fixed.state === "ready") apiKey = fixed.credential;
  const operation = authorityOperation(apiKey);
  if (!clean || (operation === "current-bulk" && currentBase.replace(/\/+$/, "") !== "https://openpagerank.keywordseverywhere.com")) {
    return unavailable("shared_authority_request_invalid");
  }
  return runSharedDiscoveryProvider({
    provider: "openpagerank", operation, lane, identity: [clean], credential: apiKey, approvalRef,
    fixedEgressFingerprint: fixed.fingerprint,
    send: fixed.state === "ready" ? async () => {
      // No ambient proxy, redirect, direct connection or alternate endpoint.
      const agent = fixed.makeAgent();
      try {
        return (await client.post(OPEN_PAGE_RANK_BASE + "/v1/domains/bulk", { domains: [clean], include_history: false }, {
          ...caps, timeout: 9000, signal: AbortSignal.timeout(10000), maxContentLength: 64 * 1024,
          httpsAgent: agent, proxy: false, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        })).data;
      } finally { agent.destroy(); }
    } : async () => operation === "current-bulk"
      ? (await client.post("https://openpagerank.keywordseverywhere.com/v1/domains/bulk", { domains: [clean], include_history: false },
        { ...caps, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" } })).data
      : (await client.get("https://openpagerank.com/api/v1.0/getPageRank", {
        ...caps, params: { "domains[]": clean }, headers: { "API-OPR": apiKey },
      })).data,
    project: data => projectAuthority(data, operation, clean), validateRetained: retainedAuthority,
  }, options);
}
