import test from "node:test";
import assert from "node:assert/strict";

process.env.SITE_BASE_URL = "https://jonathan-harris.online";
process.env.R2_PUBLIC_BASE_URL_TRANSCRIPT = "https://transcripts.jonathan-harris.online";
process.env.PODCAST_TRANSCRIPT_HTML_BASE_URL = "https://jonathan-harris.online/transcripts";

const { generateFeedXML, podcastChannelImageUrl, podseoEnclosureUrl } = await import("../services/rss-feed-podcast/generateFeed.js");

test("generateFeedXML keeps episode page, audio enclosure, and transcript URLs distinct", () => {
  const xml = generateFeedXML([
    {
      sessionId: "TT-2026-04-17",
      title: "AI Accountability, Costs, and Local Control",
      description: "A grounded episode summary.",
      episodeSlug: "ai-accountability-costs-and-local-control",
      episodePageUrl: "https://jonathan-harris.online/podcast/episodes/ai-accountability-costs-and-local-control/",
      podcastUrl: "https://podcast.jonathan-harris.online/TT-2026-04-17.mp3",
      transcriptTextUrl: "https://transcripts.jonathan-harris.online/TT-2026-04-17.txt",
      transcriptHtmlUrl: "https://jonathan-harris.online/transcripts/TT-2026-04-17.html",
      pubDate: "Fri, 17 Apr 2026 00:00:00 GMT",
      duration: 1800,
      fileSize: 123456,
      episodeNumber: 42,
      keywords: ["AI", "governance"],
    },
  ]);

  assert.match(xml, /<link>https:\/\/jonathan-harris\.online\/podcast\/episodes\/ai-accountability-costs-and-local-control\/<\/link>/);
  assert.match(xml, /<enclosure url="https:\/\/hopr\.fm\/k\/e4dxbwh0\/https:\/\/podcast\.jonathan-harris\.online\/TT-2026-04-17\.mp3" length="123456" type="audio\/mpeg" \/>/);
  assert.match(xml, /<podcast:transcript url="https:\/\/jonathan-harris\.online\/transcripts\/TT-2026-04-17\.html" type="text\/html" \/>/);
  assert.doesNotMatch(xml, /<link>https:\/\/transcripts\.jonathan-harris\.online\/TT-2026-04-17\.txt<\/link>/);
});


test("generateFeedXML emits concise legacy iTunes keywords instead of stuffed keyword dumps", () => {
  const original = process.env.PODCAST_ITUNES_KEYWORDS;
  process.env.PODCAST_ITUNES_KEYWORDS = "aartificial intelligence, tech news, machine learning, AI podcast, Gen X, AI roundup, chatgpt, chatbot advancements, ai jobs impact, \
open ai news, ai bias, autonomous systems, llm updates, ai policy, gpt news, ai safety, tech culture, neural networks explained, ai companies, deepfake detection, ai weekly, \
ai news, ai breakthroughs";

  try {
    const xml = generateFeedXML([
      {
        sessionId: "TT-2026-04-24",
        title: "Agentic AI and Governance Drift",
        description: "Jonathan Harris explains why artificial intelligence agents, AI governance and messy data are becoming a practical control problem rather than a vendor fireworks show.",
        episodeSlug: "agentic-ai-and-governance-drift",
        podcastUrl: "https://podcast.jonathan-harris.online/TT-2026-04-24.mp3",
        pubDate: "Fri, 24 Apr 2026 00:00:00 GMT",
        duration: 1800,
        fileSize: 123456,
        keywords: ["agentic AI", "AI governance", "AI agents", "artificial intelligence", "AI"],
      },
    ]);

    const channelKeywords = xml.match(/<channel>[\s\S]*?<itunes:keywords>([^<]+)<\/itunes:keywords>/)?.[1] || "";
    const itemKeywords = xml.match(/<item>[\s\S]*?<itunes:keywords>([^<]+)<\/itunes:keywords>/)?.[1] || "";

    assert.ok(channelKeywords.length <= 255);
    assert.ok(channelKeywords.split(",").length <= 12);
    assert.ok(itemKeywords.length <= 255);
    assert.ok(itemKeywords.split(",").length <= 12);
    assert.doesNotMatch(xml, /aartificial/i);
    assert.match(itemKeywords, /agentic AI|AI governance/);
  } finally {
    if (original === undefined) delete process.env.PODCAST_ITUNES_KEYWORDS;
    else process.env.PODCAST_ITUNES_KEYWORDS = original;
  }
});

test("generateFeedXML emits item itunes summary for podcast directory discovery", () => {
  const xml = generateFeedXML([
    {
      sessionId: "TT-2026-05-01",
      title: "AI Governance and Workflow Automation",
      description: "What matters is that AI governance and workflow automation are now practical control problems, not just vendor theatre.",
      episodeSlug: "ai-governance-and-workflow-automation",
      podcastUrl: "https://podcast.jonathan-harris.online/TT-2026-05-01.mp3",
      pubDate: "Fri, 01 May 2026 00:00:00 GMT",
      duration: 1800,
      fileSize: 123456,
    },
  ]);

  assert.match(xml, /<itunes:summary>What matters is that AI governance/);
});


