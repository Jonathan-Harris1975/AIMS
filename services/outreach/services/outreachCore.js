import axios from "axios";
import dns from "node:dns/promises";
import net from "node:net";
import { classifyEditorialEvidence } from "../utils/qualification.js";
import { sharedDiscoveryQuotaEnabled } from "../../shared/utils/sharedDiscoveryProviderQuota.js";
import { readSharedOpenPageRank, readSharedSerpOrganic } from "../../shared/utils/sharedDiscoveryProviders.js";
import { resolveOpenPageRankFixie } from "../../shared/utils/openPageRankFixie.js";
const http = axios.create({
  timeout: 15000,
  maxRedirects: 3,
});

const editorialHttp = axios.create({
  timeout: 12000,
  maxRedirects: 0,
  maxContentLength: 750_000,
  maxBodyLength: 750_000,
  responseType: "text",
  validateStatus: (status) => status >= 200 && status < 300,
});

/* ============================================================
   🔑 ENV KEYS
============================================================ */
const SERP_API_KEY = process.env.API_SERP_KEY;
const OPENPAGERANK_KEY = process.env.API_OPENPAGERANK_KEY;

const KEY_URLSCAN = process.env.API_URLSCAN_KEY || process.env.URLSCAN_API_KEY;
const KEY_HUNTER = process.env.API_HUNTER_KEY || process.env.HUNTER_API_KEY;

/* ============================================================
   ⏱️ RATE CONTROL
============================================================ */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function safePublicUrl(value) {
  let url;
  try { url = new URL(String(value || "")); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return null;
  const hostname = url.hostname.toLowerCase();
  if (net.isIP(hostname.replace(/^\[|\]$/g, "")) || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname === "metadata.google.internal") return null;
  return url;
}

export function isPublicAddress(address) {
  const value = String(address || "").toLowerCase().replace(/^\[|\]$/g, "");
  const family = net.isIP(value);
  if (family === 4) {
    const octets = value.split(".").map(Number);
    const [first, second] = octets;
    const third = octets[2];
    return first !== 0 && first < 224
      && first !== 10 && first !== 127 && !(first === 169 && second === 254)
      && !(first === 172 && second >= 16 && second <= 31)
      && !(first === 192 && ((second === 0 && [0, 2].includes(third)) || second === 168))
      && !(first === 192 && second === 168)
      && !(first === 198 && (second === 18 || second === 19))
      && !(first === 198 && second === 51 && third === 100)
      && !(first === 203 && second === 0 && third === 113)
      && !(first === 100 && second >= 64 && second <= 127);
  }
  if (family === 6) {
    if (value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd")
      || /^(?:fe[89ab]|ff)/.test(value) || value.startsWith("2001:db8:")) return false;
    if (value.startsWith("::ffff:")) return isPublicAddress(value.slice(7));
    return true;
  }
  return false;
}

async function resolvePublicAddress(url) {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = net.isIP(hostname);
  const records = family ? [{ address: hostname, family }] : await dns.lookup(hostname, { all: true, verbatim: true });
  const publicRecords = records.filter((record) => isPublicAddress(record.address));
  if (!publicRecords.length || publicRecords.length !== records.length) return null;
  return publicRecords[0];
}

function stripMarkup(value) {
  let text = String(value || "");
  for (const tag of ["script", "style"]) {
    const open = new RegExp(`<${tag}\\b`, "i");
    const close = `</${tag}>`;
    let match = open.exec(text);
    while (match) {
      const end = text.toLowerCase().indexOf(close, match.index);
      text = end < 0
        ? text.slice(0, match.index)
        : `${text.slice(0, match.index)} ${text.slice(end + close.length)}`;
      match = open.exec(text);
    }
  }
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 6000);
}

