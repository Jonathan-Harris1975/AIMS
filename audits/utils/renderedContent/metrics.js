import { createHash } from "node:crypto";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import quantize from "@lokesh.dhakar/quantize";

export const REVISION = "content-render-qa/v1";
export const MAX_PNG = 3 * 1024 * 1024;
export const VIEWPORTS = Object.freeze({
  mobile: Object.freeze({ width: 390, height: 844, isMobile: true }),
  desktop: Object.freeze({ width: 1024, height: 900, isMobile: false }),
});
export const SURFACES = Object.freeze(["blog", "newsletter", "transcript"]);
export const pngHash = bytes => createHash("sha256").update(bytes).digest("hex");
const HASH = /^[0-9a-f]{64}$/u;
const CURRENT_PNG_SIG = "89504e470d0a1a0a";
const round = n => Math.round(n * 100) / 100;

export function decodeCapture(buffer, viewport) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33 || buffer.length > MAX_PNG ||
      buffer.subarray(0, 8).toString("hex") !== CURRENT_PNG_SIG || buffer.toString("ascii", 12, 16) !== "IHDR" ||
      buffer.readUInt32BE(16) !== viewport.width || buffer.readUInt32BE(20) !== viewport.height) throw new Error("Incompatible capture");
  const decoded = PNG.sync.read(buffer);
  if (decoded.width !== viewport.width || decoded.height !== viewport.height || decoded.data.length !== viewport.width * viewport.height * 4) {
    throw new Error("Invalid viewport pixels");
  }
  return decoded;
}

export function dominantPalette(image) {
  const samples = [];
  for (let i = 0; i < image.data.length; i += 4 * 53) {
    const [r, g, b, alpha] = image.data.subarray(i, i + 4);
    // Colour Thief-style quantisation: skip transparent pixels and near-white background.
    if (alpha < 220 || (r >= 250 && g >= 250 && b >= 250)) continue;
    samples.push([r, g, b]);
  }
  if (samples.length < 32) return { status: "insufficient_colour_samples", sample: samples.length, colours: [] };
  const palette = quantize(samples, 5)?.palette() || [];
  return { status: palette.length ? "observed" : "unavailable", sample: samples.length,
    colours: palette.slice(0, 5).map(rgb => "#" + rgb.map(n => Math.round(n).toString(16).padStart(2, "0")).join("")) };
}

function paletteDistance(current, reference) {
  const asRgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const from = current.colours.map(asRgb);
  const to = reference.colours.map(asRgb);
  if (!from.length || !to.length) return null;
  return round(from.reduce((sum, a) => sum + Math.min(...to.map(b => Math.hypot(...a.map((channel, i) => channel - b[i])))), 0) / from.length);
}

export function normaliseBaseline(manifest, capturedAt) {
  const output = new Map();
  if (manifest?.schemaVersion !== "content-render-baselines/v1" || !Array.isArray(manifest.records) ||
      !manifest.records.length || manifest.records.length > 6) return output;
  const clock = Date.parse(capturedAt);
  if (!Number.isFinite(clock)) return output;
  for (const row of manifest.records) {
    const approvedAt = typeof row?.approvedAt === "string" && /^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(row.approvedAt)
      ? Date.parse(row.approvedAt) : NaN;
    const viewport = Object.hasOwn(VIEWPORTS, row?.viewport) ? VIEWPORTS[row.viewport] : null;
    if (!SURFACES.includes(row?.surface) || !viewport || row.revision !== REVISION ||
      typeof row.browser !== "string" || !/^\d+(\.\d+){2,3}$/u.test(row.browser) ||
      typeof row.pngSha256 !== "string" || !HASH.test(row.pngSha256) || typeof row.inputSha256 !== "string" || !HASH.test(row.inputSha256) ||
      !Number.isFinite(approvedAt) || new Date(approvedAt).toISOString() !== row.approvedAt || approvedAt > clock ||
      clock - approvedAt > 100 * 86400000) continue;
    const id = row.surface + ":" + row.viewport;
    if (output.has(id)) return new Map();
    output.set(id, { revision: REVISION, browser: row.browser, pngSha256: row.pngSha256, inputSha256: row.inputSha256, approvedAt: row.approvedAt });
  }
  return output;
}

export function visualMetrics({ screenshot, viewportName, browser, inputSha256, baseline, reference }) {
  const viewport = VIEWPORTS[viewportName];
  const actual = decodeCapture(screenshot, viewport);
  const palette = dominantPalette(actual);
  const base = { palette, screenshotSha256: pngHash(screenshot), regression: { status: "baseline_unavailable" } };
  if (!baseline) return base;
  if (baseline.revision !== REVISION || baseline.browser !== browser) return { ...base, regression: { status: "baseline_incompatible" } };
  if (!Buffer.isBuffer(reference) || pngHash(reference) !== baseline.pngSha256) return { ...base, regression: { status: "baseline_unverified" } };
  try {
    const expected = decodeCapture(reference, viewport);
    const different = pixelmatch(actual.data, expected.data, undefined, actual.width, actual.height, { threshold: 0.12, includeAA: false });
    const percent = round(different / (actual.width * actual.height) * 100);
    const sameInput = baseline.inputSha256 === inputSha256;
    return { ...base, regression: { status: sameInput ? (percent >= 1 ? "review_difference" : "within_tolerance") : "different_content_sample",
      testedPixels: actual.width * actual.height, changedPixels: different, differencePercent: percent, advisoryThresholdPercent: 1,
      paletteDistanceRgb: paletteDistance(palette, dominantPalette(expected)), approvedAt: baseline.approvedAt, referenceSha256: baseline.pngSha256 } };
  } catch {
    return { ...base, regression: { status: "baseline_unverified" } };
  }
}

const IMPACT = new Set(["minor", "moderate", "serious", "critical"]);
const RULE = /^[a-z0-9-]{1,70}$/u;
export function accessibilityMetrics(result) {
  if (!result || !["violations", "incomplete", "passes", "inapplicable"].every(name => Array.isArray(result[name]))) {
    return { status: "unavailable", violations: null, incomplete: null, passes: null, findings: [] };
  }
  const findings = result.violations.filter(row => RULE.test(row?.id || "") && Array.isArray(row.nodes)).slice(0, 20).map(row =>
    ({ rule: row.id, impact: IMPACT.has(row.impact) ? row.impact : "unclassified", affectedNodes: row.nodes.length }));
  return { status: "automated_sample", violations: result.violations.length, incomplete: result.incomplete.length,
    passes: result.passes.length, notApplicable: result.inapplicable.length, findings };
}