test("podcast show cover always migrates the old configured URL without changing episode art", () => {
  const originalImage = process.env.PODCAST_IMAGE_URL;
  const expected = "https://podcast-coverart.jonathan-harris.online/cover-art-2026-11-13-3000.png";
  try {
    delete process.env.PODCAST_IMAGE_URL;
    assert.equal(podcastChannelImageUrl(), expected);
    process.env.PODCAST_IMAGE_URL = "https://podcast-coverart.jonathan-harris.online/cover-art.png";
    assert.equal(podcastChannelImageUrl(), expected);
    process.env.PODCAST_IMAGE_URL = "https://images.example.com/approved-show-cover.png";
    assert.equal(podcastChannelImageUrl(), process.env.PODCAST_IMAGE_URL);
  } finally {
    if (originalImage === undefined) delete process.env.PODCAST_IMAGE_URL;
    else process.env.PODCAST_IMAGE_URL = originalImage;
  }
});

test("PodSEO prefix is only on audio and is applied once", () => {
  const source = "https://podcast.jonathan-harris.online/TT-2026-11-13.mp3?file=1&part=2";
  const prefixed = podseoEnclosureUrl(source);
  assert.equal(prefixed, "https://hopr.fm/k/e4dxbwh0/" + source);
  assert.equal(podseoEnclosureUrl(prefixed), prefixed);
  assert.throws(() => podseoEnclosureUrl("http://insecure.example/audio.mp3"), /HTTPS/);
  assert.throws(() => podseoEnclosureUrl("https://hopr.fm/k/some-other-key/https://example.com/audio.mp3"), /different hopr.fm tracking key/);

  const xml = generateFeedXML([{
    sessionId: "TT-2026-11-13",
    title: "Podcast analytics verification",
    description: "Test episode with ampersands in the source URL.",
    podcastUrl: source,
    episodePageUrl: "https://jonathan-harris.online/podcast/episodes/podcast-analytics-verification/",
    transcriptHtmlUrl: "https://jonathan-harris.online/transcripts/TT-2026-11-13.html",
    productionComplete: true,
    fileSize: 1234,
  }]);
  assert.match(xml, /<enclosure url="https:\/\/hopr\.fm\/k\/e4dxbwh0\/https:\/\/podcast\.jonathan-harris\.online\/TT-2026-11-13\.mp3\?file=1&amp;part=2"/);
  assert.match(xml, /<link>https:\/\/jonathan-harris\.online\/podcast\/episodes\/podcast-analytics-verification\/<\/link>/);
  assert.match(xml, /<podcast:transcript url="https:\/\/jonathan-harris\.online\/transcripts\/TT-2026-11-13\.html"/);
});

test("same-title archived episodes keep exact GUID, enclosure and transcript but have distinct canonical website links", () => {
  const dates = ["2026-11-27", "2026-12-04"];
  const slug = "agentic-ai-model-hype-and-mcp-and-agent-skills";
  const xml = generateFeedXML(dates.map(date => ({
    sessionId: `TT-${date}`, title: "Agentic AI, Model Hype, and MCP and Agent Skills",
    episodePageUrl: `https://jonathan-harris.online/podcast/episodes/${slug}/`,
    podcastUrl: `https://podcast.jonathan-harris.online/TT-${date}.mp3`,
    transcriptHtmlUrl: `https://jonathan-harris.online/transcripts/TT-${date}.html`,
    pubDate: `${date}T00:00:00Z`, productionComplete: true, fileSize: 500,
  })));
  const items = Array.from(xml.matchAll(/<item>([\s\S]*?)<\/item>/g), match => match[1]);
  assert.equal(items.length, 2);
  for (const date of dates) {
    const item = items.find(value => value.includes(`>TT-${date}</guid>`));
    assert.ok(item);
    assert.ok(item.includes(`<link>https://jonathan-harris.online/podcast/episodes/tt-${date}/</link>`));
    assert.ok(item.includes(`/TT-${date}.mp3"`));
    assert.ok(item.includes(`/transcripts/TT-${date}.html"`));
    assert.ok(item.includes("<title>Agentic AI, Model Hype, and MCP and Agent Skills</title>"));
  }
  assert.ok(!xml.includes(`/episodes/${slug}/`));
});

test("configured and non-governed episode page destinations are preserved", async () => {
  const { canonicalOwnedPodcastEpisodePage } = await import("../services/shared/utils/podcastEpisodePage.js");
  const external = "https://podcast.example/episode/custom/";
  const qualified = "https://jonathan-harris.online/podcast/episodes/custom/?source=archive";
  const firstParty = "https://jonathan-harris.online/podcast/episodes/custom/";
  assert.equal(canonicalOwnedPodcastEpisodePage(external, "TT-2026-11-27"), external);
  assert.equal(canonicalOwnedPodcastEpisodePage(qualified, "TT-2026-11-27"), qualified);
  assert.equal(canonicalOwnedPodcastEpisodePage(firstParty, "TT-2026-02-30"), firstParty);
  assert.equal(canonicalOwnedPodcastEpisodePage(firstParty, "custom"), firstParty);
  assert.equal(canonicalOwnedPodcastEpisodePage(firstParty, "TT-2028-02-29"), "https://jonathan-harris.online/podcast/episodes/tt-2028-02-29/");
});
