import test from "node:test";
import assert from "node:assert/strict";
import { collectNewsletterWebFallback, selectNewsletterStories, verifyNewsletterWebArticle } from "../services/newsletter/engine/webFallback.js";

const now = new Date("2026-12-28T05:00:00Z");
const published = "2026-12-27T15:00:00Z";
const para = "A primary source article explains how artificial intelligence systems can be evaluated for accuracy and safety with documented limits. ".repeat(4);
const html = (date = published, link = "https://openai.com/index/article") => '<html><head><meta property="og:title" content="New AI evaluation research">' +
  '<meta property="article:published_time" content="' + date + '">' +
  '<link rel="canonical" href="' + link + '"></head><body><p>' + para + '</p></body></html>';
const row = { title: "Unverified search headline", url: "https://openai.com/index/article", snippet: "This is not publisher evidence" };
const env = { TAVILY_SEARCH_API: "fixture", R2_ENDPOINT: "fixture", R2_ACCESS_KEY_ID: "fixture", R2_SECRET_ACCESS_KEY: "fixture", R2_BUCKET_META_SYSTEM: "fixture" };
const verified = () => verifyNewsletterWebArticle(row, html(), now);
function rss(title, domain, date = published) { return { title, link: "https://" + domain + "/article", sourceFeed: domain, publishedAt: date, summary: "AI model research and practical impact" }; }
function feed(items) { return items.map(item => ({ ok: true, feedUrl: item.sourceFeed, items: [{ title: item.title, link: item.link, isoDate: item.publishedAt, contentSnippet: item.summary }] })); }
const base = { edition: "daily", profileId: "ai-edge", now, rankingOptions: { storyCount: 8, now } };

test("publisher article provides exact date and original prose, not search snippet", () => {
  const v = verified();
  assert.ok(v?.evidenceVerified);
  assert.equal(v.publishedAt, "2026-12-27T15:00:00.000Z");
  assert.equal(v.title, "New AI evaluation research");
  assert.ok(!v.summary.includes(row.snippet));
  for (const date of ["2026-12-24T15:00:00Z", "2026-12-29T05:00:00Z", "2026-12-27", "unknown"]) assert.equal(verifyNewsletterWebArticle(row, html(date), now), null);
  assert.equal(verifyNewsletterWebArticle({ ...row, url: "https://openai.com.evil.test/index/article" }, html(), now), null);
  assert.equal(verifyNewsletterWebArticle(row, html(published, "https://openai.com/index/other"), now), null);
  assert.equal(verifyNewsletterWebArticle(row, html().replace("article:published_time", "article:modified_time"), now), null);
});
test("RSS and 72-hour expansion sufficient: no Tavily calls", async () => {
  const items = [rss("AI model A", "deepmind.google"), rss("AI model B", "anthropic.com"), rss("AI model C", "aihub.org"), rss("AI model D", "oreilly.com")];
  const noSearch = async () => { assert.fail("unexpected paid or free search"); };
  let out = await selectNewsletterStories({ ...base, items, feedResults: feed(items), webFallback: noSearch });
  assert.equal(out.selection.stories.length, 3);
  out = await selectNewsletterStories({ ...base, items: items.slice(0, 1), feedResults: feed(items), webFallback: noSearch });
  assert.equal(out.selection.stories.length, 3);
  out = await selectNewsletterStories({ ...base, edition: "saturday", items: [], feedResults: [], webFallback: noSearch });
  assert.equal(out.selection.lead, null);
});
test("three RSS candidates require one verified fourth source for Worth Using", async () => {
  const items = [rss("AI model A", "deepmind.google"), rss("AI model B", "anthropic.com"), rss("AI model C", "aihub.org")];
  const out = await selectNewsletterStories({ ...base, items, feedResults: feed(items),
    webFallback: async () => ({ status: "verified", sourceItems: [verified()] }) });
  assert.equal(out.selection.stories.length, 3);
  assert.ok([out.selection.lead, ...out.selection.stories].some(s => s.provenance === "tavily-publisher-verified"));
  const rejected = await selectNewsletterStories({ ...base, items, feedResults: feed(items),
    webFallback: async () => ({ status: "insufficient", sourceItems: [{ ...verified(), evidenceVerified: false }, { ...verified(), publishedAt: "2026-12-24T00:00:00Z" }] }) });
  assert.equal(rejected.selection.stories.length, 2);
});
test("one durable reservation controls search, retains receipt, and denies repeat provider calls", async () => {
  let calls = 0, saved, claimCount = 0;
  const deps = { now, env, claim: async () => ++claimCount === 1 ? { claimed: true, lease: { backend: "r2" } }
    : { claimed: false, backend: "r2", state: "completed", existing: { result: saved } },
    complete: async (_lease, result) => { saved = result; return { updated: true }; },
    search: async () => { calls++; return [row, { ...row, url: "https://openai.com/index/article#duplicate" }, { ...row, url: "http://127.0.0.1/" }]; },
    fetchText: async (url, options) => {
      assert.equal(url, row.url);
      assert.equal(options.redirect, "error");
      return { response: { ok: true, headers: new Headers({ "content-type": "text/html" }) }, text: html() };
    } };
  const first = await collectNewsletterWebFallback(deps);
  const retry = await collectNewsletterWebFallback(deps);
  assert.equal(calls, 1);
  assert.equal(first.sourceItems.length, 1);
  assert.equal(retry.sourceItems.length, 1);
  assert.equal(retry.status, "cached-or-reserved");
});
test("missing credentials, quota allocation, local lease and provider failure fail closed", async () => {
  const never = async () => assert.fail("search must not occur");
  assert.equal((await collectNewsletterWebFallback({ now, env: {}, search: never })).status, "not-admitted");
  assert.equal((await collectNewsletterWebFallback({ now, env: { ...env, KDP_RESEARCH_MONTHLY_SEARCH_LIMIT: "1000" }, search: never })).status, "not-admitted");
  assert.equal((await collectNewsletterWebFallback({ now, env, claim: async () => ({ claimed: true, lease: {backend: "local"} }), search: never })).status, "not-admitted");
  const failed = await collectNewsletterWebFallback({ now, env, claim: async () => ({ claimed: true, lease: {backend: "r2"} }),
    complete: async () => ({updated: true}), search: async () => { throw new Error("429"); } });
  assert.deepEqual(failed, { status: "search-unavailable", sourceItems: [] });
});

