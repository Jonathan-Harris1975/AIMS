import test from "node:test";
import assert from "node:assert/strict";
import { fetchLatestPodcastEpisode, fetchPodcastPromoEpisode } from "../services/zernio/utils/podcastRssFeed.js";
import { buildPodcastPromoPrompt } from "../services/zernio/utils/prompts.js";
import { normalisePodcastPromoOutput, buildBoundedPodcastPromoCaption } from "../services/zernio/utils/socialScheduler.js";

test("podcast RSS helper selects latest episode metadata", async () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Turing's Torch</title>
  <item><title>Older</title><pubDate>Fri, 17 Jul 2026 08:00:00 GMT</pubDate><link>https://example.com/older</link><description>Old.</description></item>
  <item><title>New Episode</title><pubDate>Fri, 24 Jul 2026 08:00:00 GMT</pubDate><link>https://example.com/new</link><description>AI agents meet the boring reality of deployment.</description></item>
  </channel></rss>`;
  const episode = await fetchLatestPodcastEpisode({ feedUrl: "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml", fetchImpl: async () => ({ ok: true, text: async () => xml }) });
  assert.equal(episode.title, "New Episode");
  assert.equal(episode.link, "https://example.com/new");
});

test("Thursday podcast promotion selects last week's verified transcript, not tomorrow's draft", async () => {
  const entries = {
    "episode-41.json": JSON.stringify({
      sessionId: "episode-41", title: "AI Security: The Access Problem",
      description: "A practical episode on permissions and agent security.",
      pubDate: "2026-07-24T13:00:00Z", productionComplete: true,
      episodeNumber: 41, episodePageUrl: "https://example.com/podcast/episode-41",
    }),
    "episode-42.json": JSON.stringify({
      sessionId: "episode-42", title: "Unfinished Friday Show",
      description: "This has not yet been published.", pubDate: "2026-07-31T13:00:00Z",
      episodeNumber: 42, productionComplete: false,
    }),
    "episode-41.txt": "Turing's Torch discusses why agents require scoped tool permissions. We cover monitoring and the consequences of excessive access.".repeat(10),
  };
  const episode = await fetchPodcastPromoEpisode({
    publishDate: "2026-07-30", feedUrl: "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml",
    listKeysImpl: async () => ["episode-42.json", "episode-41.json"],
    getObjectAsTextImpl: async (_bucket, key) => entries[key],
    fetchImpl: async () => { throw new Error("RSS should not be needed when a real transcript exists"); },
  });
  assert.equal(episode.title, "AI Security: The Access Problem");
  assert.equal(episode.source, "published-transcript");
  assert.match(episode.transcriptExcerpt, /scoped tool permissions/);
  assert.doesNotMatch(episode.title, /Unfinished/);
});

test("Thursday podcast promotion uses published RSS fallback without pretending old content is new", async () => {
  const xml = '<?xml version="1.0"?><rss version="2.0"><channel><title>Turing</title>' +
    '<item><title>Unreleased</title><pubDate>Fri, 31 Jul 2026 13:00:00 GMT</pubDate><description>Future</description></item>' +
    '<item><title>Published</title><pubDate>Fri, 24 Jul 2026 13:00:00 GMT</pubDate><description>Verified</description></item></channel></rss>';
  const episode = await fetchPodcastPromoEpisode({
    publishDate: "2026-07-30", feedUrl: "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml",
    listKeysImpl: async () => [],
    getObjectAsTextImpl: async () => "",
    fetchImpl: async () => ({ ok: true, text: async () => xml }),
  });
  assert.equal(episode.title, "Published");
  assert.equal(episode.source, "published-rss");
});

test("Thursday promotion retains the original brand voice and podcast-only audio policy", () => {
  const prompt = buildPodcastPromoPrompt({
    publishDate: "2026-07-30",
    episode: { title: "Real Episode", description: "A concrete AI security incident", transcriptExcerpt: "Security failures are usually permissions failures." },
  });
  assert.match(prompt.system, /not a podcast performance/i);
  assert.match(prompt.system, /Never synthesise or replace the show voice/i);
  assert.match(prompt.system, /Do not write voiceover/i);
  assert.match(prompt.system, /recommend it truthfully as available/i);
  assert.match(prompt.user, /approved transcript excerpt/i);
  assert.match(prompt.user, /permissions failures/);
});

test("Thursday promotion uses verified metadata and discards conflicting generated episode claims", () => {
  const episode = { title: "The Real Published Episode", description: "A practical look at deployment." };
  const output = normalisePodcastPromoOutput(JSON.stringify({
    title: "Tomorrow's Imaginary Episode",
    topic: "Imaginary topic",
    content: "Listen to Tomorrow's Imaginary Episode on Turing's Torch.",
    imagePrompt: "Technical editorial artwork",
  }), episode);
  assert.equal(output.title, episode.title);
  assert.equal(output.topic, episode.title);
  assert.match(output.content, /Available on Turing's Torch/);
  assert.ok(output.content.includes(episode.title));
  assert.ok(output.content.includes(episode.description));
  assert.doesNotMatch(output.content, /Imaginary/);
  assert.equal(output.imagePrompt, "Technical editorial artwork");
});

test("Thursday promotion preserves preview status even when generated copy claims availability", () => {
  const episode = { title: "Verified Friday Episode", mode: "preview", description: "A discussion of inference costs." };
  const output = normalisePodcastPromoOutput(JSON.stringify({ title: episode.title, content: "Available now: Verified Friday Episode and Another Episode." }), episode);
  assert.match(output.content, /Coming Friday/);
  assert.doesNotMatch(output.content, /Available now|Another Episode/);
  assert.throws(() => normalisePodcastPromoOutput("{}", {}), /Verified podcast episode title is missing/);
});

test("verified upcoming Friday metadata uses the previous week's transcript only for style", async () => {
  const entries = {
    "episode-41.json": JSON.stringify({
      sessionId: "episode-41", title: "Previous Week: Permissions",
      description: "An analysis of agent permissions.",
      pubDate: "2026-07-24T13:00:00Z", productionComplete: true,
      episodeNumber: 41, episodePageUrl: "https://example.com/episode-41",
    }),
    "episode-42.json": JSON.stringify({
      sessionId: "episode-42", title: "Upcoming Friday: Model Pricing",
      description: "A specific look at inference pricing and deployment costs.",
      createdAt: "2026-07-29T12:00:00Z", updatedAt: "2026-07-29T14:00:00Z",
      pubDate: "2026-07-31T13:00:00Z", episodeNumber: 42,
      productionComplete: false,
    }),
    "episode-41.txt": "Turing's Torch examines scoped agent permissions and evidence. ".repeat(30),
  };
  const episode = await fetchPodcastPromoEpisode({
    publishDate: "2026-07-30", feedUrl: "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml",
    listKeysImpl: async () => ["episode-41.json", "episode-42.json"],
    getObjectAsTextImpl: async (_bucket, key) => entries[key],
    fetchImpl: async () => { throw new Error("A verified preview should not need RSS."); },
  });
  assert.equal(episode.mode, "preview");
  assert.equal(episode.title, "Upcoming Friday: Model Pricing");
  assert.equal(episode.previousTranscriptTitle, "Previous Week: Permissions");
  assert.match(episode.transcriptExcerpt, /agent permissions/);
  const prompt = buildPodcastPromoPrompt({ publishDate: "2026-07-30", episode });
  assert.match(prompt.user, /lands Friday/);
  assert.match(prompt.system, /NOT facts for the upcoming episode/i);
  assert.match(prompt.user, /Upcoming Friday: Model Pricing/);
  assert.match(prompt.user, /Previous Week: Permissions/);
  assert.match(prompt.user, /STYLE CONTEXT ONLY/i);
});

test("podcast caption fits the complete provider payload without losing verified identity or destination", () => {
  const episode = { title: "Verified Friday Episode", mode: "preview", description: "A complete sentence about AI deployment. " + "Long show notes ".repeat(300) };
  const destination = { label: "Listen", url: "https://example.com/podcast/verified" };
  const tags = ["#AI", "#Podcast", "#Technology"];
  const caption = buildBoundedPodcastPromoCaption(episode, destination, tags, 200);
  assert.ok(caption.length <= 200);
  assert.match(caption, /Coming Friday/);
  assert.ok(caption.includes(episode.title));
  assert.ok(caption.includes(destination.url));
  assert.ok(caption.includes("#Technology"));
  assert.ok(caption.includes("A complete sentence about AI deployment."));
  assert.doesNotMatch(caption, /Long show notes/);
  assert.throws(() => buildBoundedPodcastPromoCaption(episode, destination, tags, 20), /publication ceiling/);
});
