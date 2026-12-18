import panels from "../../config/website-discovery-panels.json" with { type: "json" };

export const DISCOVERY_PROVIDER_POLICY_VERSION = "website-discovery-provider-adapters/v1";
const WEBSITE_DOMAIN = new URL(panels.website).hostname;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_RESULTS = 10;
export const DISCOVERY_PROVIDER_SPECS = Object.freeze({
  "seo-metrics-api": Object.freeze({ maxFree: 100, units: 2, key: "SEO_API_KEY", timeout: 25_000, surface: "google-organic-serp" }),
  crawlgraph: Object.freeze({ maxFree: 15, units: 1, key: "CRAWGRAPH_API_KEY", timeout: 25_000, surface: "common-crawl-domain-graph" }),
  cloro: Object.freeze({ maxFree: 500, units: 6, key: "CIORO_API_KEY", timeout: 40_000, surface: "google-ai-mode" }),
});

export const namedDiscoveryProvider = provider => typeof provider === "string" && Object.hasOwn(DISCOVERY_PROVIDER_SPECS, provider);
const int = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
export const validReleaseId = value => typeof value === "string" && /^cc-main-20\d{2}-(?:[a-z]{3}-){2}[a-z]{3}$/.test(value);
const reject = reason => ({ ok: false, reason });
const landed = (path, expected) => path.replace(/\/$/, "") === expected.replace(/\/$/, "");

function ownedPublicUrl(raw) {
  if (typeof raw !== "string" || raw.length > 600) return null;
  try {
    const u = new URL(raw);
    if (u.origin !== panels.website || u.username || u.password || u.search || u.hash) return null;
    // Only report safe public-shaped paths, never ads, auth, tracking parameters or callbacks.
    if (!/^\/[\w./-]*$/.test(u.pathname) || /\/(?:admin|account|api|auth|callback|confirmation|login|thank-you)(?:\/|$)/i.test(u.pathname)) {
      return null;
    }
    return u.href;
  } catch { return null; }
}
function publicHost(raw) {
  if (typeof raw !== "string" || raw.length > 253 || raw !== raw.toLowerCase()) return null;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(raw)) return null;
  return raw;
}
function resultUrl(raw) {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const u = new URL(raw);
    return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password ? u : null;
  } catch { return null; }
}
function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

export function createDiscoveryProviderRequest({ provider, probeId, releaseId } = {}) {
  if (!namedDiscoveryProvider(provider) || typeof probeId !== "string") return null;
  if (provider === "seo-metrics-api") {
    const item = panels.search.find(row => row.id === probeId);
    if (!item) return null;
    const url = new URL("https://seometricsapi.com/v1/serp");
    url.search = new URLSearchParams({ q: item.query, country: "GB", language: "en", limit: String(MAX_RESULTS), type: "organic" });
    return { provider, probeId, url: url.href, method: "GET", panelVersion: panels.panelVersion, expectedPath: item.landingPath };
  }
  if (provider === "crawlgraph") {
    // The primary website only, plus an operator-approved specific Common Crawl release. No gap/changes or arbitrary target.
    if (probeId !== "owned-graph" || !validReleaseId(releaseId)) return null;
    return { provider, probeId, releaseId, url: "https://crawlgraph.com/api/v1/backlinks", method: "POST",
      payload: { domain: WEBSITE_DOMAIN, release_id: releaseId, limit: MAX_RESULTS, sort: "authority" }, panelVersion: panels.panelVersion };
  }
  const item = panels.ai.find(row => row.id === probeId);
  if (!item) return null;
  return {
    provider, probeId, url: "https://api.cloro.dev/v1/monitor/aimode", method: "POST",
    payload: { prompt: item.prompt, country: "GB", device: "desktop" }, panelVersion: panels.panelVersion,
  };
}

