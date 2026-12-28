import fetchFeedArticles, { fetchPodcastOriginArticles } from "./fetchFeeds.js";
import { prepareArticleSources, retrieveArticle } from "./articleSources.js";
import { buildSectionPlan } from "./mainChunker.js";
import { calculateDuration } from "./durationCalculator.js";

// Public feed and R2 are two representations of the same governed feed, not
// independent corroboration. Never combine them or expand the news window.
// Article expansion is memoized for this one attempt only, avoiding repeat GETs
// when the origin contains the same source links as a partial public feed.
export async function selectPodcastSources(sessionMeta, {
  fetchPublic = fetchFeedArticles, fetchOrigin = fetchPodcastOriginArticles,
  prepare = prepareArticleSources, expandArticle = retrieveArticle,
} = {}) {
  const memo = new Map();
  const expand = (url) => {
    if (!memo.has(url)) memo.set(url, Promise.resolve().then(() => expandArticle(url)));
    return memo.get(url);
  };
  const prepareFeed = async (feed) => {
    const prepared = await prepare(feed.items, { expand, sessionId: sessionMeta.sessionId });
    const duration = calculateDuration("main", sessionMeta, prepared.articles.length);
    // Reuse the exact planning gate, before any section-model requests.
    buildSectionPlan(prepared.articles, duration.mainSeconds, duration.targetMins);
    return { ...prepared, stats: { ...prepared.stats, selectedFeedSource: feed.source } };
  };
  const primary = await fetchPublic();
  try { return await prepareFeed(primary); }
  catch (err) {
    if (err?.code !== "PODCAST_INSUFFICIENT_SOURCE" || primary.source !== "http") throw err;
    // A partial public feed may be a stale edge representation. The exact R2
    // origin is already the sanctioned fallback when public transport fails.
    try {
      const origin = await fetchOrigin();
      if (origin.source !== "r2") throw err;
      const selected = await prepareFeed(origin);
      return { ...selected, stats: { ...selected.stats, fallbackReason: "public-source-insufficient" } };
    } catch (originError) {
      if (originError?.code === "PODCAST_INSUFFICIENT_SOURCE") throw originError;
      // Missing/corrupt origin is not permission to publish the thin public
      // candidate, nor to infer facts from unverified material.
      throw err;
    }
  }
}
