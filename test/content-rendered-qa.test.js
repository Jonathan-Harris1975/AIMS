import assert from "node:assert/strict";
import test from "node:test";
import { PNG } from "pngjs";
import { normaliseBaseline, pngHash, REVISION, VIEWPORTS, visualMetrics, accessibilityMetrics } from "../audits/utils/renderedContent/metrics.js";
import { openContentBrowser } from "../audits/utils/renderedContent/chromium.js";
import { BASELINE_BUCKET, BASELINE_KEY, collectRenderedContentQa, renderRenderedContentQa, selectContentCandidate } from "../audits/utils/renderedContent/index.js";
import { editorialModelSourceReport } from "../audits/utils/contentMasterCouncil.js";

const at = "2027-01-16T10:00:00.000Z";
const browserVersion = "158.0.8127.0";
const renderPng = (name, red, green, blue) => {
  const { width, height } = VIEWPORTS[name];
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = red;
    png.data[i + 1] = green;
    png.data[i + 2] = blue;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
};
const first = renderPng("mobile", 210, 70, 120);
const second = renderPng("mobile", 20, 100, 200);
const source = Buffer.from("<html lang='en'><head><title>Fixture</title></head><body><main>Owned content</main></body></html>");
const digest = pngHash(source);
const baseline = { surface: "blog", viewport: "mobile", browser: browserVersion, revision: REVISION,
  pngSha256: pngHash(first), inputSha256: digest, approvedAt: "2027-01-15T06:00:00.000Z" };
const manifest = records => ({ schemaVersion: "content-render-baselines/v1", records });
const decodedBaseline = normaliseBaseline(manifest([baseline]), at).get("blog:mobile");

