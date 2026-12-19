import { createHash } from "node:crypto";

export const DISCOVERY_ORIGIN = "https://jonathan-harris.online";
export const DISCOVERY_SCHEMA = "website-discovery-evidence/v1";
export const DISCOVERY_IMPORT_SCHEMA = "website-discovery-import/v1";
const OWNED_ROUTES = [
  "/", "/blog/", "/blog/weekly/", "/evidence/workplace-ai-literacy/", "/evidence/ai-agents-for-ordinary-work/",
  "/ebooks/", "/ebooks/ai-literacy-for-the-modern-workplace/", "/ebooks/ai-agents-for-everyday-work/",
  "/ebooks/artificial-intelligence-for-small-business/", "/newsletter/", "/podcast/", "/transcripts/",
];
const OWNED_CRITICAL = new Set(["/", "/ebooks/", "/blog/", "/newsletter/", "/podcast/"]);
const PEERS = [
  ["bots-and-bosses", "Bots & Bosses", "https://botsandbosses.com/"],
  ["one-useful-thing", "One Useful Thing", "https://www.oneusefulthing.org/"],
  ["gary-marcus", "Gary Marcus", "https://garymarcus.substack.com/"],
  ["exponential-view", "Exponential View", "https://www.exponentialview.co/"],
  ["ai-teacher-lounge", "The AI Teacher Lounge", "https://theaiteacherlounge.com/"],
];
const SOURCES = Object.freeze({
  keyword: { roadmapId: "W02", providers: ["serpapi", "seo-metrics-api"], unit: "organic-rank" },
  authority: { roadmapId: "W02", providers: ["openpagerank"], unit: "vendor-score" },
  backlinks: { roadmapId: "W03", providers: ["crawlgraph", "operator-editorial-link-sample"], unit: "referring-domains" },
  crawler: { roadmapId: "W04", providers: ["cloudflare-crawler-export", "cloudflare-ai-crawl-control", "cloudflare-self-identified-ua"], unit: "verified-crawler-requests" },
  indexing: { roadmapId: "W04", providers: ["operator-indexing-evidence", "google-search-console-inspection"], unit: "indexed-urls" },
  answer: { roadmapId: "W04", providers: ["cloro", "operator-answer-sample"], unit: "observed-answers" },
  mention: { roadmapId: "W04", providers: ["cloro", "operator-answer-sample"], unit: "mentions" },
  citation: { roadmapId: "W04", providers: ["cloro", "operator-answer-sample"], unit: "linked-citations" },
  referral: { roadmapId: "W05", providers: ["site-analytics"], unit: "attributable-visits" },
  action: { roadmapId: "W05", providers: ["site-analytics"], unit: "attributable-actions" },
});
const NO_VALUE_STATES = new Set(["not_observed_within_sample", "stale", "not_applicable", "unavailable"]);
const DEFERRED_PROVIDERS = ["seo-metrics-api", "crawlgraph", "cloro", "serpapi", "openpagerank",
  "cloudflare-ai-crawl-control", "cloudflare-self-identified-ua", "google-search-console-inspection"];
const SCHEDULED_SOURCES = new Set(["serpapi", "openpagerank", "cloudflare-ai-crawl-control", "cloudflare-self-identified-ua", "google-search-console-inspection"]);
const REASONS = new Set(["not_approved", "out_of_sample", "quota_exhausted", "unsupported", "not_collected",
  "source_access_denied", "stale", "not_applicable", "verified", "partial_coverage"]);