export async function verifyEditorialEvidence({ sourceUrl = "", sourceTitle = "", sourceSnippet = "" } = {}) {
  const retrievedAt = new Date().toISOString();
  const url = safePublicUrl(sourceUrl);
  if (!url) return classifyEditorialEvidence({ sourceUrl, sourceTitle, sourceSnippet, retrievedAt });
  try {
    const resolved = await resolvePublicAddress(url);
    if (!resolved) return classifyEditorialEvidence({ sourceUrl: url.toString(), sourceTitle, sourceSnippet, retrievedAt });
    const response = await editorialHttp.get(url.toString(), {
      headers: { "User-Agent": "Jonathan-Harris-Outreach/1.0" },
      lookup: (hostname, options, callback) => {
        if (hostname !== url.hostname) return callback(new Error("editorial hostname changed during request"));
        return callback(null, resolved.address, resolved.family);
      },
    });
    return classifyEditorialEvidence({
      sourceUrl: response.request?.res?.responseUrl || url.toString(),
      sourceTitle,
      sourceSnippet,
      pageText: stripMarkup(response.data),
      retrievedAt,
    });
  } catch {
    return classifyEditorialEvidence({ sourceUrl: url.toString(), sourceTitle, sourceSnippet, retrievedAt });
  }
}

/* ============================================================
   🚫 DOMAIN BLOCKING (JUNK + NO-REPLY TARGETS)
============================================================ */

// Exact domains (and their subdomains) that never convert
const HARD_BLOCK_DOMAINS = new Set([
  // review / comparison
  "capterra.com","g2.com","trustpilot.com","softwareadvice.com","getapp.com",
  "sourceforge.net","alternativeto.net","stackshare.io","producthunt.com",

  // social / UGC
  "reddit.com","quora.com","linkedin.com","facebook.com","x.com","twitter.com",
  "tiktok.com","youtube.com","medium.com","substack.com","slideshare.net",

  // reference / academic / publishers
  "wikipedia.org","wikidata.org","britannica.com","investopedia.com",
  "forbes.com","hbr.org","mckinsey.com","ibm.com","nature.com","sciencedirect.com",
  "arxiv.org","unesco.org",

  // press release syndication
  "prnewswire.com","businesswire.com","globenewswire.com","einpresswire.com",
  "newswire.com",

  // dev / package / infra
  "github.com","gitlab.com","bitbucket.org","npmjs.com","pypi.org",
  "crates.io","docker.com","hub.docker.com",

  // app stores
  "play.google.com","apps.apple.com",
]);

// Host suffixes that are guaranteed dead ends for outreach
const HARD_BLOCK_SUFFIXES = [
  ".gov",
  ".edu",
  ".ac.uk",
  ".ac.",
];

// Hostname fragments that indicate support/docs/KB systems
const HARD_BLOCK_CONTAINS = [
  "zendesk",
  "support.",
  "help.",
  "kb.",
  "knowledgebase",
  "docs.",
  "developer.",
  "developers.",
  "api.",
];

export function shouldBlockDomain(domain) {
  if (!domain || typeof domain !== "string") {
    return { blocked: true, reason: "invalid_domain" };
  }

  const d = domain.toLowerCase().replace(/^www\./, "");

  // exact + subdomain block
  for (const root of HARD_BLOCK_DOMAINS) {
    if (d === root || d.endsWith(`.${root}`)) {
      return { blocked: true, reason: `blocked:${root}` };
    }
  }

  // suffix block (.gov, .edu, .ac.*)
  for (const suf of HARD_BLOCK_SUFFIXES) {
    if (d.endsWith(suf)) {
      return { blocked: true, reason: "academic_or_gov" };
    }
  }

  // fragment block (zendesk, docs, support, etc.)
  for (const frag of HARD_BLOCK_CONTAINS) {
    if (d.includes(frag)) {
      return { blocked: true, reason: "support_or_docs" };
    }
  }

  return { blocked: false, reason: null };
}

function serpDiscoveryError(code, statusCode = 502) {
  return Object.assign(new Error("Guest Article search did not complete successfully."), { code, statusCode });
}

