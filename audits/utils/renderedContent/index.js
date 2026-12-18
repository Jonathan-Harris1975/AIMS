import { getObjectAsBuffer } from "../../../services/shared/utils/r2-client.js";
import { getNewsletterProfile } from "../../../services/newsletter/config/profiles.js";
import { openContentBrowser } from "./chromium.js";
import { MAX_PNG, REVISION, SURFACES, VIEWPORTS, normaliseBaseline, pngHash, visualMetrics } from "./metrics.js";

export const BASELINE_BUCKET = "metasystem";
export const BASELINE_KEY = "content-render-qa/approved-baselines.json";
const HTML_MAX = 350_000;
const HERO_MAX = 600_000;
const MANIFEST_MAX = 24_000;
const SHA = /^[a-f0-9]{64}$/u;
const MAX_RUN_MS = 50_000;
const safeKey = v => typeof v === "string" && /^[a-z0-9_-][a-z0-9_./-]{1,260}$/iu.test(v) && !v.split("/").some(s => s === ".." || s === "." || !s);
const stamp = v => typeof v === "string" ? Date.parse(v) : NaN;
const isBlogPost = key => /^(?!newsletter\/)[-a-z0-9_/]+\/index\.html$/iu.test(key);
const matches = (candidate, name) => candidate?.surface === name && safeKey(candidate.key) && typeof candidate.sha256 === "string" && SHA.test(candidate.sha256);

export function selectContentCandidate(surface, items) {
  let best = null;
  for (const item of Array.isArray(items) ? items : []) {
    const key = item?.key;
    const digest = item?.sha256;
    const date = stamp(item?.observedAt);
    if (!safeKey(key) || (surface === "blog" && !isBlogPost(key)) || !SHA.test(digest || "") || !Number.isFinite(date)) continue;
    if (!best || date > stamp(best.observedAt) || (date === stamp(best.observedAt) && key < best.key)) {
      best = { surface, key, sha256: digest, observedAt: item.observedAt, ...(item.hero ? { hero: item.hero } : {}) };
    }
  }
  return best;
}

function timeout(promise, delay) {
  let id;
  return Promise.race([promise, new Promise((_, reject) => {
    id = setTimeout(() => reject(new Error("Content QA evidence deadline")), delay);
    id.unref?.();
  })]).finally(() => clearTimeout(id));
}

const safeViewportReads = (surface, profile, candidate) => {
  if (!matches(candidate, surface)) return null;
  if (surface === "blog") return isBlogPost(candidate.key) ? "blog" : null;
  if (surface === "transcript") return /\.html$/iu.test(candidate.key) ? "transcript" : null;
  const prefix = profile?.storage?.keyPrefix;
  return safeKey(prefix) && candidate.key.startsWith(prefix + "/") && /^\d{4}-\d{2}-\d{2}\/[a-z0-9._-]+\/email\.html$/iu.test(candidate.key.slice(prefix.length + 1))
    ? "blog" : null;
};

function isBoundedPng(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length >= 33 && bytes.length <= HERO_MAX && bytes.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
    bytes.toString("ascii", 12, 16) === "IHDR" && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0 &&
    bytes.readUInt32BE(16) * bytes.readUInt32BE(20) <= 4_000_000;
}

async function withApprovedInlineHero(html, candidate, profile, read) {
  const key = candidate.hero?.key;
  const raw = candidate.hero?.url;
  if (!safeKey(key) || !key.startsWith(profile?.storage?.keyPrefix + "/") || typeof raw !== "string" ||
      !/^https:\/\/(?:[a-z0-9-]+\.)?jonathan-harris\.online\/[a-z0-9./_-]+$/iu.test(raw) || !html.includes(raw)) return html;
  try {
    const png = await timeout(read("blogImages", key, { maxBytes: HERO_MAX }), 1600);
    return isBoundedPng(png) ? html.replaceAll(raw, "data:image/png;base64," + png.toString("base64")) : html;
  } catch { return html; }
}