test("Color Thief quantisation and Pixelmatch report comparable and changed-content image evidence separately", () => {
  const args = { viewportName: "mobile", browser: browserVersion, inputSha256: digest, baseline: decodedBaseline, reference: first };
  const equal = visualMetrics({ ...args, screenshot: first });
  assert.equal(equal.regression.status, "within_tolerance");
  assert.equal(equal.regression.changedPixels, 0);
  assert.match(equal.palette.colours[0], /^#[0-9a-f]{6}$/u);
  const changed = visualMetrics({ ...args, screenshot: second });
  assert.equal(changed.regression.status, "review_difference");
  assert.equal(changed.regression.differencePercent, 100);
  assert.ok(changed.regression.paletteDistanceRgb > 0);
  assert.equal(visualMetrics({ ...args, screenshot: second, inputSha256: pngHash(second) }).regression.status, "different_content_sample");
  assert.equal(visualMetrics({ ...args, screenshot: first, browser: "1.2.3" }).regression.status, "baseline_incompatible");
  assert.equal(visualMetrics({ ...args, screenshot: first, reference: second }).regression.status, "baseline_unverified");
  assert.throws(() => visualMetrics({ ...args, screenshot: first, viewportName: "desktop" }), /capture/);
});

test("approval manifest rejects stale, future, repeated or malformed references", () => {
  for (const patch of [{ approvedAt: "2026-01-01T00:00:00.000Z" }, { approvedAt: "2027-01-17T00:00:00.000Z" },
    { revision: "unrecognised" }, { pngSha256: "../unapproved" }, { viewport: "arbitrary" }]) {
    assert.equal(normaliseBaseline(manifest([{ ...baseline, ...patch }]), at).size, 0);
  }
  assert.equal(normaliseBaseline(manifest([baseline, baseline]), at).size, 0);
});

test("axe projects rule IDs, impacts and counts without serialising DOM or identifiers", () => {
  const a = accessibilityMetrics({ violations: [{ id: "button-name", impact: "critical", nodes: [{ html: "private-content", target: ["private-selector"] }] }],
    incomplete: [{ id: "contrast" }], passes: [{ id: "lang" }], inapplicable: [] });
  assert.deepEqual(a.findings, [{ rule: "button-name", impact: "critical", affectedNodes: 1 }]);
  assert.equal(a.incomplete, 1);
  assert.equal(JSON.stringify(a).includes("private"), false);
  assert.equal(accessibilityMetrics(null).violations, null);
});

test("collector checks exact source digest, allows one owned article and emits no claims for missing baseline", async () => {
  const exact = selectContentCandidate("blog", [{ key: "posts/ai-brief/index.html", sha256: digest, observedAt: at }]);
  const sources = { publishedContent: { report: { renderedQaCandidate: exact } },
    podcastTranscript: { report: { renderedQaCandidate: { surface: "transcript", key: "series/item.html", sha256: pngHash(Buffer.from("other")), observedAt: at } } } };
  const calls = [];
  const opened = async () => ({ version: browserVersion, close: async () => {},
    capture: async (_html, pos) => ({ screenshot: pos === "mobile" ? first : renderPng(pos, 120, 50, 25),
      accessibility: accessibilityMetrics({ violations: [], incomplete: [], passes: [{}], inapplicable: [] }),
      coverage: { loadedImages: 0, imageElements: 0, loadedStylesheets: 0, externalStylesheets: 0 } }),
  });
  const report = await collectRenderedContentQa({ sources, capturedAt: at, open: opened, read: async (bucket, key) => {
    calls.push([bucket, key]);
    return bucket === BASELINE_BUCKET ? Buffer.from(JSON.stringify(manifest([baseline]))) : source;
  } });
  const blog = report.rows.find(entry => entry.surface === "blog");
  assert.equal(blog.status, "observed");
  assert.equal(blog.viewports[0].regression.status, "baseline_unverified");
  assert.equal(blog.viewports[1].regression.status, "baseline_unavailable");
  assert.equal(report.rows.find(r => r.surface === "transcript").status, "source_changed_or_invalid");
  assert.ok(calls.some(([bucket, key]) => bucket === BASELINE_BUCKET && key === BASELINE_KEY));
  assert.match(renderRenderedContentQa(report), /Rendered content QA/);
  assert.doesNotMatch(JSON.stringify(report), /Owned content|"screenshot":/u);
  assert.deepEqual(editorialModelSourceReport({ renderedQaCandidate: exact, profiles: [{ profileId: "ai-edge", renderedQaCandidate: exact }] }),
    { profiles: [{ profileId: "ai-edge" }] });
});

test("failures and out-of-scope inputs remain unavailable without loading a browser or reading arbitrary keys", async () => {
  const candidate = { surface: "blog", key: "newsletter/ai-edge/archive/index.html", sha256: digest, observedAt: at };
  const source = await collectRenderedContentQa({ sources: { publishedContent: { report: { renderedQaCandidate: candidate } } }, capturedAt: at,
    open: async () => { assert.fail("browser should not start"); } });
  assert.equal(source.reason, "no_exact_owned_artifacts");
  assert.equal(source.rows[0].viewports.length, 0);
});

test("real offline Chromium runs axe and blocks author script/images", { skip: !process.env.TEST_CONTENT_QA_CHROMIUM }, async () => {
  const browser = await openContentBrowser({ executablePath: process.env.TEST_CONTENT_QA_CHROMIUM });
  try {
    const fixture = `<!doctype html><html lang="en"><head><title>Captured fixture</title></head><body><main><h1>Fixture</h1>
      <button id="action"></button><img alt="Example" src="https://example.invalid/remote.png">
      <script>document.getElementById("action").textContent = "Author script changed DOM";</script></main></body></html>`;
    const a = await browser.capture(fixture, "mobile");
    const b = await browser.capture(fixture, "mobile");
    assert.ok(a.accessibility.findings.some(finding => finding.rule === "button-name"));
    assert.deepEqual(a.coverage, { imageElements: 1, loadedImages: 0, externalStylesheets: 0, loadedStylesheets: 0 });
    assert.equal(pngHash(a.screenshot), pngHash(b.screenshot));
  } finally { await browser.close(); }
});