export async function serpLookup(keyword, { client = http, apiKey = SERP_API_KEY, sharedOptions } = {}) {
  if (!apiKey) throw serpDiscoveryError("guest_article_search_not_configured", 503);
  if (!String(keyword || "").trim()) throw serpDiscoveryError("guest_article_search_query_required", 400);
  if (sharedDiscoveryQuotaEnabled("serpapi")) {
    const result = await readSharedSerpOrganic({ lane: "outreach", query: String(keyword), market: "provider-default" },
      { ...sharedOptions, apiKey, client, configured: undefined });
    if (result.status !== "observed" || !Array.isArray(result.evidence?.rows)) {
      throw serpDiscoveryError("guest_article_search_shared_quota_unavailable", 503);
    }
    return result.evidence.rows;
  }

  let response;
  try {
    response = await client.get("https://serpapi.com/search", {
      params: { q: String(keyword).trim(), engine: "google", api_key: apiKey },
      timeout: 20_000, maxRedirects: 0, maxContentLength: 2_000_000,
    });
  } catch (error) {
    // Do not propagate Axios config or provider bodies: the URL parameters contain credentials.
    const status = Number(error?.response?.status);
    if (status === 400) throw serpDiscoveryError("guest_article_search_request_rejected");
    if (status === 401 || status === 403) throw serpDiscoveryError("guest_article_search_access_denied", 503);
    if (status === 429) throw serpDiscoveryError("guest_article_search_rate_limited", 503);
    if (["ECONNABORTED", "ETIMEDOUT"].includes(error?.code)) throw serpDiscoveryError("guest_article_search_timeout", 504);
    throw serpDiscoveryError("guest_article_search_unavailable", 503);
  }
  const data = response?.data;
  const state = String(data?.search_metadata?.status || "").toLowerCase();
  const fullyEmpty = String(data?.search_information?.organic_results_state || "").toLowerCase() === "fully empty";
  if (state === "success" && fullyEmpty && !Array.isArray(data?.organic_results)) return [];
  if (state !== "success" || data?.error || !Array.isArray(data?.organic_results)) {
    throw serpDiscoveryError(state === "error" ? "guest_article_search_failed" : "guest_article_search_unconfirmed");
  }
  return data.organic_results.slice(0, 50);
}

/* ============================================================
   📊 OPENPAGERANK (AUTHORITY SIGNAL)
============================================================ */
function normaliseOpenPageRank(row) {
  if (!row || typeof row !== "object") return null;
  const score = row.open_page_rank ?? row.page_rank_decimal;
  return {
    ...row,
    page_rank_decimal: Number.isFinite(Number(score)) ? Number(score) : null,
    rank: row.rank ?? null,
  };
}

async function getOpenPageRankCurrent(domain, client, apiKey) {
  const base = String(process.env.OPENPAGERANK_API_BASE || "https://openpagerank.keywordseverywhere.com").replace(/\/+$/, "");
  const res = await client.post(
    `${base}/v1/domains/bulk`,
    { domains: [domain], include_history: false },
    {
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      timeout: 15000,
    }
  );
  return normaliseOpenPageRank(res.data?.results?.[0]);
}

async function getOpenPageRankLegacy(domain, client, apiKey) {
  const res = await client.get(
    "https://openpagerank.com/api/v1.0/getPageRank",
    {
      params: { "domains[]": domain },
      headers: { "API-OPR": apiKey },
      timeout: 15000,
    }
  );
  return normaliseOpenPageRank(res.data?.response?.[0]);
}

export async function getOpenPageRank(domain, { apiKey = OPENPAGERANK_KEY, client = http, sharedOptions } = {}) {
  if (sharedDiscoveryQuotaEnabled("openpagerank")) {
    const result = await readSharedOpenPageRank({ lane: "outreach", domain },
      { ...sharedOptions, apiKey, client, configured: undefined });
    return result.status === "observed" ? result.evidence : null;
  }

  if (!apiKey || resolveOpenPageRankFixie().state !== "not_configured") return null;

  // New OPR keys use the current bearer-token bulk API. Existing legacy keys
  // remain usable during migration so outreach does not break on deployment.
  const currentKey = /^opr_(?:live|test)_/i.test(apiKey);
  const attempts = currentKey ? [getOpenPageRankCurrent, getOpenPageRankLegacy] : [getOpenPageRankLegacy, getOpenPageRankCurrent];
  for (const request of attempts) {
    try {
      const result = await request(domain, client, apiKey);
      if (result) return result;
    } catch {}
  }
  return null;
}

/* ============================================================
   📰 URLSCAN — LIGHT EDITORIAL HINTS ONLY
============================================================ */
async function getUrlscan(domain) {
  if (!KEY_URLSCAN) return null;
  try {
    const res = await http.get("https://urlscan.io/api/v1/search/", {
      params: { q: `domain:${domain}` },
      headers: { "API-Key": KEY_URLSCAN },
      timeout: 15000,
    });
    return res.data;
  } catch {
    return null;
  }
}

