import { test } from "node:test";
import assert from "node:assert/strict";
import { blogEditorialBody, compareEditorialMonths, editorialQuality, plainEditorialText, renderEditorialQuality } from "../audits/utils/editorialQuality.js";
import { socialEditorialDocuments } from "../audits/utils/zernioSocialPerformance.js";
import { collectMonthlyPublishedContent } from "../audits/utils/monthlyPublishedContent.js";

const simple = "The cat sat on a mat. The dog ran to a gate. We all went to the park. It was a fine day then. ".repeat(5);
const fake = [() => 1, () => true];

test("long-form Textstat-style Flesch and metrics use the complete eligible prose", async () => {
  const report = await editorialQuality([{ text: simple }], "podcast", { engines: fake });
  assert.equal(report.status, "measured");
  assert.equal(report.overall.readingEaseMean, 116.1);
  assert.equal(report.overall.meanSentenceWords, 6);
  assert.equal(report.overall.complexWordsPer1000, 0);
  assert.equal(report.overall.readabilityDocs, 1);
});

test("actual CSpell dictionary distinguishes UK style and suspected spelling; does not expose tokens", async () => {
  const report = await editorialQuality([{ text: "The colour of the Blotato sign is blue. The color does not accomodate ChatGPT." }], "social");
  assert.equal(report.status, "measured");
  assert.equal(report.overall.readingEaseMean, null);
  assert.ok(report.overall.britishVariantsPer1000 > 0);
  assert.ok(report.overall.suspectedSpellingPer1000 > 0);
  assert.equal(report.overall.dictionaryDocs, 1);
  for (const raw of ["accomodate", "ChatGPT", "Blotato"]) assert.equal(JSON.stringify(report).includes(raw), false);
});

test("known style matches are advisory and quoted wording, links, handles and code are not scored as style", async () => {
  const text = 'A game changer. “Game changer.” Try the paradigm shift. https://example.com/game-changer #gamechanger @publisher.';
  const report = await editorialQuality([{ text }], "social", { engines: fake });
  assert.equal(report.overall.styleRules.find(rule => rule.id === "inflated-claim").hits, 2);
  assert.equal(report.overall.readabilityDocs, 0);
  assert.doesNotMatch(plainEditorialText(text), /example\.com|gamechanger|@publisher/);
  assert.equal(renderEditorialQuality("<img src=x>", report).includes("<img"), false);
});

test("missing, too short, capped and failed engine evidence is not fabricated", async () => {
  const unavailable = await editorialQuality([], "blog");
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.overall.readingEaseMean, null);
  const partial = await editorialQuality([{ text: simple }, { text: null }, { text: simple.repeat(550) }], "newsletter", { engines: [null, null] });
  assert.equal(partial.status, "partial");
  assert.equal(partial.overall.eligible, 3);
  assert.equal(partial.overall.analysed, 1);
  assert.equal(partial.overall.readingEaseMean, null);
  assert.equal(partial.overall.suspectedSpellingPer1000, null);
  assert.equal(partial.overall.stylePer1000, 0);
});

test("social scorer uses full text, filters to dated platform publications and deduplicates", async () => {
  const row = { platform: "youtube", status: "published", mediaType: "video", platformPostId: "y1", observedPublishedAt: "2026-12-07T11:00:00Z",
    content: "The cat sat. ".repeat(20) + "This is a game changer.", contentLane: "blotato_news_insight",
    sourcePipeline: "blotato_short_video", engagementCounters: ["likes"], metrics: { likes: 8, views: 40 } };
  const docs = socialEditorialDocuments([row, row, { ...row, platformPostId: "y2", status: "scheduled" },
    { ...row, platformPostId: "y3", observedPublishedAt: "2026-11-30T22:00:00Z" }],
  { fromDate: "2026-12-01", toDate: "2026-12-31" });
  const report = await editorialQuality(docs, "social", { engines: fake });
  assert.equal(report.overall.eligible, 1);
  assert.equal(report.overall.styleRules[0].hits, 1);
  assert.equal(report.groups.platform[0].key, "youtube");
  assert.equal(report.groups.slot, undefined);
  assert.equal(docs[0].comparison.rate, 0.2);
});

