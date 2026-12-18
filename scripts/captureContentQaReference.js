import { readFile, stat, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { openContentBrowser } from "../audits/utils/renderedContent/chromium.js";
import { REVISION, SURFACES, VIEWPORTS, pngHash } from "../audits/utils/renderedContent/metrics.js";

const [surface, viewport, input, output] = process.argv.slice(2);
if (!SURFACES.includes(surface) || !Object.hasOwn(VIEWPORTS, viewport) || !input || !output || !output.endsWith(".png")) {
  console.error("Usage: node scripts/captureContentQaReference.js <blog|newsletter|transcript> <mobile|desktop> <saved.html> <new.png>");
  process.exit(2);
}
const source = await stat(input);
if (!source.isFile() || source.size < 1 || source.size > 350000) throw new Error("Expected a bounded, saved content HTML file");
const html = await readFile(input, "utf8");
const browser = await openContentBrowser();
try {
  const capture = await browser.capture(html, viewport);
  await writeFile(output, capture.screenshot, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ status: "requires_owner_review", surface, viewport, revision: REVISION, browser: browser.version,
    inputSha256: pngHash(Buffer.from(html)), pngSha256: pngHash(capture.screenshot), screenshot: basename(output) }, null, 2));
} finally {
  await browser.close();
}