const MAX_ROUTE_ROWS = 2000;
const MAX_AUDITED_ROUTES = 24;
const MAX_OBSERVATIONS = 100;

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function id(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/i.test(value) ? value : null;
}
function time(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) && new Date(epoch).toISOString().replace(".000Z", "Z") === value.replace(".000Z", "Z")
    ? epoch : null;
}
function month(value) {
  return typeof value === "string" && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(value);
}
function integer(value, max = 1e9) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}
function safeOwnedUrl(value) {
  if (typeof value !== "string" || !value || value.length > 1024 || !/^(?:\/(?!\/)|https:\/\/)/.test(value)) return null;
  try {
    const parsed = new URL(value, DISCOVERY_ORIGIN);
    if (parsed.origin !== DISCOVERY_ORIGIN || parsed.username || parsed.password || parsed.search || parsed.hash ||
        !/^\/[a-z\d/._-]*$/i.test(parsed.pathname) || /\/(?:login|admin|api|account|callback|confirm|confirmation|thank-you)(?:\/|$)/i.test(parsed.pathname)) {
      return null;
    }
    return parsed.href;
  } catch { return null; }
}
function countValue(kind, value, checked) {
  if (!Number.isFinite(value) || value < 0) return false;
  if (kind === "keyword") return integer(value, 1000) && value > 0;
  if (kind === "authority") return value <= 10;
  if (!integer(value)) return false;
  return !["indexing", "answer", "mention", "citation"].includes(kind) || value <= checked;
}
function statusOf(value) {
  if (typeof value === "string" && /^[1-5]\d{2}$/.test(value)) return Number(value);
  return integer(value, 599) && value >= 100 ? value : null;
}
function releaseSha(source) {
  const live = source?.liveReleaseSha;
  return typeof live === "string" && /^[a-f0-9]{40}$/.test(live) &&
    live === source?.sourceRevisionSha ? live : null;
}
function coverage(checked, planned) {
  return { checked, planned };
}
function hashId(prefix, input) {
  return prefix + createHash("sha256").update(input).digest("hex").slice(0, 12);
}

export function websiteDiscoveryImportKey(period) {
  return month(period) ? `audits/evidence/website-discovery/v1/${period}.json` : null;
}