function detectEditorialHints(domainInfo) {
  if (!domainInfo?.results) return false;

  const text = domainInfo.results
    .map((r) => `${r?.page?.title || ""} ${r?.page?.url || ""}`)
    .join(" ")
    .toLowerCase();

  return (
    text.includes("/blog") ||
    text.includes("/insights") ||
    text.includes("/resources") ||
    text.includes("/news")
  );
}

/* ============================================================
   📧 EMAIL ENRICHMENT
   Hunter Domain Search is the only automatic domain-wide email source here.
   Apollo People Search and Prospeo Search Person no longer return email
   addresses; revealing them now requires separate enrichment calls/credits.
   AIMS deliberately does not trigger those paid enrichments implicitly.
============================================================ */
async function getHunter(domain) {
  if (!KEY_HUNTER) return null;
  const res = await http.get("https://api.hunter.io/v2/domain-search", {
    params: { domain, api_key: KEY_HUNTER },
    timeout: 15000,
  });
  return res.data;
}


/* ============================================================
   🧠 ENRICH DOMAIN
============================================================ */
export async function enrichDomain(domain, serpMeta = {}) {
  const d = domain.toLowerCase().replace(/^www\./, "");
  const block = shouldBlockDomain(d);

  if (block.blocked) {
    return { domain: d, blocked: true, reason: block.reason };
  }

  // Editorial evidence is the first paid-enrichment gate. A search result or
  // authority score is not proof that a publication accepts contributors.
  const editorialEvidence = await verifyEditorialEvidence(serpMeta);
  if (!["confirmed", "strong_probable"].includes(editorialEvidence.classification)) {
    return {
      domain: d,
      emails: [],
      emailCandidates: [],
      sourceUrl: serpMeta.sourceUrl || null,
      sourceTitle: serpMeta.sourceTitle || null,
      sourceSnippet: serpMeta.sourceSnippet || null,
      editorialEvidence,
      authority: { serpPosition: serpMeta.position || null, serpScore: 0, openPageRank: null, openPageRankRank: null, editorialSurface: false, totalScore: 0 },
      blocked: false,
      rejectedReason: `editorial_evidence_${editorialEvidence.classification}`,
    };
  }

  const emails = new Set();
  const emailCandidates = [];

  if (KEY_HUNTER) {
    try {
      const h = await getHunter(d);
      h?.data?.emails?.forEach((e) => {
        if (!e?.email) return;
        const email = String(e.email).toLowerCase();
        emails.add(email);
        emailCandidates.push({
          email,
          firstName: e.first_name || null,
          lastName: e.last_name || null,
          position: e.position || null,
          department: e.department || null,
          type: e.type || null,
          confidence: Number(e.confidence || 0) || null,
          sources: Array.isArray(e.sources) ? e.sources.slice(0, 8) : [],
        });
      });
    } catch {}
  }


  const domainInfo = await getUrlscan(d);
  const hasEditorial = detectEditorialHints(domainInfo);
  const opr = await getOpenPageRank(d);

  const serpPosition = serpMeta.position || null;
  const serpScore = serpPosition ? Math.max(0, 30 - serpPosition) : 0;
  const oprScore = opr?.page_rank_decimal ? opr.page_rank_decimal * 2 : 0;
  const editorialBonus = hasEditorial ? 5 : 0;
  const emailBonus = emails.size ? 5 : 0;

  // Search rank is retained as context for diagnosis, but is not added to
  // authority: doing so double-counted the same SERP position in prioritisation.
  const totalScore = Math.round(oprScore + editorialBonus + emailBonus);

  return {
    domain: d,
    emails: [...emails],
    emailCandidates,
    sourceUrl: serpMeta.sourceUrl || null,
    sourceTitle: serpMeta.sourceTitle || null,
    sourceSnippet: serpMeta.sourceSnippet || null,
    authority: {
      serpPosition,
      serpScore,
      openPageRank: opr?.page_rank_decimal ?? null,
      openPageRankRank: opr?.rank ?? null,
      editorialSurface: hasEditorial,
      totalScore,
    },
    editorialEvidence,
    blocked: false,
  };
}
