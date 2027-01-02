import { createHash } from "node:crypto";
import { getWebsiteAuditPolicy } from "./websiteAuditPolicy.js";
import { readSageGithub, selectedMode } from "../../services/shared/sage-read-egress.js";

const ISSUE_URL = "https://github.com/Jonathan-Harris1975/jonathan-harris-website/issues/170";
const ISSUE_API = "https://api.github.com/repos/Jonathan-Harris1975/jonathan-harris-website/issues/170";
const WEBSITE_SOURCE = "https://raw.githubusercontent.com/Jonathan-Harris1975/jonathan-harris-website/";
const SITE = "https://jonathan-harris.online";
const RELEASE = SITE + "/release.json";
const CRAWLER_CHECKSUMS = SITE + "/config/crawler-checksums.json";
const VALID_STATUSES = new Set(["passed", "failed", "not_verified"]);

function clean(value) {
  return String(value || "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function extractIssue170Checklist(body) {
  return String(body || "").split(/\r?\n/).flatMap((line) => {
    const match = /^\s*-\s*\[([ xX])\]\s+(.+?)\s*$/.exec(line);
    return match ? [{ checked: match[1].toLowerCase() === "x", title: match[2].trim().slice(0, 600) }] : [];
  });
}

async function fetchIssue170(fetchImpl, token) {
  let payload;
  if (selectedMode(process.env, "AIMS_GITHUB_READ_EGRESS_MODE")) {
    payload = await readSageGithub("issue170", { fetcher: fetchImpl });
  } else {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "aims-monthly-website-audit", "X-GitHub-Api-Version": "2022-11-28" };
  if (token) headers.Authorization = "Bearer " + token;
  const response = await fetchImpl(ISSUE_API, { headers, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error("github-issue-http-" + response.status);
  payload = await response.json();
  }
  if (payload?.number !== 170 || typeof payload.body !== "string") throw new Error("github-issue-invalid");
  return { checked: extractIssue170Checklist(payload.body), state: payload.state, updatedAt: payload.updated_at || null };
}

function sitemapEntries(xml) {
  if (!/<urlset\b/.test(xml) || !/<\/urlset>/.test(xml)) return null;
  const rows = [...xml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)].map((match) => {
    const loc = /<loc>\s*([^<]+?)\s*<\/loc>/i.exec(match[1]);
    const lastmod = /<lastmod>\s*([^<]+?)\s*<\/lastmod>/i.exec(match[1]);
    return { loc: loc?.[1]?.trim() || "", lastmod: lastmod?.[1]?.trim() || "" };
  });
  if (!rows.length || rows.some((row) => !row.loc)
      || new Set(rows.map((row) => row.loc)).size !== rows.length) return null;
  return new Map(rows.map((row) => [row.loc, row.lastmod]));
}

async function websiteRelease(fetchImpl, options) {
  const response = await fetchImpl(RELEASE, options);
  if (!response.ok) return null;
  const value = await response.json().catch(() => null);
  return value?.branch === "main" && value.deployment === "cloudflare-pages"
    && /^[a-f0-9]{40}$/.test(value.commit_sha || "") ? value.commit_sha : null;
}

function staticProjection(staticXml, live) {
  // Pages retains the static entries when appending runtime URLs. Recreate only
  // the governed layer, in source order, and confirm its exact build checksum.
  return staticXml.replace(/<url\b[^>]*>[\s\S]*?<\/url>/gi, (block) => {
    const loc = /<loc>\s*([^<]+?)\s*<\/loc>/i.exec(block)?.[1]?.trim();
    const date = live.get(loc) || "";
    const current = /(<lastmod>\s*)([^<]+?)(\s*<\/lastmod>)/i.exec(block);
    // Do not infer a new XML layout. This is the exact format used by the
    // website generator for optional YYYY-MM-DD lastmod values.
    if (current) {
      return date ? block.replace(current[0], () => current[1] + date + current[3])
        : block.replace(/^[ \t]*<lastmod>[^<]+<\/lastmod>\r?\n/m, "")
          .replace(current[0], "");
    }
    return date ? block.replace(/^( +)(<\/url>)$/m, "$1  <lastmod>" + date + "</lastmod>\n$1$2") : block;
  });
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

async function probeR2Sitemap(fetchImpl) {
  const options = { signal: AbortSignal.timeout(12000), cache: "no-store", redirect: "error" };
  const revision = await websiteRelease(fetchImpl, options);
  if (!revision) {
    return { status: "not_verified", reason: "Production Website release SHA could not be established", evidence: [RELEASE] };
  }
  const staticSitemap = WEBSITE_SOURCE + revision + "/sitemap.xml";
  const [manifestResponse, sitemapResponse, staticResponse, checksumResponse] = await Promise.all([
    fetchImpl(SITE + "/blog/posts.json", options),
    fetchImpl(SITE + "/sitemap.xml", options),
    fetchImpl(staticSitemap, options),
    fetchImpl(CRAWLER_CHECKSUMS, options).catch(() => null),
  ]);
  if (await websiteRelease(fetchImpl, options) !== revision) {
    return { status: "not_verified", reason: "Website release changed during sitemap verification", evidence: [RELEASE] };
  }
  if (!manifestResponse.ok || !sitemapResponse.ok) {
    return { status: "failed", reason: "Live R2 manifest or sitemap returned non-200", evidence: [] };
  }
  if (!staticResponse.ok) {
    return { status: "not_verified", reason: "Governed static sitemap could not be retrieved", evidence: [] };
  }
  if (manifestResponse.headers.get("x-blog-manifest-source") !== "r2") {
    return { status: "not_verified", reason: "Blog manifest R2 source was not verified", evidence: [] };
  }
  const manifest = await manifestResponse.json();
  const [xml, staticXml] = await Promise.all([sitemapResponse.text(), staticResponse.text()]);
  const items = manifest?.items;
  if (!Array.isArray(items)) return { status: "failed", reason: "R2 manifest has no valid items array", evidence: [] };
  if (items.length > 5000) return { status: "not_verified", reason: "Manifest exceeded safe audit item limit", evidence: [] };
  const live = sitemapEntries(xml);
  const governed = sitemapEntries(staticXml);
  if (!live || !governed) return { status: "failed", reason: "Sitemap XML is malformed or contains duplicate URLs", evidence: [] };
  const missingStatic = [...governed.keys()].filter((url) => !live.has(url)
    && !(items.length === 0 && url === SITE + "/blog/weekly/"));
  if (missingStatic.length) {
    return { status: "failed", reason: missingStatic.length + " governed static sitemap URLs are missing", evidence: [staticSitemap] };
  }
  const changed = [...governed].filter(([url, date]) => live.has(url) && live.get(url) !== date);
  const invalidStaticDates = changed.filter(([url]) => live.get(url) && !validDate(live.get(url)));
  if (invalidStaticDates.length) {
    return { status: "failed", reason: invalidStaticDates.length + " governed static sitemap dates are invalid", evidence: [staticSitemap] };
  }
  const slugs = items.map((row) => row?.slug);
  if (slugs.some((slug) => typeof slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))
      || new Set(slugs).size !== slugs.length) {
    return { status: "failed", reason: "R2 manifest contains missing, invalid or duplicate slugs", evidence: [] };
  }
  let missing = 0;
  let invalidDates = 0;
  for (const item of items) {
    const expected = SITE + "/blog/posts/" + item.slug + "/";
    const publishedAt = new Date(item.updated_at || item.published_at || "");
    if (!Number.isFinite(publishedAt.getTime())) { invalidDates += 1; continue; }
    if (live.get(expected) !== publishedAt.toISOString().slice(0, 10)) missing += 1;
  }
  if (invalidDates) {
    return { status: "failed", reason: invalidDates + " R2 blog posts lack verifiable publication dates", evidence: [SITE + "/blog/posts.json"] };
  }
  if (missing) {
    return { status: "failed", reason: missing + " R2 blog articles or publication dates absent from live sitemap",
      evidence: [SITE + "/sitemap.xml", SITE + "/blog/posts.json"] };
  }
  if (sitemapResponse.headers.get("x-blog-sitemap-source") !== "r2"
      || Number(sitemapResponse.headers.get("x-blog-posts-in-sitemap")) !== items.length) {
    return { status: "failed", reason: "Sitemap runtime has not confirmed R2 manifest parity", evidence: [SITE + "/sitemap.xml"] };
  }
  if (changed.length) {
    const proof = checksumResponse?.ok ? await checksumResponse.json().catch(() => null) : null;
    const entry = proof?.files?.["sitemap.xml"];
    if (entry?.url !== SITE + "/sitemap.xml" || !/^[a-f0-9]{64}$/.test(entry.sha256 || "")) {
      return { status: "not_verified", reason: "Static sitemap dates differ and the deployed build checksum is unavailable",
        evidence: [staticSitemap, CRAWLER_CHECKSUMS] };
    }
    // An empty R2 archive is removed by the runtime; preserve its source value
    // when reconstructing the static fingerprint.
    const projectedDates = new Map(live);
    if (items.length === 0 && !live.has(SITE + "/blog/weekly/") && governed.has(SITE + "/blog/weekly/")) {
      projectedDates.set(SITE + "/blog/weekly/", governed.get(SITE + "/blog/weekly/"));
    }
    const observed = createHash("sha256").update(staticProjection(staticXml, projectedDates)).digest("hex");
    if (observed !== entry.sha256) {
      return { status: "failed", reason: changed.length + " governed static sitemap dates do not match the deployed build checksum",
        evidence: [staticSitemap, CRAWLER_CHECKSUMS] };
    }
  }
  return {
    status: "passed",
    reason: "Verified " + items.length + " R2 articles and " + governed.size
      + " governed static URLs in canonical sitemap (" + live.size + " unique URLs)"
      + (changed.length ? "; " + changed.length + " build-generated dates verified by checksum" : ""),
    evidence: [SITE + "/sitemap.xml", SITE + "/blog/posts.json", RELEASE, staticSitemap,
      ...(changed.length ? [CRAWLER_CHECKSUMS] : [])],
  };
}

function stageEvidence(row, stageReports = {}) {
  const proof = [];
  for (const source of row.evidenceSources || []) {
    const stage = stageReports[source];
    if (!stage || typeof stage !== "object") continue;
    const url = stage.reportJsonUrl;
    if (typeof url === "string" && url.trim()) proof.push(url.trim());
  }
  return [...new Set(proof)];
}

function explicitAttestation(row, stageReports = {}, now = new Date()) {
  for (const source of row.evidenceSources || []) {
    const stage = stageReports[source];
    if (!stage || String(stage.status).toLowerCase() !== "completed"
        || stage.requiredArtifactSetReady !== true || stage.reportJsonLoaded !== true) continue;
    const entries = Array.isArray(stage.acceptanceEvidence) ? stage.acceptanceEvidence : [];
    const evidence = entries.find((entry) => entry?.id === row.id);
    if (!evidence || !VALID_STATUSES.has(evidence.status)) continue;
    // A stage score or model-written summary is not acceptance proof. Require an exact
    // revision, contemporaneous verification time, and a retained audit artefact.
    if (!/^[a-f0-9]{40}$/.test(evidence.sourceRevisionSha || "")
        || evidence.sourceRevisionSha !== stage.sourceRevisionSha
        || stage.liveSourceParity !== "matched"
        || !Number.isFinite(Date.parse(evidence.verifiedAt || ""))
        || Date.parse(evidence.verifiedAt) < now.getTime() - 35 * 86400000
        || Date.parse(evidence.verifiedAt) > now.getTime() + 300000
        || typeof evidence.artifactUrl !== "string" || !evidence.artifactUrl.startsWith("r2://audits/")) continue;
    return { status: evidence.status, reason: evidence.summary || "Explicit deterministic source attestation", evidence: [evidence.artifactUrl] };
  }
  return null;
}

export async function buildWebsiteIssue170Coverage({
  stageReports = {},
  fetchImpl = fetch,
  githubToken = process.env.GITHUB_TOKEN_WEBSITE_AUDITS || "",
  now = new Date(),
} = {}) {
  const definitions = getWebsiteAuditPolicy().issue170Acceptance.rules;
  const results = await Promise.allSettled([
    fetchIssue170(fetchImpl, githubToken),
    probeR2Sitemap(fetchImpl),
  ]);
  const issue = results[0].status === "fulfilled" ? results[0].value : null;
  const sitemap = results[1].status === "fulfilled" ? results[1].value : null;
  const issueChecklist = issue?.checked || [];
  const mapped = new Set();
  const rows = definitions.map((definition) => {
    const match = definition.issueText
      ? issueChecklist.find((item, index) => {
        if (clean(item.title) === clean(definition.issueText)) { mapped.add(index); return true; }
        return false;
      }) : null;
    let status = "not_verified";
    let reason = "Full acceptance evidence has not been supplied by the required audit sources.";
    let proof = stageEvidence(definition, stageReports);
    const attestation = explicitAttestation(definition, stageReports, now);
    if (attestation) { status = attestation.status; reason = attestation.reason; proof = [...proof, ...attestation.evidence]; }
    if (definition.id === "W170-12") {
      status = sitemap?.status || "not_verified";
      reason = sitemap?.reason || "Live sitemap and R2 comparison unavailable in this run.";
      proof = [...proof, ...(sitemap?.evidence || [])];
    }
    if (definition.issueText && !match) {
      status = "not_verified";
      reason = "Issue #170 checklist item not confirmed in the live GitHub source; audit must resynchronise.";
    }
    return {
      id: definition.id, title: definition.title, status, reason,
      owner: definition.owner, evidenceSources: definition.evidenceSources,
      acceptanceCriterion: definition.acceptance, evidence: [...new Set(proof)],
      githubCheckboxChecked: match ? match.checked : null,
      sourceIssue: ISSUE_URL,
    };
  });
  for (let index = 0; index < issueChecklist.length; index += 1) {
    if (mapped.has(index)) continue;
    const item = issueChecklist[index];
    rows.push({
      id: "W170-UNMAPPED-" + String(index + 1).padStart(2, "0"),
      title: clean(item.title).slice(0, 200),
      status: "not_verified",
      reason: "A new or altered issue #170 checklist item has no audited evidence mapping; update the acceptance policy.",
      owner: "Website audit governance", evidenceSources: [], acceptanceCriterion: "Create a verified evidence mapping and rerun this requirement.",
      evidence: [], githubCheckboxChecked: item.checked, sourceIssue: ISSUE_URL,
    });
  }
  if (!issue) rows.push({
    id: "W170-SYNC", title: "Live GitHub issue #170 checklist synchronisation",
    status: "not_verified", reason: "The live issue checklist could not be fetched; do not certify coverage from a stale local policy.",
    owner: "Website audit governance", evidenceSources: [], acceptanceCriterion: "Fetch and map all issue #170 checklist entries from GitHub.",
    evidence: [], githubCheckboxChecked: null, sourceIssue: ISSUE_URL,
  });
  const passed = rows.filter((row) => row.status === "passed").length;
  const failed = rows.filter((row) => row.status === "failed").length;
  const notVerified = rows.filter((row) => row.status === "not_verified").length;
  return {
    schemaVersion: "website-issue-170-coverage/v1", sourceIssue: ISSUE_URL,
    checkedAt: now.toISOString(), liveIssueSynced: Boolean(issue),
    issueUpdatedAt: issue?.updatedAt || null,
    checklistItemsOnIssue: issueChecklist.length,
    requiredCount: rows.length, passed, failed, notVerified,
    acceptanceComplete: Boolean(issue) && rows.length > 0 && passed === rows.length,
    rows,
  };
}

export function issue170CoverageLedger(coverage) {
  return (coverage?.rows || []).filter((row) => row.status !== "passed").map((row) => ({
    findingId: row.id,
    title: "Issue #170 acceptance: " + row.title,
    rootCause: row.reason,
    severity: row.status === "failed" ? "High" : "Medium",
    confidence: row.status === "failed" ? "Confirmed" : "Needs Verification",
    classification: "manual_review",
    fixClass: "",
    affected: [row.sourceIssue],
    affectedPaths: [],
    evidence: [row.sourceIssue, ...row.evidence],
    exactRemediation: "Collect the specified acceptance evidence from " + row.evidenceSources.join(", ")
      + " and verify this requirement. Determine root cause and file paths before authorising any code fix.",
    expectedGain: "Verifiable closure of website acceptance requirement " + row.id,
    effort: "Medium Lift", owner: row.owner,
    acceptanceCriterion: row.acceptanceCriterion,
    verificationMethod: "Rerun monthly website acceptance and verify issue #170 source plus retained audit artefacts.",
    sourceFindingIds: [row.id],
  }));
}