function parseSerp(request, json) {
  const { data, meta } = json || {};
  if (!record(data) || !record(meta) || json.error || meta.degraded !== false || !int(meta.cost_units, 0, DISCOVERY_PROVIDER_SPECS[request.provider].units)) {
    return reject("unsupported_or_price_drift");
  }
  const query = new URL(request.url).searchParams.get("q");
  const rows = data.results;
  if (data.query !== query || data.engine !== "google" || typeof data.truncated !== "boolean" ||
      !Array.isArray(rows) || rows.length === 0 || rows.length > MAX_RESULTS) return reject("response_identity_or_coverage_unverified");
  const ordered = [];
  for (const row of rows) {
    const parsed = resultUrl(row?.url);
    if (!parsed || !int(row.serp_position, 1, MAX_RESULTS)) return reject("response_identity_or_coverage_unverified");
    ordered.push({ position: row.serp_position, safeUrl: ownedPublicUrl(row.url), owned: parsed.hostname === WEBSITE_DOMAIN });
  }
  ordered.sort((a, b) => a.position - b.position);
  const expectedDepth = data.truncated ? rows.length : MAX_RESULTS;
  if (ordered.length !== expectedDepth || ordered.some((row, i) => row.position !== i + 1)) {
    return reject("response_identity_or_coverage_unverified");
  }
  if (meta.cache === "hit" && !int(meta.age_seconds, 0, 86400)) return reject("source_age_unverified");
  const owned = ordered.find(row => row.owned);
  const state = owned?.safeUrl ? "observed" : owned || data.truncated ? "partial" : "not_observed_within_sample";
  return { ok: true, evidence: {
    state, scope: "GB-en-organic-device-not-supplied", checkedDepth: ordered.length, plannedDepth: MAX_RESULTS,
    organicPosition: owned?.safeUrl ? owned.position : null, observedUrl: owned?.safeUrl ?? null,
    landingPageMatches: owned?.safeUrl ? landed(new URL(owned.safeUrl).pathname, request.expectedPath) : null,
    providerReportedUnits: meta.cost_units, sourceAgeSeconds: int(meta.age_seconds, 0, 86400) ? meta.age_seconds : null,
  } };
}
function parseGraph(request, json) {
  const rows = json?.results;
  if (!record(json) || json.domain !== WEBSITE_DOMAIN || json.release_id !== request.releaseId ||
      !int(json.total_linking_domains, 0, 100_000_000) || !int(json.returned, 0, MAX_RESULTS) ||
      !Array.isArray(rows) || rows.length !== json.returned || json.total_linking_domains < rows.length) {
    return reject("response_identity_or_coverage_unverified");
  }
  const domains = rows.map(row => publicHost(row?.linking_domain));
  if (domains.some(domain => !domain) || new Set(domains).size !== domains.length ||
      (json.total_linking_domains > 0 && rows.length === 0)) return reject("response_identity_or_coverage_unverified");
  return { ok: true, evidence: {
    state: json.total_linking_domains === 0 ? "verified_zero" : rows.length < json.total_linking_domains ? "partial" : "observed",
    source: "Common Crawl domain graph snapshot; not source-page backlinks or live lost links",
    releaseId: request.releaseId, snapshotDomainCount: json.total_linking_domains,
    checkedDepth: rows.length, plannedDepth: Math.min(json.total_linking_domains, MAX_RESULTS), sampledReferringDomains: domains.sort(),
  } };
}
function parseAiMode(request, json) {
  const answer = json?.result;
  if (json?.success !== true || !record(answer) || typeof answer.text !== "string" || !answer.text.trim() ||
      !Array.isArray(answer.sources) || answer.sources.length > 100 || !Array.isArray(answer.citationPills) || answer.citationPills.length > 200) {
    return reject("response_identity_or_coverage_unverified");
  }
  const sources = new Map();
  for (const source of answer.sources) {
    if (!int(source?.position, 1, 100) || !resultUrl(source.url) || sources.has(source.position)) {
      return reject("response_identity_or_coverage_unverified");
    }
    sources.set(source.position, source.url);
  }
  const found = [];
  let otherOwned = false;
  for (const pill of answer.citationPills) {
    const fromSource = sources.get(pill?.position);
    const parsed = resultUrl(fromSource);
    // No claim of an inline citation without the documented source-position reference and matching exact URL.
    if (!parsed || (pill.url != null && pill.url !== fromSource)) return reject("citation_reference_unverified");
    if (parsed.hostname !== WEBSITE_DOMAIN) continue;
    const allowed = ownedPublicUrl(fromSource);
    if (allowed) found.push(allowed);
    else otherOwned = true;
  }
  const urls = uniqueSorted(found);
  const rail = uniqueSorted([...sources.values()].map(ownedPublicUrl).filter(Boolean));
  return { ok: true, evidence: {
    state: urls.length > MAX_RESULTS || rail.length > MAX_RESULTS ? "partial" : "observed",
    scope: "GB-desktop-google-ai-mode-via-cloro", answerObserved: true,
    ownedMention: "unavailable", // Exact entity mention is distinct from source and link observations.
    ownedInlineCitation: urls.length > MAX_RESULTS ? "partial" : urls.length ? "observed" : otherOwned ? "partial" : "not_observed_within_sample",
    ownedCitationUrls: urls.slice(0, MAX_RESULTS), ownedSourceRailUrls: rail.slice(0, MAX_RESULTS),
  } };
}

function retryAfter(headers, now) {
  const value = headers?.get?.("retry-after");
  const delay = typeof value === "string" && /^\d{1,8}$/.test(value)
    ? Number(value) * 1000 : typeof value === "string" ? Date.parse(value) - now : 0;
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
}
async function parseLimitedJson(response, signal) {
  const advertised = response.headers.get("content-length");
  if ((advertised && Number(advertised) > MAX_BODY_BYTES) || !response.body?.getReader ||
      !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") || "")) return null;
  const reader = response.body.getReader();
  let bytes = 0;
  const chunks = [];
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) return null;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    signal.removeEventListener("abort", abort);
    abort();
  }
}

