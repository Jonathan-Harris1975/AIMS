import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadWeeklyBookMiniSeriesEvidence, canUseWeeklyBookFallback, miniSeriesEvidenceCandidates } from "../services/zernio/utils/weeklyBookMiniSeries.js";

import { buildMiniSeriesResearchPrompt, buildMiniSeriesThemePrompt, buildMiniSeriesPostPrompt } from "../services/zernio/utils/prompts.js";
import { analyseTopicFidelity, selectSourcesByUrls } from "../services/content-quality/topicFidelity.js";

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
  assert.match(source, /for await .*miniSeriesEvidenceCandidates/);
  assert.match(source, /"mini-series-no-suitable-topic"/);
  assert.match(source, /research\.sourceUrls\.length >= \(bookFallback \? 1 : 2\)/);
  assert.match(source, /independentMiniSeriesPublishers\(researchSources\) >= 2/);
  assert.match(source, /research\.suitabilityScore >= minimumScore && research\.authorityScore >= 70/);
  assert.ok(source.indexOf("if (seriesClaim.duplicatePrevented)") < source.indexOf("for await (const { candidate, evidence, bookFallback, unavailable }"));
});

test("ordinary success never reads the manuscript; failed web search skips extra queries and uses one book", async () => {
  const calls = [];
  const args = {
    candidates: [{ kind: "topical" }, { kind: "evergreen" }],
    useWebSearch: true, rssItems: [], weekStartDate: week, allowBookFallback: true,
    loadWebEvidence: async (candidate) => { calls.push(candidate.kind); return { status: "available", sourceItems: [] }; },
    loadBookEvidence: async (day) => { calls.push("book"); return loadWeeklyBookMiniSeriesEvidence(day, deps); },
  };
  for await (const item of miniSeriesEvidenceCandidates(args)) {
    assert.equal(item.bookFallback, false);
    break;
  }
  assert.deepEqual(calls, ["topical"]);
  calls.length = 0;
  const seen = [];
  for await (const item of miniSeriesEvidenceCandidates({
    ...args, loadWebEvidence: async (candidate) => { calls.push(candidate.kind); return { status: "failed", sourceItems: [] }; },
  })) seen.push(item);
  assert.deepEqual(calls, ["topical", "book"]);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].evidence.sourceItems.length, 1);
  assert.ok(seen[1].evidence.sourceItems[0].summary.length < 5600);
  assert.equal(seen[1].evidence.sourceItems[0].link, book.bookUrl);
});
test("explicit topic or supplied evidence or disabled option prevents fallback; missing book produces safe unavailable result", async () => {
  for (const params of [{ topicRequired: true }, { effectiveTopicSeed: "topic" }, { suppliedSources: true }, { enabled: false }]) {
    assert.equal(canUseWeeklyBookFallback(params), false);
  }
  assert.equal(canUseWeeklyBookFallback({}), true);
  const seen = [];
  for await (const item of miniSeriesEvidenceCandidates({
    candidates: [{ kind: "topical" }], useWebSearch: true, rssItems: [], weekStartDate: week, allowBookFallback: true,
    loadWebEvidence: async () => ({ status: "available", sourceItems: [] }),
    loadBookEvidence: async () => { throw Error("Private path not for logs"); },
  })) seen.push(item);
  assert.deepEqual(seen.at(-1), { candidate: { kind: "weekly-book" }, bookFallback: true, unavailable: true });
});

test("book evidence flows through normal research, theme and post prompts with one canonical link", async () => {
  const { sourceItems, topic } = await loadWeeklyBookMiniSeriesEvidence(week, deps);
  const research = { topic, rationale: "Practical automation distinct topic", suggestedPostCount: 3, sourceUrls: [book.bookUrl] };
  const postPlan = { title: "Practical automation", angle: "distinct topic", brief: "Page 3 topic", sourceUrls: [book.bookUrl] };
  const selected = selectSourcesByUrls(research.sourceUrls, sourceItems);
  assert.equal(selected.length, 1);
  for (const prompt of [
    buildMiniSeriesResearchPrompt({ weekStartDate: week, sourceItems, topicSeed: topic, ownedBookFallback: true }),
    buildMiniSeriesThemePrompt({ weekStartDate: week, sourceItems: selected, research }),
    buildMiniSeriesPostPrompt({ weekStartDate: week, series: { seriesTitle: topic }, sourceItems: selected, postPlan, total: 3 }),
  ]) {
    assert.ok(prompt.user.includes(book.bookUrl));
    assert.match(prompt.system, /book/i);
    assert.ok(prompt.user.length < 8000);
    assert.ok(!prompt.user.includes(pages[2].text));
  }
  assert.ok(analyseTopicFidelity({ generated: "Practical automation distinct topic page", sources: selected,
    requiredTopic: topic, minScore: 64 }).ok);
  assert.equal(selectSourcesByUrls(["https://untrusted.example/other"], sourceItems).length, 0);
});
