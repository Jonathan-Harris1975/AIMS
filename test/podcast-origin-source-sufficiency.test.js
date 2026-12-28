import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { selectPodcastSources } from "../services/script/utils/sourceSelection.js";

const meta = { sessionId: "TT-2026-12-18-fixture", targetMins: 30 };
const items = [0, 1, 2, 3].map(i => ({
  title: "Evidence " + i, link: "https://example.com/" + i,
  summary: Array.from({ length: 500 }, (_, word) => `topic${i} fact${word}`).join(" "),
}));
const feed = (source, articles) => ({ source, items: articles });
const prepare = async articles => ({ articles, stats: { sourceWords: articles.length * 1000 } });

test("adequate public podcast sources never read alternate origin", async () => {
  const result = await selectPodcastSources(meta, {
    fetchPublic: async () => feed("http", items),
    fetchOrigin: async () => assert.fail("origin must not be read"),
    prepare,
  });
  assert.equal(result.stats.selectedFeedSource, "http");
  assert.equal(result.articles.length, items.length);
});
test("thin public source uses sufficient exact R2 origin, no combination", async () => {
  let calls = 0;
  const result = await selectPodcastSources(meta, {
    fetchPublic: async () => feed("http", [items[0]]),
    fetchOrigin: async () => { calls++; return feed("r2", items.slice(1)); },
    prepare,
  });
  assert.equal(calls, 1);
  assert.equal(result.stats.selectedFeedSource, "r2");
  assert.equal(result.stats.fallbackReason, "public-source-insufficient");
  assert.deepEqual(result.articles, items.slice(1));
});
test("both thin, invalid origin, or no R2 fallback remain retryable insufficiency", async () => {
  for (const fetchOrigin of [
    async () => feed("r2", [items[1]]), async () => feed("other", items),
    async () => { throw Error("origin unavailable"); },
  ]) {
    await assert.rejects(selectPodcastSources(meta, {
      fetchPublic: async () => feed("http", [items[0]]), fetchOrigin, prepare,
    }), error => error.code === "PODCAST_INSUFFICIENT_SOURCE" && error.statusCode === 422);
  }
});
test("origin already selected on transport fallback does not refetch", async () => {
  await assert.rejects(selectPodcastSources(meta, {
    fetchPublic: async () => feed("r2", [items[0]]),
    fetchOrigin: async () => assert.fail("must not duplicate origin read"),
    prepare,
  }), error => error.code === "PODCAST_INSUFFICIENT_SOURCE");
});
test("article expansions shared only within one selection attempt", async () => {
  let expansions = 0;
  const result = await selectPodcastSources(meta, {
    fetchPublic: async () => feed("http", [items[0]]),
    fetchOrigin: async () => feed("r2", items),
    prepare: async (entries, { expand }) => {
      for (const entry of entries) await expand(entry.link);
      return prepare(entries);
    },
    expandArticle: async () => { expansions++; return { text: "same verified fixture" }; },
  });
  assert.equal(result.stats.selectedFeedSource, "r2");
  assert.equal(expansions, 4);
});
test("checkpoint reuse remains ahead of source preparation; production uses exact origin window", () => {
  const models = readFileSync(new URL("../services/script/utils/models.js", import.meta.url), "utf8");
  assert.match(models, /saved\?\.version === 2 && saved\.articles\?\.length[\s\S]*?: await selectPodcastSources\(sessionMeta\)/);
  const source = readFileSync(new URL("../services/script/utils/fetchFeeds.js", import.meta.url), "utf8");
  assert.match(source, /fetchPodcastOriginArticles\(windowDays = 7\)/);
  assert.match(source, /filterAndScoreFeedItems\(loaded\.feed, windowDays\)/);
});