/** Production callers construct this request solely from frozen IDs. No arbitrary URLs, prompts, transports or redirects. */
export async function executeDiscoveryProviderRequest({ provider, probeId, releaseId, credential, fetchImpl = globalThis.fetch, now = Date.now }) {
  const request = createDiscoveryProviderRequest({ provider, probeId, releaseId });
  if (!request || typeof credential !== "string" || !/^[\x21-\x7e]{12,256}$/.test(credential)) return reject("configuration_unavailable");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_PROVIDER_SPECS[provider].timeout);
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: request.method, redirect: "error", signal: controller.signal,
      headers: { authorization: `Bearer ${credential}`, accept: "application/json",
        ...(request.payload ? { "content-type": "application/json" } : {}) },
      ...(request.payload ? { body: JSON.stringify(request.payload) } : {}),
    });
    if (!response.ok || response.redirected) return {
      ...reject(response.status === 429 ? "rate_limited" : "provider_unavailable"),
      retryAfterMs: response.status === 429 ? retryAfter(response.headers, now()) : 0,
    };
    const json = await parseLimitedJson(response, controller.signal);
    if (!json) return reject("response_unverified");
    if (provider === "seo-metrics-api") return parseSerp(request, json);
    if (provider === "crawlgraph") return parseGraph(request, json);
    return parseAiMode(request, json);
  } catch {
    return reject(controller.signal.aborted ? "timeout_uncertain" : "transport_or_response_uncertain");
  } finally {
    clearTimeout(timer);
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
  }
}

export function compactRetainedDiscoverySample(provider, evidence) {
  if (!record(evidence)) return null;
  if (provider === "seo-metrics-api") {
    const url = ownedPublicUrl(evidence.observedUrl);
    if (!int(evidence.checkedDepth, 1, MAX_RESULTS) ||
        !["observed", "partial", "not_observed_within_sample"].includes(evidence.state)) return null;
    if (evidence.state === "observed" && (!url || !int(evidence.organicPosition, 1, evidence.checkedDepth))) return null;
    return {
      state: evidence.state, scope: "GB-en-organic-device-not-supplied", checkedDepth: evidence.checkedDepth, plannedDepth: MAX_RESULTS,
      organicPosition: url && int(evidence.organicPosition, 1, evidence.checkedDepth) ? evidence.organicPosition : null,
      observedUrl: url, landingPageMatches: url && typeof evidence.landingPageMatches === "boolean" ? evidence.landingPageMatches : null,
      sourceAgeSeconds: int(evidence.sourceAgeSeconds, 0, 86400) ? evidence.sourceAgeSeconds : null,
      providerReportedUnits: int(evidence.providerReportedUnits, 0, 2) ? evidence.providerReportedUnits : null,
    };
  }
  if (provider === "crawlgraph") {
    const domains = evidence.sampledReferringDomains;
    if (!validReleaseId(evidence.releaseId) || !int(evidence.snapshotDomainCount, 0, 100_000_000) ||
        !Array.isArray(domains) || domains.length > MAX_RESULTS || domains.length > evidence.snapshotDomainCount ||
        domains.some(domain => !publicHost(domain)) || new Set(domains).size !== domains.length ||
        !["observed", "verified_zero", "partial"].includes(evidence.state)) return null;
    return {
      state: evidence.state, source: "Common Crawl domain graph snapshot; not source-page backlinks or live lost links",
      releaseId: evidence.releaseId, snapshotDomainCount: evidence.snapshotDomainCount,
      checkedDepth: domains.length, plannedDepth: Math.min(evidence.snapshotDomainCount, MAX_RESULTS),
      sampledReferringDomains: [...domains].sort(),
    };
  }
  if (provider !== "cloro" || evidence.answerObserved !== true || !["observed", "partial"].includes(evidence.state) ||
      !["observed", "partial", "not_observed_within_sample"].includes(evidence.ownedInlineCitation)) return null;
  const safeList = values => Array.isArray(values) && values.length <= MAX_RESULTS && values.every(value => ownedPublicUrl(value) === value)
    ? uniqueSorted(values) : null;
  const ownedCitationUrls = safeList(evidence.ownedCitationUrls);
  const ownedSourceRailUrls = safeList(evidence.ownedSourceRailUrls);
  if (!ownedCitationUrls || !ownedSourceRailUrls || (evidence.ownedInlineCitation === "observed" && !ownedCitationUrls.length) ||
      (evidence.ownedInlineCitation === "not_observed_within_sample" && ownedCitationUrls.length)) return null;
  return {
    state: evidence.state, scope: "GB-desktop-google-ai-mode-via-cloro", answerObserved: true, ownedMention: "unavailable",
    ownedInlineCitation: evidence.ownedInlineCitation, ownedCitationUrls, ownedSourceRailUrls,
  };
}
