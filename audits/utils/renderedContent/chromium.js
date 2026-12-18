import { accessSync, constants } from "node:fs";
import { chromium } from "playwright-core";
import axe from "axe-core";
import { VIEWPORTS, accessibilityMetrics } from "./metrics.js";

const CONTENT_URL = "https://content-qa.invalid/";
const OFFLINE_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; " +
  "frame-src 'none'; frame-ancestors 'none'; worker-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'";

export function contentChromium() {
  const candidates = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, process.env.CHROMIUM_PATH, "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const path of candidates.filter(Boolean)) {
    try { accessSync(path, constants.X_OK); return path; } catch { /* absent executable */ }
  }
  return null;
}

function withLimit(promise, ms) {
  let id;
  const timer = new Promise((_, reject) => { id = setTimeout(() => reject(new Error("Content QA deadline")), ms); id.unref?.(); });
  return Promise.race([promise, timer]).finally(() => clearTimeout(id));
}

export async function openContentBrowser({ executablePath = contentChromium(), launch = chromium.launch.bind(chromium) } = {}) {
  if (!executablePath) throw new Error("Content browser unavailable");
  // Externally fetched or account-authenticated pages are never loaded by this runner.
  const browser = await launch({ executablePath, headless: true, chromiumSandbox: true, timeout: 6500, args: ["--disable-dev-shm-usage"] });
  const version = browser.version();
  return {
    version,
    async capture(rawHtml, viewportName) {
      const viewport = VIEWPORTS[viewportName];
      if (!viewport || typeof rawHtml !== "string" || rawHtml.length > 1500000 || !rawHtml.trim()) throw new Error("Invalid content fixture");
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, isMobile: viewport.isMobile,
        deviceScaleFactor: 1, offline: true, serviceWorkers: "block", locale: "en-GB",
        reducedMotion: "reduce", timezoneId: "UTC", colorScheme: "light", acceptDownloads: false });
      try {
        return await withLimit((async () => {
          let served = false;
          await context.route("**/*", route => {
            const request = route.request();
            if (served || request.url() !== CONTENT_URL || request.resourceType() !== "document") return route.abort();
            served = true;
            return route.fulfill({ status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": OFFLINE_CSP,
              "X-Content-Type-Options": "nosniff" }, body: rawHtml });
          });
          const page = await context.newPage();
          page.setDefaultTimeout(2800);
          await page.goto(CONTENT_URL, { waitUntil: "load", timeout: 3000 });
          if (!served || page.url() !== CONTENT_URL) throw new Error("Unexpected content navigation");
          const coverage = await page.evaluate(() => {
            const images = [...document.images];
            const sheets = [...document.querySelectorAll('link[rel~="stylesheet"][href]')].filter(node => /^https?:/iu.test(node.href));
            return { imageElements: images.length, loadedImages: images.filter(image => image.complete && image.naturalWidth > 0).length,
              externalStylesheets: sheets.length, loadedStylesheets: 0 };
          });
          const screenshot = await page.screenshot({ animations: "disabled", caret: "hide", fullPage: false, timeout: 3200,
            mask: [page.locator("time[datetime], [data-content-qa-volatile]")], maskColor: "#808080", type: "png" });
          let accessibility = accessibilityMetrics(null);
          try {
            // The CSP delivered by the isolated runner blocks author scripts. DevTools evaluates only pinned axe.
            await withLimit(page.evaluate(axe.source), 3500);
            const result = await withLimit(page.evaluate(async () => {
              if (typeof window.axe?.run !== "function") return null;
              return window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
                resultTypes: ["violations", "incomplete", "passes", "inapplicable"] });
            }), 3500);
            accessibility = accessibilityMetrics(result);
          } catch { /* screenshot evidence is still usable when a11y is not */ }
          return { screenshot, accessibility, coverage };
        })(), 11500);
      } finally {
        await withLimit(context.close(), 2400).catch(() => {});
      }
    },
    close: () => withLimit(browser.close(), 2800).catch(() => {}),
  };
}
