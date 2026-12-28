import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadWeeklyBookMiniSeriesEvidence } from "../services/zernio/utils/weeklyBookMiniSeries.js";

const week = "2026-12-28";
const book = { ebookId: 1, title: "Practical automation", author: "Jonathan Harris",
  asin: "B012345678", bookUrl: "https://jonathan-harris.online/ebooks/practical-automation/",
  publicationDate: "2026-01-01" };
const selection = { iso_week: 53, year: 2026 };
const pages = Array.from({ length: 20 }, (_, i) => ({
  pdfPage: i + 1, text: `Page ${i + 1} distinct topic ${i + 1}. `.repeat(100),
}));
const analysis = { sha256: "a".repeat(64), totalPages: 20, sourcePages: pages };
const deps = { resolve: async () => ({ book, selection }), analyse: async () => analysis };

test("fallback uses bounded distinct passages and only the canonical public book link", async () => {
  const result = await loadWeeklyBookMiniSeriesEvidence(week,{ ...deps, resolve: async (id) => {
    assert.equal(id, "2026-W53"); return { book, selection };
  } });
  assert.equal(result.status, "owned-manuscript");
  assert.equal(result.sourceItems.length, 1);
  assert.equal(result.sourceItems[0].link, book.bookUrl);
  assert.equal(result.evidence.pages.length, 6);
  assert.ok(result.sourceItems[0].summary.length < 5600);
  assert.ok(result.evidence.pages.every(p => p > 2 && p < 20));
});
test("fallback denies stale identity, nonowned book, invalid URL, insufficient evidence", async () => {
  for (const [badBook, badSelection] of [
    [book, { ...selection, iso_week: 52 }],
    [{ ...book, author: "Other Author" }, selection],
    [{ ...book, asin: "" }, selection],
    [{ ...book, bookUrl: "https://untrusted.example/book" }, selection],
  ]) {
    await assert.rejects(loadWeeklyBookMiniSeriesEvidence(week,{
      resolve: async () => ({ book: badBook, selection: badSelection }),
      analyse: async () => { throw new Error("Must never read manuscript"); },
    }), /identity is not verified|URL is not verified/);
  }
  await assert.rejects(loadWeeklyBookMiniSeriesEvidence(week,{
    ...deps, analyse: async () => ({ ...analysis, sourcePages: pages.slice(0,4) })
  }), /Insufficient distinct/);
  await assert.rejects(loadWeeklyBookMiniSeriesEvidence("2026-12-29", deps), /Invalid mini-series week/);
});
test("book candidate follows primary research; existing schedule gate and news corroboration remain", () => {
  const source = readFileSync(new URL("../services/zernio/utils/socialScheduler.js", import.meta.url),"utf8");
  assert.match(source, /!topicRequired && !effectiveTopicSeed && !suppliedSources/);
  assert.match(source, /candidates = \[\.\.\.candidates, \{ kind: "weekly-book" \}\]/);
  assert.match(source, /research\.sourceUrls\.length >= \(bookFallback \? 1 : 2\)/);
  assert.match(source, /independentMiniSeriesPublishers\(researchSources\) >= 2/);
  assert.match(source, /research\.suitabilityScore >= minimumScore && research\.authorityScore >= 70/);
  assert.ok(source.indexOf("if (seriesClaim.duplicatePrevented)") < source.indexOf("await loadWeeklyBookMiniSeriesEvidence"));
});