export async function loadWebsiteDiscoveryImport({ origin, generatedAt, read, timeoutMs = 1800 } = {}) {
  const key = websiteDiscoveryImportKey(generatedAt?.slice(0, 7));
  if ((origin !== DISCOVERY_ORIGIN && origin !== DISCOVERY_ORIGIN + "/") || time(generatedAt) === null ||
      !key || typeof read !== "function") return { imported: null, importState: "not_applicable" };
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => read({ key, signal: controller.signal })).then(imported => ({ imported, importState: "supplied" })),
      new Promise(resolve => {
        timer = setTimeout(() => {
          resolve({ imported: null, importState: "read_timeout" });
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    const missing = error?.name === "NoSuchKey" || error?.$metadata?.httpStatusCode === 404;
    return { imported: null, importState: missing ? "not_supplied" : "read_unavailable" };
  } finally { clearTimeout(timer); }
}

function fromRetainedSeo(source = {}, asOf) {
  const artefacts = source?.artifactLoadDiagnostics?.artefacts;
  const trusted = artefacts?.coverage?.loaded === true && source?.artifactLoadDiagnostics?.mismatches?.length === 0;
  const native = source?.discoverySourceCoverage;
  const inventory = trusted && Array.isArray(native?.urls) ? native.urls : [];
  const bounded = inventory.slice(0, MAX_ROUTE_ROWS);
  const fixed = new Set(OWNED_ROUTES.map(path => DISCOVERY_ORIGIN + path));
  const candidates = new Map();
  for (const raw of bounded) {
    if (!record(raw)) continue;
    const url = safeOwnedUrl(raw.url || raw.liveUrl || raw.route);
    if (!url || (!fixed.has(url) && !/^\/(?:blog\/posts|podcast\/episodes|transcripts)\//.test(new URL(url).pathname))) continue;
    const row = {
      url, httpStatus: statusOf(raw.statusCode ?? raw.status), canonical: safeOwnedUrl(raw.canonical || raw.canonicalTarget),
      finalUrl: safeOwnedUrl(raw.finalUrl),
    };
    if (candidates.has(url)) {
      const prior = candidates.get(url);
      if (prior.httpStatus !== row.httpStatus || prior.canonical !== row.canonical || prior.finalUrl !== row.finalUrl) {
        candidates.set(url, { url, httpStatus: null, canonical: null, conflicting: true });
      }
    } else candidates.set(url, row);
  }
  const changing = [...candidates.keys()].filter(url => !fixed.has(url)).sort((a, b) => {
    // Stable for this reporting month, with rotation between months.
    const period = asOf?.slice(0, 7) || "unavailable";
    return hashId("", period + a).localeCompare(hashId("", period + b));
  }).slice(0, MAX_AUDITED_ROUTES - fixed.size);
  const rows = [...fixed, ...changing].map(url => {
    const row = candidates.get(url);
    return {
      url, selection: fixed.has(url) ? "fixed" : "rotating", httpStatus: row?.httpStatus ?? null,
      canonical: row?.canonical ?? null, finalUrl: row?.finalUrl ?? null,
      state: row?.httpStatus != null ? "observed" : "unavailable",
      reason: row?.conflicting ? "conflicting_source_rows" : row?.httpStatus != null ? "retained_source_coverage" : "not_observed",
    };
  });
  const checked = rows.filter(row => row.state === "observed").length;
  const deployedSha = releaseSha(source);
  const observedAt = time(native?.generatedAt) != null && time(native.generatedAt) <= time(asOf) ? native.generatedAt : null;
  const sourceCaptureId = id(source?.sessionId);
  return {
    roadmapId: "W01", state: checked ? checked === rows.length ? "observed" : "partial" : "unavailable",
    reason: !trusted ? "source_coverage_unavailable" : inventory.length > bounded.length ? "inventory_truncated" : "bounded_sample",
    method: "retained-seo-aeo-geo-coverage", observedAt, deployedSha, sourceCaptureId,
    coverage: coverage(checked, rows.length), routes: rows,
  };
}

function checkSample(raw, asOf, { kind, provider }, { baseline = false } = {}) {
  if (!record(raw)) return null;
  const start = time(raw.start), end = time(raw.end), observed = time(raw.observedAt);
  if (start === null || end === null || observed === null || start >= end || end > observed || observed > asOf ||
      end - start > 32 * 86400000 || asOf - observed > 95 * 86400000) return null;
  if (!id(raw.evidenceId) || !id(raw.cohortId) || !id(raw.method) || !id(raw.scopeId) ||
      !["GB", "global"].includes(raw.market) || !["en-GB", "not_applicable"].includes(raw.locale) ||
      !["desktop", "mobile", "not_applicable"].includes(raw.device) ||
      !REASONS.has(raw.reason) || !integer(raw.checked, 10000) || !integer(raw.planned, 10000) ||
      raw.planned === 0 || raw.checked > raw.planned) return null;
  const state = !baseline && asOf - observed > 40 * 86400000 ? "stale" : raw.state;
  if (NO_VALUE_STATES.has(state)) {
    if (state !== "stale" && raw.value != null) return null;
  } else if (["observed", "verified_zero", "partial"].includes(state)) {
    if (!countValue(kind, raw.value, raw.checked) || raw.checked === 0 ||
        (state === "verified_zero" && (raw.checked !== raw.planned || raw.value !== 0)) ||
        (state === "observed" && (raw.checked !== raw.planned || raw.value === 0)) ||
        (state === "partial" && (raw.checked >= raw.planned || raw.value === 0))) return null;
  } else return null;
  if (state === "not_observed_within_sample" && raw.checked === 0) return null;
  return {
    provider, state, reason: state === "stale" ? "stale" : raw.reason,
    cohortId: raw.cohortId, scopeId: raw.scopeId, method: raw.method, market: raw.market, locale: raw.locale, device: raw.device,
    observedAt: raw.observedAt, start: raw.start, end: raw.end, coverage: coverage(raw.checked, raw.planned),
    value: NO_VALUE_STATES.has(state) ? null : raw.value,
    evidenceId: raw.evidenceId,
  };
}
function compare(current, prior) {
  if (!prior) return { state: "unavailable", reason: "baseline_not_supplied", difference: null };
  if (!["observed", "verified_zero"].includes(current.state) || !["observed", "verified_zero"].includes(prior.state)) {
    return { state: "unavailable", reason: "baseline_or_current_not_fully_observed", difference: null };
  }
  const same = ["provider", "cohortId", "scopeId", "method", "market", "locale", "device"].every(key => current[key] === prior[key]) &&
    current.coverage.planned === prior.coverage.planned &&
    time(current.end) - time(current.start) === time(prior.end) - time(prior.start) &&
    time(prior.end) <= time(current.start) && prior.evidenceId !== current.evidenceId;
  return same ? { state: "observed", reason: "compatible_samples", difference: current.value - prior.value }
    : { state: "unavailable", reason: "incompatible_samples", difference: null };
}

const CITATION_PANEL = Object.freeze({ branded: ["A01"], unbranded: ["A04", "A06", "A10"] });
const CITATION_PROMPT_IDS = new Set(Object.values(CITATION_PANEL).flat());
const CITATION_SURFACES = Object.freeze([
  ["google-ai-mode", "Google AI Mode", "manual-prompt-sample"],
  ["chatgpt-search", "ChatGPT Search", "manual-prompt-sample"],
  ["bing-copilot-partners", "Bing / Copilot / select partners", "publisher-page-export"],
]);

function citationCapture(row, period, asOf) {
  const observed = time(row?.observedAt);
  return observed !== null && observed <= asOf && row.observedAt.startsWith(period) && id(row.evidenceId);
}

function citationPromptPanel(row, period, asOf) {
  if (!citationCapture(row, period, asOf) || row.panelVersion !== "uk-citations/v1" ||
      row.market !== "GB" || row.locale !== "en-GB" || !["desktop", "mobile"].includes(row.device) ||
      !["signed-out", "signed-in"].includes(row.session) || !Array.isArray(row.prompts) || row.prompts.length > CITATION_PROMPT_IDS.size) return null;
  const seen = new Set();
  const prompts = [];
  for (const entry of row.prompts) {
    if (!CITATION_PROMPT_IDS.has(entry?.id) || seen.has(entry.id) || !["answer", "no-ai-answer", "unavailable"].includes(entry.outcome) ||
        !Array.isArray(entry.ownedLinks) || entry.ownedLinks.length > 10 ||
        (entry.outcome !== "answer" && entry.ownedLinks.length)) return null;
    const ownedLinks = entry.ownedLinks.map(value => typeof value === "string" && value.startsWith(DISCOVERY_ORIGIN + "/") ? safeOwnedUrl(value) : null);
    if (ownedLinks.includes(null) || new Set(ownedLinks).size !== ownedLinks.length) return null;
    seen.add(entry.id);
    prompts.push({ id: entry.id, outcome: entry.outcome, ownedLinks });
  }
  const groups = Object.entries(CITATION_PANEL).map(([cohort, ids]) => {
    const checked = prompts.filter(p => ids.includes(p.id) && p.outcome !== "unavailable");
    const cited = checked.filter(p => p.ownedLinks.length).length;
    return { cohort, planned: ids.length, checked: checked.length,
      answers: checked.length ? checked.filter(p => p.outcome === "answer").length : null,
      promptsWithOwnedCitation: checked.length === ids.length || cited > 0 ? cited : null };
  });
  const checked = groups.reduce((total, group) => total + group.checked, 0);
  return { status: checked === CITATION_PROMPT_IDS.size ? "complete_sample" : checked ? "partial_sample" : "unavailable",
    evidenceId: row.evidenceId, observedAt: row.observedAt, panelVersion: row.panelVersion,
    market: row.market, locale: row.locale, device: row.device, session: row.session, groups,
    prompts: prompts.sort((a, b) => a.id.localeCompare(b.id)) };
}

function citationPublisherPages(row, period, asOf) {
  const start = time(row?.start), end = time(row?.end);
  if (!citationCapture(row, period, asOf) || start === null || end === null || start >= end ||
      end > time(row.observedAt) || end - start > 32 * 86400000 || row.property !== DISCOVERY_ORIGIN ||
      !Array.isArray(row.pages) || !row.pages.length || row.pages.length > 20) return null;
  const seen = new Set();
  const pages = [];
  for (const item of row.pages) {
    const url = typeof item?.url === "string" && item.url.startsWith(DISCOVERY_ORIGIN + "/") ? safeOwnedUrl(item.url) : null;
    if (!url || seen.has(url) || !integer(item.citations) || item.citations === 0) return null;
    seen.add(url);
    pages.push({ url, citations: item.citations });
  }
  return { status: "export_sample", evidenceId: row.evidenceId, observedAt: row.observedAt,
    start: row.start, end: row.end, pages: pages.sort((a, b) => b.citations - a.citations || a.url.localeCompare(b.url)) };
}

function aiCitationCoverage(raw, period, asOf) {
  const rows = Array.isArray(raw) && raw.length <= CITATION_SURFACES.length ? raw : [];
  return CITATION_SURFACES.map(([surface, label, method]) => {
    const matches = rows.filter(row => row?.surface === surface);
    const row = matches.length === 1 ? matches[0] : null;
    const result = method === "publisher-page-export" ? citationPublisherPages(row, period, asOf) : citationPromptPanel(row, period, asOf);
    return { surface, label, method, ...(result || { status: "unavailable" }) };
  });
}

function peerObservations(raw, asOf) {
  const rows = Array.isArray(raw) && raw.length <= PEERS.length ? raw : [];
  return PEERS.map(([peerId, name, url]) => {
    const matches = rows.filter(row => row?.peerId === peerId);
    const row = matches.length === 1 ? matches[0] : null;
    const observed = time(row?.observedAt);
    const status = statusOf(row?.httpStatus);
    const valid = row && row.url === url && observed !== null && observed <= asOf && id(row.evidenceId) &&
      ["observed", "unavailable"].includes(row.state) &&
      (row.state !== "observed" || (status !== null && status >= 200 && status < 300));
    const stale = valid && asOf - observed > 40 * 86400000;
    return {
      peerId, name, url, role: "editorial-peer", state: !valid ? "unavailable" : stale ? "stale" : row.state,
      reason: !valid ? "no_valid_peer_sample" : stale ? "stale" : row.state === "observed" ? "public_sample" : "source_unavailable",
      observedAt: valid ? row.observedAt : null, evidenceId: valid ? row.evidenceId : null, httpStatus: valid && !stale ? status : null,
    };
  });
}
function buildActions(technical, period) {
  return technical.routes.filter(row => row.state === "observed" && row.httpStatus >= 400).map(row => {
    const route = new URL(row.url).pathname;
    const critical = OWNED_CRITICAL.has(route) && technical.deployedSha && technical.sourceCaptureId;
    return {
      id: hashId("WD-", row.url + "|non-success-status"), roadmapId: "W01", priority: critical ? "P0" : "P1",
      scope: "owned", url: row.url, observation: `HTTP ${row.httpStatus} in retained source sample`,
      sourceCaptureId: technical.sourceCaptureId, confidence: critical ? "high" : "partial", effort: "verify first",
      ownerRepository: "Jonathan-Harris1975/jonathan-harris-website", disposition: "manual_review",
      action: "Confirm this public route's intended response and navigation before changing it.",
      expectedReaderOutcome: "Readers can reach the intended public information without an error.",
      acceptance: "Repeat the observed route check against the same intended journey on the next verified release.",
      rollback: "If a later approved route change regresses the intended destination, revert that change.",
      reviewPeriod: period,
    };
  }).sort((a, b) => a.priority.localeCompare(b.priority) || a.url.localeCompare(b.url)).slice(0, 3);
}

export function buildWebsiteDiscoveryEvidence({ origin, generatedAt, sessionId, stageReports, imported, importState = "not_supplied", collected = [] } = {}) {
  if (origin !== DISCOVERY_ORIGIN && origin !== DISCOVERY_ORIGIN + "/") return null;
  const asOf = time(generatedAt);
  if (asOf === null) return null;
  const period = generatedAt.slice(0, 7);
  const technical = fromRetainedSeo(stageReports?.seoAeoGeo, generatedAt);
  const valid = imported?.schemaVersion === DISCOVERY_IMPORT_SCHEMA && imported?.origin === DISCOVERY_ORIGIN &&
    imported?.period === period && Array.isArray(imported?.observations) && imported.observations.length <= MAX_OBSERVATIONS;
  const observations = [];
  const seen = new Set();
  const sources = [
    ...(Array.isArray(collected) && collected.length <= SCHEDULED_SOURCES.size
      ? collected.map(row => ({ row, provenance: "governed_collection" })) : []),
    ...(valid ? imported.observations.map(row => ({ row, provenance: "operator_import" })) : []),
  ];
  for (const { row, provenance } of sources) {
    if (!record(row) || typeof row.kind !== "string" || !Object.hasOwn(SOURCES, row.kind)) continue;
    const source = SOURCES[row.kind];
    if (!source.providers.includes(row.provider) ||
        (provenance === "governed_collection" && !SCHEDULED_SOURCES.has(row.provider)) ||
        (provenance === "operator_import" && ["cloudflare-ai-crawl-control", "cloudflare-self-identified-ua", "google-search-console-inspection"].includes(row.provider))) continue;
    const current = checkSample(row.current, asOf, row);
    if (!current || !current.observedAt.startsWith(period)) continue;
    const key = [row.kind, row.provider, current.cohortId, current.scopeId].join("|");
    if (seen.has(key)) {
      const previous = observations.find(item => item.key === key);
      if (previous.provenance === provenance) previous.duplicate = true;
      continue;
    }
    seen.add(key);
    observations.push({
      key, kind: row.kind, roadmapId: source.roadmapId, provenance,
      unit: row.provider === "cloudflare-self-identified-ua" ? "self-identified-user-agent-requests" : source.unit,
      current, comparison: compare(current, checkSample(row.baseline, asOf, row, { baseline: true })),
    });
  }
  const accepted = observations.filter(item => !item.duplicate).sort((a, b) => a.key.localeCompare(b.key));
  const sourceStates = Object.entries(SOURCES).map(([kind, source]) => {
    const samples = accepted.filter(item => item.kind === kind);
    const scheduled = samples.filter(row => row.provenance === "governed_collection");
    return { kind, roadmapId: source.roadmapId, status: samples.length ? "supplied" : "unavailable",
      reason: scheduled.length ? "bounded_governed_receipt_present" :
        samples.length ? "operator_supplied_not_independently_verified" : "no_valid_authorised_observation", samples: samples.length };
  });
  return {
    schemaVersion: DISCOVERY_SCHEMA, origin: DISCOVERY_ORIGIN, sessionId: id(sessionId), generatedAt, period,
    advisoryOnly: true, technical, observations: accepted, sourceStates,
    aiCitationCoverage: aiCitationCoverage(valid ? imported.aiCitationCoverage : null, period, asOf),
    peers: peerObservations(valid ? imported.peers : null, asOf), actions: buildActions(technical, period),
    import: { state: valid ? "operator_supplied" : imported != null ? "invalid" : importState },
    providerExecution: "disabled",
    providerExecutionScope: "council_report_read_only",
    providerReadiness: DEFERRED_PROVIDERS.map(provider => ({
      provider, credentialPresence: "not_checked", liveAdapter: "not_enabled", accountApprovalAndTerms: "unverified",
      liveCall: "not_attempted",
      retainedCollectionEvidence: accepted.some(row => row.current.provider === provider && row.provenance === "governed_collection")
        ? "available" : "unavailable",
    })),
    limitations: [
      "Public responses and expected canonicals do not prove indexing, reach or ranking.",
      "Crawler access, indexation, answers, mentions, citations, visits and actions are independent observations.",
      "An absent result is not a verified zero. Peer samples are not traffic estimates, backlinks or rankings.",
      "Free Cloudflare crawler samples match self-identified User-Agent headers that can be spoofed. They are not verified bot identities.",
    ],
  };
}