test("explicit linked Article JSON-LD and publication time are accepted; conflicting dates fail closed", () => {
  const noMeta = html().replace(/<meta property="article:published_time"[^>]*>/, "");
  const ld = value => '<script type="application/ld+json">' + JSON.stringify(value) + '</script>';
  const article = { "@type": "NewsArticle", url: row.url, headline: "New AI evaluation research", datePublished: published };
  assert.ok(verifyNewsletterWebArticle(row, noMeta.replace("</head>", ld(article) + "</head>"), now));
  assert.ok(verifyNewsletterWebArticle(row, noMeta.replace("</body>", '<time itemprop="datePublished" datetime="' + published + '">published</time></body>'), now));
  assert.equal(verifyNewsletterWebArticle(row, noMeta.replace("</head>", ld({...article, url: "https://openai.com/index/other"}) + "</head>"), now), null);
  assert.equal(verifyNewsletterWebArticle(row, html().replace("</head>", ld({...article, datePublished: "2026-12-27T16:00:00Z"}) + "</head>"), now), null);
  assert.equal(verifyNewsletterWebArticle(row, noMeta.replace("</body>", '<time datetime="' + published + '">unmarked</time></body>'), now), null);
});

test("comment and ordinary script contents cannot manufacture publication evidence", () => {
  const hidden = html().replace(/(<meta property="article:published_time"[^>]*>)/, "<!--$1-->");
  assert.equal(verifyNewsletterWebArticle(row, hidden, now), null);
  const fakeScript = html().replace(/(<meta property="article:published_time"[^>]*>)/, "<script>const markup = '$1';</script>");
  assert.equal(verifyNewsletterWebArticle(row, fakeScript, now), null);
});

test("fourth story cannot be manufactured from an already-selected canonical URL or recent headline", async () => {
  const items = [rss("AI model A", "deepmind.google"), rss("AI model B", "anthropic.com"),
    rss("New AI evaluation research", "openai.com")];
  const clone = { ...verified(), link: items[2].link + "?utm_source=repeat" };
  const out = await selectNewsletterStories({ ...base, items, feedResults: feed(items),
    webFallback: async () => ({ status: "verified", sourceItems: [clone] }) });
  assert.equal(out.selection.stories.length, 2);
  const weekend = await selectNewsletterStories({ ...base, edition: "sunday", items, feedResults: feed(items),
    webFallback: async () => assert.fail("weekend intake unchanged") });
  assert.equal(weekend.selection.stories.length, 2);
});

test("zero or failed searches consume the daily reservation without retry", async () => {
  let calls = 0, saved, reservations = 0;
  const deps = { now, env, claim: async () => ++reservations === 1 ? { claimed: true, lease: { backend: "r2" } }
    : { claimed: false, backend: "r2", state: "completed", existing: { result: saved } },
    search: async () => { calls++; return []; },
    complete: async (_lease, receipt) => { saved = receipt; return { updated: true }; } };
  assert.equal((await collectNewsletterWebFallback(deps)).status, "insufficient");
  assert.deepEqual((await collectNewsletterWebFallback(deps)).sourceItems, []);
  assert.equal(calls, 1);
});