test("engagement comparisons need measured comparable cohorts and separate counter definitions", async () => {
  const docs = Array.from({ length: 12 }, (_, i) => ({ text: simple, groups: { platform: "instagram", format: "video" },
    comparison: { basis: "likes / reach", rate: i } }));
  const report = await editorialQuality(docs.concat([{ ...docs[0], comparison: { basis: "likes / views", rate: 100 } }]), "social", { engines: fake });
  assert.equal(report.socialAssociations.length, 1);
  assert.equal(report.socialAssociations[0].perCohort, 4);
  assert.equal((await editorialQuality(docs.map(row => ({ ...row, comparison: { basis: "likes / reach", rate: 1 } })), "social",
    { engines: fake })).socialAssociations.length, 0);
});

test("month comparisons need matching policies and consecutive complete calendar months", async () => {
  const measure = await editorialQuality([{ text: simple }], "social", { engines: fake });
  const previous = { ...measure, comparisonScope: "scope", period: { fromDate: "2026-11-01", toDate: "2026-11-30" } };
  const current = { ...measure, comparisonScope: "scope", period: { fromDate: "2026-12-01", toDate: "2026-12-31" } };
  assert.equal(compareEditorialMonths(current, previous).deltas.stylePer1000, 0);
  for (const changed of [{ ...previous, status: "partial" }, { ...previous, dictionary: "other" },
    { ...previous, period: current.period }, { ...previous, comparisonScope: "different" },
    { ...previous, period: { ...previous.period, toDate: "2026-11-29" } }]) {
    assert.equal(compareEditorialMonths(current, changed).status, "unavailable");
  }
});

test("blog collector scores article prose only and does not alter original audit excerpts or gates", async () => {
  const html = "<nav>Game changer.</nav><article><p>" + simple + "</p><aside>Game changer.</aside></article><footer>Game changer.</footer>";
  assert.doesNotMatch(blogEditorialBody(html), /changer/);
  assert.equal(blogEditorialBody("<main>unverified template</main>"), null);
  const report = await collectMonthlyPublishedContent({ now: new Date("2026-12-20T11:00:00Z"), storage: {
    listObjects: async () => [{ key: "test/index.html", lastModified: "2026-12-19T10:00:00Z" }],
    getObjectAsText: async () => html,
  } });
  assert.equal(report.status, "complete");
  assert.equal(report.editorialQuality.overall.stylePer1000, 0);
  assert.match(report.items[0].content, /Game changer/);
});

test("a long retained transcript is scored before excerpting, without unbounding short forms", async () => {
  const text = simple.repeat(96) + "This changes everything.";
  assert.ok(text.length > 40_000 && text.length < 128_000);
  const podcast = await editorialQuality([{ text }], "podcast", { engines: fake });
  assert.equal(podcast.status, "measured");
  assert.equal(podcast.overall.styleRules.find(rule => rule.id === "inflated-claim").hits, 1);
  assert.equal((await editorialQuality([{ text }], "social", { engines: fake })).overall.analysed, 0);
});

test("advisory evidence never creates additional model review chunks or changes prior source material", async () => {
  const { editorialModelSourceReport } = await import("../audits/utils/contentMasterCouncil.js");
  const { evidenceChunks } = await import("../audits/utils/stagedAuditReview.js");
  const original = { coverage: { complete: true }, profiles: [{ profileId: "ai-edge", editorialReviews: ["existing review"] }] };
  const advisory = { status: "measured", data: "bounded advisory information".repeat(2_000) };
  const detailed = { ...original, editorialQuality: advisory, profiles: [{ ...original.profiles[0], editorialQuality: advisory }] };
  assert.deepEqual(evidenceChunks({ source: editorialModelSourceReport(detailed) }), evidenceChunks({ source: original }));
  assert.deepEqual(detailed.profiles[0].editorialQuality, advisory);
});