export async function collectRenderedContentQa({ sources = {}, capturedAt, open = openContentBrowser, read = getObjectAsBuffer } = {}) {
  const profile = getNewsletterProfile("ai-edge");
  const v = sources.newsletter?.report?.profiles;
  const candidates = {
    newsletter: Array.isArray(v) ? v.find(p => p?.profileId === "ai-edge")?.renderedQaCandidate : null,
    transcript: sources.podcastTranscript?.report?.renderedQaCandidate,
    blog: sources.publishedContent?.report?.renderedQaCandidate,
  };
  const started = Date.now();
  const rows = SURFACES.map(surface => ({ surface, status: "no_archived_html", viewports: [] }));
  const empty = reason => ({ schemaVersion: REVISION, status: "unavailable", reason, capturedAt, rows });
  if (!SURFACES.some(surface => safeViewportReads(surface, profile, candidates[surface]))) return empty("no_exact_owned_artifacts");
  let browser;
  try { browser = await open(); }
  catch { return empty("isolated_chromium_unavailable"); }
  let baselines = new Map();
  try {
    try {
      const raw = await timeout(read(BASELINE_BUCKET, BASELINE_KEY, { maxBytes: MANIFEST_MAX }), 1800);
      if (Buffer.isBuffer(raw) && raw.length <= MANIFEST_MAX) baselines = normaliseBaseline(JSON.parse(raw.toString("utf8")), capturedAt);
    } catch { /* no approved baseline is not a passing comparison */ }
    for (const row of rows) {
      if (Date.now() - started >= MAX_RUN_MS - 15000) { row.status = "budget_limited"; continue; }
      const candidate = candidates[row.surface];
      const bucket = safeViewportReads(row.surface, profile, candidate);
      if (!bucket) continue;
      row.status = "source_unavailable";
      try {
        const retained = await timeout(read(bucket, candidate.key, { maxBytes: HTML_MAX }), 1800);
        if (!Buffer.isBuffer(retained) || retained.length > HTML_MAX || pngHash(retained) !== candidate.sha256) {
          row.status = "source_changed_or_invalid";
          continue;
        }
        const body = retained.toString("utf8");
        const html = row.surface === "newsletter" ? await withApprovedInlineHero(body, candidate, profile, read) : body;
        const inputSha256 = pngHash(Buffer.from(html));
        row.status = "partial";
        row.source = { bucket, key: candidate.key, htmlSha256: candidate.sha256, inputSha256 };
        for (const viewportName of Object.keys(VIEWPORTS)) {
          if (Date.now() - started >= MAX_RUN_MS - 13000) break;
          try {
            const render = await browser.capture(html, viewportName);
            const baseline = baselines.get(row.surface + ":" + viewportName);
            let reference;
            if (baseline && baseline.browser === browser.version) {
              try { reference = await timeout(read(BASELINE_BUCKET, "content-render-qa/png/" + baseline.pngSha256 + ".png", { maxBytes: MAX_PNG }), 1600); }
              catch { /* missing approved reference bytes */ }
            }
            const metrics = visualMetrics({ screenshot: render.screenshot, viewportName, browser: browser.version, inputSha256, baseline, reference });
            row.viewports.push({ viewport: viewportName, ...metrics, accessibility: render.accessibility, resources: render.coverage });
          } catch { row.viewports.push({ viewport: viewportName, status: "render_unavailable" }); }
        }
        if (row.viewports.length === 2 && row.viewports.every(v => v.accessibility?.status === "automated_sample" &&
            v.resources?.loadedImages === v.resources?.imageElements &&
            v.resources?.loadedStylesheets === v.resources?.externalStylesheets && v.palette?.status === "observed")) {
          row.status = "observed";
        }
      } catch { /* keep explicit status and the other samples */ }
    }
    return { schemaVersion: REVISION, capturedAt, browser: browser.version,
      status: rows.every(r => r.status === "observed") ? "observed" : rows.some(r => r.viewports.some(x => x.screenshotSha256)) ? "partial" : "unavailable",
      scope: "Archived content only, offline, viewport sample. No WCAG, inbox, live-page or SEO verification.", rows };
  } finally { try { await browser.close(); } catch { /* ancillary only */ } }
}

const esc = v => String(v ?? "unavailable").replace(/[&<>"']/g, x => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[x]);
const cell = v => "<td>" + esc(v) + "</td>";
export function renderRenderedContentQa(report) {
  if (report?.schemaVersion !== REVISION || !Array.isArray(report.rows)) return "";
  const rows = report.rows.flatMap(row => row.viewports.length ? row.viewports.map(v => "<tr>" +
    [row.surface, v.viewport, row.status, v.accessibility?.violations, v.accessibility?.incomplete,
      (v.accessibility?.findings || []).map(x => x.rule + " (" + x.affectedNodes + ")").join(", ") || "—", v.palette?.colours?.join(" "),
      v.regression?.status, v.regression?.differencePercent, v.resources ? v.resources.loadedImages + "/" + v.resources.imageElements : null,
      v.resources ? v.resources.loadedStylesheets + "/" + v.resources.externalStylesheets : null,
      row.source?.key].map(cell).join("") + "</tr>") : ["<tr>" + cell(row.surface) + cell("—") + cell(row.status) + '<td colspan="9">No measured viewport.</td></tr>']);
  return "<section><h2>Rendered content QA</h2><p>" + esc(report.status) + ": " + esc(report.scope || report.reason) +
    " Missing approved baselines are not a pass. Palette and pixel differences require review.</p><table><thead><tr>" +
    ["Content", "Viewport", "Coverage", "Axe rules flagged", "Manual rule checks", "Flagged rules", "Palette", "Pixel comparison",
      "Difference %", "Images loaded", "External CSS loaded", "Archived artefact"].map(x => "<th>" + esc(x) + "</th>").join("") +
    "</tr></thead><tbody>" + rows.join("") + "</tbody></table></section>";
}
