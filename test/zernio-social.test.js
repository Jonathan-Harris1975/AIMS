import { readFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { testCredential } from "./helpers/testCredentials.js";

const ORIGINAL_ENV = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    process.env[key] = value;
  }
}

function applyBaseEnv() {
  process.env.NODE_ENV = "test";
  process.env.LOG_LEVEL = "silent";
  process.env.ALLOW_EPHEMERAL_STATE = "true";
  process.env.APP_TMP_DIR = path.join(os.tmpdir(), `ai-mgmt-zernio-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_GPT_5_6_LUNA = "openai/test-luna";
  process.env.OPENROUTER_CLAUDE_SONNET_5 = "anthropic/test-sonnet";
  process.env.OPENROUTER_ANTHROPIC_4_6 = "anthropic/test-46";
  process.env.OPENROUTER_GOOGLE_2_5_flashlite = "google/test-flash-lite";
  process.env.OPENROUTER_GPT_5_6_SOL = "openai/test-sol";
  delete process.env.ZERNIO_META_API_KEY;
  delete process.env.ZERNIO_API_KEY;
  process.env.ZERNIO_DEFAULT_DRY_RUN = "false";
  process.env.ZERNIO_PROFILE_NAME_EBOOKS = "Ebooks";
  process.env.ZERNIO_TUESDAY_TIME = "13:00";
  process.env.ZERNIO_THURSDAY_TIME = "12:20";
  process.env.ZERNIO_SATURDAY_TIME = "10:30";
}

const scheduledRequests = [];
const listedPostRequests = [];
const blogRssRequests = [];
let zernioScheduleFailuresRemaining = 0;
let zernioScheduleAttempts = 0;
let analyticsRequests = 0;
let quizAnswerContentOverride = null;
let mockBlogRssItems = null;

function defaultMockBlogRssItems() {
  return [
    {
      title: "Why AI Agents Still Need Human Judgement",
      link: "https://blog.jonathan-harris.online/social-media-blog/posts/ai-agents-human-judgement/index.html",
      pubDate: "Wed, 15 Jul 2026 07:00:00 GMT",
      description: "Agents are good at steps, not judgement calls. Here's where the line still sits today.",
      image: "https://images.jonathan-harris.online/ai-agents-human-judgement",
      categories: ["Artificial Intelligence", "AI Agents"],
    },
    {
      title: "The Quiet Cost of Prompt Sprawl",
      link: "https://blog.jonathan-harris.online/social-media-blog/posts/prompt-sprawl/index.html",
      pubDate: "Tue, 14 Jul 2026 07:00:00 GMT",
      description: "Every team ends up with a junk drawer of prompts. Here's a cleaner way to manage them.",
      image: "https://images.jonathan-harris.online/prompt-sprawl",
      categories: ["Practical AI"],
    },
  ];
}

function mockBlogRssXml() {
  const items = mockBlogRssItems || defaultMockBlogRssItems();
  const itemXml = items
    .map(
      (item) => `
    <item>
      <title>${item.title}</title>
      <link>${item.link}</link>
      <guid isPermaLink="true">${item.link}</guid>
      <pubDate>${item.pubDate}</pubDate>
      <description>${item.description}</description>
      ${(item.categories || []).map((category) => `<category>${category}</category>`).join("\n      ")}
      <enclosure url="${item.image}" type="image/png" />
    </item>`
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Jonathan Harris | Daily AI Social Briefings</title>
  <link>https://blog.jonathan-harris.online/social-media-blog</link>
  <description>Daily AI briefing posts built for social media.</description>
  ${itemXml}
</channel></rss>`;
}

// Mock server shaped after the documented Zernio REST API
// (https://docs.zernio.com/): GET /profiles, GET /accounts, GET /posts,
// POST /posts. This replaces the OneUp-shaped mock server this test used
// before the migration (listcategory, listcategoryaccount, getscheduledposts,
// scheduletextpost/scheduleimagepost).
const mockServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");

  if (req.method === "GET" && url.pathname === "/profiles") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      profiles: [
        { _id: "prof-general", name: "General" },
        { _id: "prof-ebooks", name: "Ebooks" },
      ],
    }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/accounts") {
    const profileId = url.searchParams.get("profileId");
    const data = profileId === "prof-general"
      ? [
          { _id: "fb-page-1", username: "Jonathan Harris", platform: "facebook" },
          { _id: "ig-account-1", username: "AI Book Shelf", platform: "instagram" },
        ]
      : profileId === "prof-ebooks"
        ? [{ _id: "ig-account-1", username: "AI Book Shelf", platform: "instagram" }]
        : [{ _id: "fb-page-1", username: "Jonathan Harris", platform: "facebook", isExpired: false, needsReconnect: false }];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accounts: data }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/analytics") {
    analyticsRequests += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ posts: [] }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/posts") {
    listedPostRequests.push({
      authorization: req.headers.authorization,
      query: Object.fromEntries(url.searchParams.entries()),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ posts: [] }));
    return;
  }

  if (req.method === "POST" && url.pathname === "/posts") {
    zernioScheduleAttempts += 1;
    let body = "";
    for await (const chunk of req) body += chunk;
    const requestId = String(req.headers["x-request-id"] || "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "x-request-id must be a UUID" }));
      return;
    }
    if (zernioScheduleFailuresRemaining > 0) {
      zernioScheduleFailuresRemaining -= 1;
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "temporary Zernio outage" }));
      return;
    }
    const parsed = JSON.parse(body || "{}");
    scheduledRequests.push({ endpoint: url.pathname, body: parsed, authorization: req.headers.authorization, requestId });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ post: { _id: "post_abc123", status: "scheduled", scheduledFor: parsed.scheduledFor, platforms: parsed.platforms.map(row => ({ ...row, status: "pending" })) } }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/blog-rss-feed.xml") {
    blogRssRequests.push({
      query: Object.fromEntries(url.searchParams.entries()),
      cacheControl: req.headers["cache-control"],
    });
    res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
    res.end(mockBlogRssXml());
    return;
  }

  if (req.method !== "POST" || url.pathname !== "/chat/completions") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }

  let body = "";
  for await (const chunk of req) body += chunk;
  const payload = JSON.parse(body || "{}");
  const joined = JSON.stringify(payload.messages || []);

  let content;
  if (joined.includes("Create one ebook social post")) {
    const userMessage = (payload.messages || []).find((message) => message?.role === "user")?.content || "";
    const day = userMessage.match(/Post day:\s*(Tuesday|Thursday|Saturday)/)?.[1] || "Tuesday";
    content = JSON.stringify({
      title: `${day} Ebook Angle`,
      topic: `${day} book angle`,
      content: `${day} post copy for readers who want to understand artificial intelligence without swallowing the hype. The book helps them spot weak claims, ask better \
questions, and use tools carefully in ordinary work. It is practical, grounded, and useful even before anyone clicks through. #ModelNoise`,
      firstComment: "Featured book: Practical AI Thinking\nRead more: https://example.com/practical-ai-thinking",
    });
  } else if (joined.includes("paired weekly AI quiz")) {
    content = JSON.stringify({
      topic: "Transformer basics",
      questionTitle: "Weekly AI Quiz",
      questionContent:
        "AI quiz: Transformer basics. Which architecture made modern large language models practical?\nA) Decision Tree\nB) Transformer\nC) K-Means\nD) Linear \
Regression\n\nComment your answer below.",
      answerTitle: "Quiz Answer",
      answerContent:
        quizAnswerContentOverride ?? "Quiz Answer! The correct answer is B) Transformer. Transformers handle context far better than older sequence models, which is why they \
sit underneath most modern LLMs. Did you get it right?",
    });
  } else if (joined.includes("Lane: Sunday AI Spotlight")) {
    content = JSON.stringify({
      title: "Sunday AI Spotlight",
      topic: "Fei-Fei Li and ImageNet",
      content:
        "Fei-Fei Li helped create ImageNet, the large labelled image dataset that accelerated progress in computer vision. Her research helped make image recognition \
benchmarks practical at scale, while her later work has kept human-centred AI firmly in the conversation. The useful legacy is not a slogan: better data changed what machines could learn to see.",
      firstComment: "",
      spotlightPerson: "Fei-Fei Li",
    });
  } else if (joined.includes("Lane: Thursday Industry AI")) {
    content = JSON.stringify({
      title: "AI mismatch detection in bank onboarding",
      topic: "AI mismatch detection in bank onboarding",
      content: "AI-assisted extraction flags mismatches during bank onboarding. " +
        "A case reviewer does a quality check on the disputed entry against the original before approval and keeps the decision with a human. " +
        "It is a useful example of AI supporting a specific operational check rather than making the final onboarding decision.",
      firstComment: "",
    });
  } else if (joined.includes("Lane: Tuesday Tech Talk")) {
    content = JSON.stringify({
      title: "Tuesday Tech Talk",
      topic: "Transformer context windows",
      topicHashtags: ["#FYP", "#ChatGPT", "#ContextWindows", "#context_windows", "#ArtificialIntelligence"],
      content:
        "Transformer context windows define how much input a language model can consider at once. A larger context window can help with long documents and multi-step work, but \
retrieval quality and prompt structure still matter. The practical lesson is to give the model the relevant evidence, not simply more tokens.",
      firstComment: "",
    });
  } else {
    content = JSON.stringify({
      title: "Monday Motivation",
      topic: "AI workflow discipline",
      content:
        '"There is nothing so useless as doing efficiently that which should not be done at all." - Peter Drucker\n\nAI workflow discipline means deciding what deserves \
automation before optimising the machinery. Reliable workflows come from clear outcomes, useful checks, and the judgement to stop polishing work that should not exist.',
      firstComment: "",
    });
  }

  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            content,
          },
        },
      ],
    })
  );
});

await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
const mockAddress = mockServer.address();
const mockBase = `http://127.0.0.1:${mockAddress.port}`;

test.after(async () => {
  await new Promise((resolve, reject) => mockServer.close((err) => (err ? reject(err) : resolve())));
});

test.afterEach(() => {
  scheduledRequests.length = 0;
  listedPostRequests.length = 0;
  blogRssRequests.length = 0;
  zernioScheduleFailuresRemaining = 0;
  zernioScheduleAttempts = 0;
  analyticsRequests = 0;
  quizAnswerContentOverride = null;
  mockBlogRssItems = null;
  restoreEnv();
});

const FEATURED_BOOK = {
  title: "Practical AI Thinking",
  shortDescription: "A plain-English guide to using AI tools without swallowing the hype.",
  summary: "Explains practical AI decisions, everyday workflows, and the judgement needed around modern tools.",
  keywords: "artificial intelligence, AI literacy, workflows",
  audience: "Curious readers, authors, creators, and small business owners",
  whoThisBookIsFor: "Readers who want useful AI understanding without technical fog.",
  whatThisBookCovers: "AI basics, practical workflows, risks, and better questions to ask before adopting tools.",
  whatYouWillLearn: "How to judge AI use cases, spot weak claims, and apply tools sensibly.",
  whyItMatters: "AI decisions are moving into ordinary work, not just technical teams.",
  bookUrl: "https://example.com/practical-ai-thinking",
  coverArtUrl: "https://example.com/practical-ai-thinking-cover.jpg",
};

test("Zernio request schema coerces dryRun and array accountId", async () => {
  const mod = await import(`../services/shared/utils/requestSchemas.js?zernio-schema=${Date.now()}`);
  const parsed = mod.validateBody(mod.zernioDailyBodySchema, {
    dryRun: "true",
    accountId: ["acc-1", "acc-2"],
    publishDate: "2026-04-13",
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.dryRun, true);
  assert.equal(parsed.data.accountId, '["acc-1","acc-2"]');
});

test("Zernio ebook weekly request schema validates featured book payload and overrides", async () => {
  const mod = await import(`../services/shared/utils/requestSchemas.js?zernio-ebook-schema=${Date.now()}`);
  const parsed = mod.validateBody(mod.zernioEbookWeeklyBodySchema, {
    weekStartDate: "2026-05-04",
    dryRun: "true",
    profileName: "Ebooks",
    accountId: ["fb-page", "ig-account"],
    thursdayPublishTime: "15:45",
    featuredBook: FEATURED_BOOK,
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.dryRun, true);
  assert.equal(parsed.data.accountId, '["fb-page","ig-account"]');
  assert.equal(parsed.data.featuredBook.coverArtUrl, FEATURED_BOOK.coverArtUrl);
  assert.equal(parsed.data.thursdayPublishTime, "15:45");

  const invalid = mod.validateBody(mod.zernioEbookWeeklyBodySchema, {
    weekStartDate: "2026/05/04",
    featuredBook: { ...FEATURED_BOOK, title: "", bookUrl: "not-a-url" },
  });

  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /weekStartDate|featuredBook\.title|featuredBook\.bookUrl/);
});

test("buildAndScheduleDailyLane returns a dry-run Monday preview with hashtags", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-daily=${Date.now()}`);
  const result = await mod.buildAndScheduleDailyLane("monday", {
    publishDate: "2026-04-13",
    dryRun: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.scheduled, false);
  assert.equal(result.publishDate, "2026-04-13");
  assert.match(result.post.content, /#ArtificialIntelligence/);
  assert.match(result.post.content, /deciding what deserves automation/i);
  assert.equal(result.post.hashtagStrategy, "lane-fallback");
  assert.equal(result.post.hashtags.length, 3);
});

test("buildAndScheduleQuizSeries returns dry-run question and answer posts", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-quiz=${Date.now()}`);
  const result = await mod.buildAndScheduleQuizSeries({
    questionPublishDate: "2026-04-15",
    answerPublishDate: "2026-04-16",
    dryRun: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.question.scheduled, false);
  assert.equal(result.answer.scheduled, false);
  assert.match(result.question.post.content, /#AIQuiz/);
  assert.match(result.answer.post.content, /Did you get it right\?/);
});

test("buildAndScheduleQuizSeries repairs a missing answer marker before the gate runs", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  quizAnswerContentOverride =
    "The correct answer is B) Transformer. Transformers use attention to track context across a sequence, which is why they became the backbone of modern LLMs. Did you get it right?";

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-quiz-marker=${Date.now()}`);
  const result = await mod.buildAndScheduleQuizSeries({
    questionPublishDate: "2026-04-22",
    answerPublishDate: "2026-04-23",
    dryRun: true,
  });

  assert.equal(result.ok, true);
  assert.match(result.answer.post.content, /^Quiz Answer! The correct answer is B\) Transformer/);
  assert.match(result.answer.post.content, /#AIQuiz/);
});


test("buildAndScheduleEbookWeekly returns dry-run Tuesday, Thursday, and Saturday ebook posts", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-ebooks=${Date.now()}`);
  const result = await mod.buildAndScheduleEbookWeekly({
    weekStartDate: "2026-05-04",
    dryRun: true,
    profileName: "Ebooks",
    accountId: "ALL",
    featuredBook: FEATURED_BOOK,
  });

  assert.equal(result.ok, true);
  assert.equal(result.service, "zernio");
  assert.equal(result.lane, "ebooks-weekly");
  assert.equal(result.featuredBookTitle, FEATURED_BOOK.title);
  assert.equal(result.dryRun, true);
  assert.deepEqual(Object.keys(result.posts), ["tuesday", "thursday", "saturday"]);
  assert.equal(result.posts.tuesday.publishDate, "2026-05-05");
  assert.equal(result.posts.thursday.publishDate, "2026-05-07");
  assert.equal(result.posts.saturday.publishDate, "2026-05-09");
  assert.equal(result.posts.tuesday.scheduledDateTime, "2026-05-05 16:00");
  assert.equal(result.posts.thursday.scheduledDateTime, "2026-05-07 15:30");
  assert.equal(result.posts.saturday.scheduledDateTime, "2026-05-09 14:30");
  assert.equal(result.posts.tuesday.scheduled, false);
  assert.equal(result.posts.thursday.scheduled, false);
  assert.equal(result.posts.saturday.scheduled, false);
});

test("buildAndScheduleEbookWeekly keeps one featured book, appends scheduler hashtags, and uses cover art", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;

  const scheduler = await import(`../services/zernio/utils/socialScheduler.js?zernio-ebook-details=${Date.now()}`);
  const prompts = await import(`../services/zernio/utils/prompts.js?zernio-ebook-prompt=${Date.now()}`);
  const prompt = prompts.buildEbookPostPrompt({
    day: "tuesday",
    publishDate: "2026-05-05",
    featuredBook: FEATURED_BOOK,
  });

  assert.match(prompt.system, /no hashtags in the model output/);
  assert.doesNotMatch(prompt.user, /#ArtificialIntelligence|#AIBooks|#AIExplained|#JonathanHarris/);

  const result = await scheduler.buildAndScheduleEbookWeekly({
    weekStartDate: "2026-05-04",
    dryRun: true,
    featuredBook: FEATURED_BOOK,
    imageUrl: "https://images.example.com/wrong-promotional-image.png",
  });

  for (const day of ["tuesday", "thursday", "saturday"]) {
    const post = result.posts[day].post;
    assert.equal(post.imageStatus, "original-book-cover");
    assert.equal(post.firstComment, `Featured book: ${FEATURED_BOOK.title}\nRead more: ${FEATURED_BOOK.bookUrl}`);
    assert.equal(post.imageUrl, FEATURED_BOOK.coverArtUrl);
    assert.match(post.content, /#ArtificialIntelligence/);
    assert.match(post.content, /#AIBooks/);
    assert.match(post.content, /#AIExplained/);
    assert.doesNotMatch(post.content, /#JonathanHarris/);
    assert.doesNotMatch(post.content, /#ModelNoise/);
    assert.doesNotMatch(post.firstComment, /#ArtificialIntelligence|#AIBooks|#AIExplained|#JonathanHarris/);
  }
});



test("Zernio account IDs are normalised for API scheduling", async () => {
  const mod = await import(`../services/zernio/utils/config.js?zernio-config=${Date.now()}`);

  assert.equal(mod.normaliseZernioAccountId("ALL"), "ALL");
  assert.equal(mod.normaliseZernioAccountId("fb-page-1"), '["fb-page-1"]');
  assert.equal(mod.normaliseZernioAccountId("fb-page-1,ig-account-1"), '["fb-page-1","ig-account-1"]');
  assert.equal(mod.normaliseZernioAccountId('["fb-page-1","ig-account-1"]'), '["fb-page-1","ig-account-1"]');
});

test("Zernio duplicate checks read account IDs from the posts response shape", async () => {
  const { queuedItemAccountIds } = await import(`../services/zernio/utils/socialSchedulerPrimitives.js?zernio-post-accounts=${Date.now()}`);
  const ids = queuedItemAccountIds({
    platforms: [
      { platform: "facebook", accountId: { _id: "fb-page-1" } },
      { platform: "instagram", accountId: "ig-account-1" },
    ],
  });

  assert.deepEqual([...ids], ["fb-page-1", "ig-account-1"]);
});

test("buildAndScheduleDailyLane validates Facebook targeting before live scheduling", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_API_BASE_URL = mockBase;
  process.env.ZERNIO_META_API_KEY = "zernio-key";
  process.env.ZERNIO_REQUIRED_PLATFORMS = "facebook";
  process.env.ZERNIO_VALIDATE_TARGET_ACCOUNTS = "true";

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-live-fb=${Date.now()}`);
  const result = await mod.buildAndScheduleDailyLane("monday", {
    publishDate: "2026-04-13",
    profileName: "General",
    accountId: "fb-page-1",
    imageUrl: "https://images.jonathan-harris.online/generated/monday-ci",
    force: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.scheduled, true);
  assert.equal(result.targeting.ok, true);
  assert.equal(result.targeting.targetedAccounts[0].platform, "facebook");
  assert.deepEqual(scheduledRequests.at(-1).body.platforms, [{ platform: "facebook", accountId: "fb-page-1" }]);
  // Regression test: generated/hosted images may use extensionless URLs.
  // Zernio's `mediaUrls` shorthand infers media type from the URL and can
  // silently drop images with no file extension, so the request must use
  // `mediaItems` with an explicit `type` instead. The injected image fixture
  // keeps this targeting test independent from live artwork credentials.
  assert.equal(scheduledRequests.at(-1).body.mediaUrls, undefined);
  assert.deepEqual(scheduledRequests.at(-1).body.mediaItems, [
    { type: "image", url: "https://images.jonathan-harris.online/generated/monday-ci" },
  ]);
});

test("Zernio refuses a static image even when the fallback flag is enabled", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_API_BASE_URL = mockBase;
  process.env.ZERNIO_API_KEY = testCredential("zernio-fallback");
  process.env.ZERNIO_REQUIRED_PLATFORMS = "facebook";
  process.env.ZERNIO_VALIDATE_TARGET_ACCOUNTS = "true";
  process.env.ZERNIO_ALLOW_CURATED_ARTWORK_FALLBACK = "true";
  const artworkCalls = [];
  const originalRequests = scheduledRequests.length;
  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-artwork-blocked=${Date.now()}`);
  await assert.rejects(mod.buildAndScheduleDailyLane("monday", {
    publishDate: "2026-04-13",
    profileName: "General",
    accountId: "fb-page-1",
    force: true,
    artworkFactory: async (input) => {
      artworkCalls.push(input);
      return {
        ok: true,
        fallback: true,
        imageStatus: "curated-static-fallback",
        publicUrl: "https://images.jonathan-harris.online/Monday",
      };
    },
  }), /did not produce a usable image/);
  assert.equal(artworkCalls.length, 1);
  assert.equal(artworkCalls[0].allowFallback, false);
  assert.equal(scheduledRequests.length, originalRequests);
});

test("Zernio schedules fresh generated artwork while stored-image fallback remains disabled by default", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_API_BASE_URL = mockBase;
  process.env.ZERNIO_API_KEY = testCredential("zernio-generated-art");
  process.env.ZERNIO_REQUIRED_PLATFORMS = "facebook";
  process.env.ZERNIO_VALIDATE_TARGET_ACCOUNTS = "true";
  delete process.env.ZERNIO_ALLOW_CURATED_ARTWORK_FALLBACK;
  const artworkCalls = [];

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-generated-art=${Date.now()}`);
  const result = await mod.buildAndScheduleDailyLane("monday", {
    publishDate: "2026-04-20",
    profileName: "General",
    accountId: "fb-page-1",
    force: true,
    artworkFactory: async (input) => {
      artworkCalls.push(input);
      return {
        ok: true,
        fallback: false,
        imageStatus: "generated",
        publicUrl: "https://images.jonathan-harris.online/zernio/monday/generated-qa-safe.png",
      };
    },
  });

  assert.equal(result.scheduled, true);
  assert.equal(result.post.imageStatus, "generated");
  assert.equal(artworkCalls[0].allowFallback, false);
  assert.deepEqual(scheduledRequests.at(-1).body.mediaItems, [{
    type: "image",
    url: "https://images.jonathan-harris.online/zernio/monday/generated-qa-safe.png",
  }]);
});

test("Zernio posts successfully with the canonical ZERNIO_API_KEY and no analytics permission", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_API_BASE_URL = mockBase;
  process.env.ZERNIO_API_KEY = testCredential("zernio-canonical");
  process.env.ZERNIO_REQUIRED_PLATFORMS = "facebook";
  process.env.ZERNIO_VALIDATE_TARGET_ACCOUNTS = "true";

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-canonical-key=${Date.now()}`);
  const result = await mod.buildAndScheduleDailyLane("monday", {
    publishDate: "2026-04-13",
    profileName: "General",
    accountId: "fb-page-1",
    imageUrl: "https://images.jonathan-harris.online/generated/monday-canonical-key",
    force: true,
  });

  assert.equal(result.scheduled, true);
  assert.equal(scheduledRequests.length, 1);
  assert.equal(scheduledRequests[0].authorization, "Bearer canonical-zernio-key");
  assert.match(scheduledRequests[0].requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(scheduledRequests[0].body.title, "Monday Motivation");
  assert.doesNotMatch(scheduledRequests[0].body.content, /^Monday Motivation/);
  assert.equal(listedPostRequests.length, 1);
  assert.equal(listedPostRequests[0].authorization, "Bearer canonical-zernio-key");
  assert.ok(listedPostRequests[0].query.dateFrom);
  assert.ok(listedPostRequests[0].query.dateTo);
  assert.equal(analyticsRequests, 0);
});

test("Zernio live scheduling fails closed when neither supported API key is configured", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_API_BASE_URL = mockBase;

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-missing-key=${Date.now()}`);

  await assert.rejects(
    () => mod.buildAndScheduleDailyLane("monday", {
      publishDate: "2026-04-13",
      profileName: "General",
      accountId: "fb-page-1",
      imageUrl: "https://images.jonathan-harris.online/generated/monday-missing-key",
      force: true,
    }),
    /Missing Zernio API key \(ZERNIO_META_API_KEY or ZERNIO_API_KEY\)/
  );

  assert.equal(scheduledRequests.length, 0);
});

test("buildAndScheduleDailyLane retries a transient Zernio scheduling failure", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_API_BASE_URL = mockBase;
  process.env.ZERNIO_META_API_KEY = "zernio-key";
  process.env.ZERNIO_REQUIRED_PLATFORMS = "facebook";
  process.env.ZERNIO_VALIDATE_TARGET_ACCOUNTS = "true";
  process.env.ZERNIO_API_RETRY_ATTEMPTS = "2";
  process.env.ZERNIO_API_RETRY_BASE_MS = "1";
  process.env.ZERNIO_API_RETRY_MAX_MS = "5";
  zernioScheduleFailuresRemaining = 1;

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-live-retry=${Date.now()}`);
  const result = await mod.buildAndScheduleDailyLane("monday", {
    publishDate: "2026-04-13",
    profileName: "General",
    accountId: "fb-page-1",
    imageUrl: "https://images.jonathan-harris.online/generated/monday-ci-retry",
    force: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.scheduled, true);
  assert.equal(zernioScheduleAttempts, 2);
  assert.equal(scheduledRequests.length, 1);
  assert.deepEqual(result.zernioResponse._zernioRetry, { attempts: 2, recovered: true, operation: "POST posts" });
});


test("buildAndScheduleDailyLane fails loudly when required Facebook targeting is missing", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_API_BASE_URL = mockBase;
  process.env.ZERNIO_META_API_KEY = "zernio-key";
  process.env.ZERNIO_REQUIRED_PLATFORMS = "facebook";
  process.env.ZERNIO_VALIDATE_TARGET_ACCOUNTS = "true";

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-missing-fb=${Date.now()}`);

  await assert.rejects(
    () => mod.buildAndScheduleDailyLane("monday", {
      publishDate: "2026-04-13",
      profileName: "Ebooks",
      accountId: "ALL",
      imageUrl: "https://images.jonathan-harris.online/generated/monday-ci-targeting",
      force: true,
    }),
    /Zernio target setup failed.*facebook/
  );

  assert.equal(scheduledRequests.length, 0);
});

test("Tuesday lane selects grounded topic hashtags through the scheduler without unrelated tags", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-tuesday=${Date.now()}`);
  const result = await mod.buildAndScheduleDailyLane("tuesday", {
    publishDate: "2026-04-14",
    dryRun: true,
  });

  assert.equal(result.ok, true);
  assert.doesNotMatch(result.post.content, /#TechTalkTuesday/);
  assert.match(result.post.content, /#AIExplained/);
  assert.match(result.post.content, /#ArtificialIntelligence/);
  assert.match(result.post.content, /#ContextWindows/);
  assert.doesNotMatch(result.post.content, /#PracticalAI|#FYP|#ChatGPT|#context_windows/);
  assert.deepEqual(result.post.hashtags, ["#ArtificialIntelligence", "#AIExplained", "#ContextWindows"]);
  assert.equal(result.post.hashtagStrategy, "grounded-topic");
});


test("Thursday recovery blocks rejected artwork, then schedules one fresh approved image for the original slot", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_API_BASE_URL = mockBase;
  process.env.ZERNIO_API_KEY = testCredential("zernio-generated-art");
  process.env.ZERNIO_REQUIRED_PLATFORMS = "facebook,instagram";
  process.env.ZERNIO_VALIDATE_TARGET_ACCOUNTS = "true";
  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-thursday-artwork=${Date.now()}`);
  const { nextWeekdayDateString } = await import("../services/zernio/utils/date.js");
  const publishDate = nextWeekdayDateString("thursday", "Europe/London", new Date(Date.now() + 86_400_000));
  const artworkCalls = [];
  const approvedUrl = "https://images.jonathan-harris.online/zernio/thursday/generated-qa-safe.png";
  const options = {
    publishDate,
    profileName: "General",
    accountId: "ALL",
    artworkFactory: async (input) => {
      artworkCalls.push(input);
      return artworkCalls.length === 1
        ? { ok: false, error: "Rendered text on a non-text brief", imageStatus: "generation-failed" }
        : { ok: true, imageStatus: "generated", fallback: false, publicUrl: approvedUrl };
    },
  };
  await assert.rejects(mod.buildAndScheduleDailyLane("thursday", { ...options, operationAttempt: 1 }), /Rendered text/);
  assert.equal(scheduledRequests.length, 0);
  const result = await mod.buildAndScheduleDailyLane("thursday", { ...options, operationAttempt: 2 });
  assert.equal(result.scheduled, true);
  assert.equal(result.scheduledDateTime, `${publishDate} 12:20`);
  assert.equal(result.scheduleVerification.matchesOriginalTime, true);
  assert.equal(artworkCalls.length, 2);
  assert.equal(artworkCalls[0].sessionId, artworkCalls[1].sessionId);
  assert.ok(artworkCalls.every(i => i.allowFallback === false));
  assert.doesNotMatch(artworkCalls[0].prompt, /Alternate Thursday composition/);
  assert.match(artworkCalls[1].prompt, /Alternate Thursday composition/);
  assert.equal(scheduledRequests.length, 1);
  assert.equal(scheduledRequests[0].body.mediaItems[0].url, approvedUrl);
  assert.deepEqual(scheduledRequests[0].body.platforms, [
    { platform: "facebook", accountId: "fb-page-1" },
    { platform: "instagram", accountId: "ig-account-1", platformSpecificData: { isAiGenerated: true } },
  ]);
  const duplicate = await mod.buildAndScheduleDailyLane("thursday", { ...options, operationAttempt: 3 });
  assert.equal(duplicate.duplicatePrevented, true);
  assert.equal(scheduledRequests.length, 1);
  assert.equal(artworkCalls.length, 2);
});

test("Sunday spotlight rejects topic labels masquerading as people", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-sunday-valid=${Date.now()}`);
  const result = await mod.buildAndScheduleDailyLane("sunday", {
    publishDate: "2026-07-26",
    dryRun: true,
    force: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.post.spotlightPerson, "Fei-Fei Li");
  assert.match(result.post.content, /Fei-Fei Li/);
  assert.match(result.post.content, /ImageNet/);
});

test("buildAndScheduleBlogRssDaily builds a dry-run post from the newest blog RSS item", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_BLOG_RSS_FEED_URL = `${mockBase}/blog-rss-feed.xml`;

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-blog-rss-dry=${Date.now()}`);
  const result = await mod.buildAndScheduleBlogRssDaily({
    publishDate: "2026-07-15",
    dryRun: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.lane, "blog-rss");
  assert.equal(result.dryRun, true);
  assert.equal(result.scheduled, false);
  assert.equal(result.source.title, "Why AI Agents Still Need Human Judgement");
  assert.equal(result.source.link, "https://blog.jonathan-harris.online/social-media-blog/posts/ai-agents-human-judgement/index.html");
  assert.match(result.post.content, /Agents are good at steps, not judgement calls/);
  assert.match(result.post.content, /Read the full daily briefing: https:\/\/blog\.jonathan-harris\.online/);
  assert.match(result.post.content, /#ArtificialIntelligence/);
  assert.match(result.post.content, /#AIAgents/);
  assert.equal(result.post.imageUrl, "https://images.jonathan-harris.online/ai-agents-human-judgement");
  assert.match(blogRssRequests[0].query._aims, /^2026-07-15-\d+$/);
  assert.match(blogRssRequests[0].cacheControl, /no-cache/);
});

test("buildAndScheduleBlogRssDaily never falls back to an older or already-posted item", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_BLOG_RSS_FEED_URL = `${mockBase}/blog-rss-feed.xml`;
  process.env.ZERNIO_API_BASE_URL = mockBase;
  process.env.ZERNIO_META_API_KEY = "zernio-key";
  process.env.ZERNIO_REQUIRED_PLATFORMS = "facebook";
  process.env.ZERNIO_VALIDATE_TARGET_ACCOUNTS = "true";

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-blog-rss-live=${Date.now()}`);

  // First run consumes the newest item.
  const first = await mod.buildAndScheduleBlogRssDaily({
    publishDate: "2026-07-15",
    profileName: "General",
    accountId: "fb-page-1",
    force: true,
  });
  assert.equal(first.scheduled, true);
  assert.equal(first.source.title, "Why AI Agents Still Need Human Judgement");

  // A replay must stop. It must not fall through to the older feed item.
  const second = await mod.buildAndScheduleBlogRssDaily({
    publishDate: "2026-07-15",
    profileName: "General",
    accountId: "fb-page-1",
  });
  assert.equal(second.scheduled, false);
  assert.equal(second.duplicatePrevented, true);
  assert.equal(second.reason, "current-day-blog-item-already-used");
  assert.equal(second.source.title, "Why AI Agents Still Need Human Judgement");

  assert.equal(scheduledRequests.length, 1);
  assert.deepEqual(scheduledRequests[0].body.mediaItems, [
    { type: "image", url: "https://images.jonathan-harris.online/ai-agents-human-judgement" },
  ]);
});

test("buildAndScheduleBlogRssDaily raises a clear retryable error when today's item is not visible", async () => {
  restoreEnv();
  applyBaseEnv();
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.ZERNIO_BLOG_RSS_FEED_URL = `${mockBase}/blog-rss-feed.xml`;
  mockBlogRssItems = [];

  const mod = await import(`../services/zernio/utils/socialScheduler.js?zernio-blog-rss-empty=${Date.now()}`);

  await assert.rejects(
    () => mod.buildAndScheduleBlogRssDaily({ publishDate: "2026-07-16", dryRun: true }),
    /current daily social-blog item for 2026-07-16 is not yet visible/
  );
});


test("Monday verified quote is kept once and localised duplicate is removed", async () => {
  const source = await readFile(new URL("../services/zernio/utils/socialScheduler.js", import.meta.url), "utf8");
  assert.match(source, /quoteSimilarity\(block, verifiedQuote\.quote\) >= 0\.72/);
  assert.match(source, /Monday post repeats the verified quote; it must appear once only/);
  assert.match(source, /Monday commentary is too thin/);
});

test("Sunday spotlight avoids fabricated likenesses and daily evergreen artwork degrades safely", async () => {
  const source = await readFile(new URL("../services/zernio/utils/socialScheduler.js", import.meta.url), "utf8");
  assert.match(source, /Never render, approximate or imply their face or recognisable likeness/i);
  assert.match(source, /no books, papers, notebooks, theses, whiteboards, chalkboards/i);
  assert.match(source, /createSocialArtwork\(/);
  assert.match(source, /fallbackUrl: lane\.imageUrl/);
  assert.match(source, /allowFallback: false/);
  assert.match(source, /!artwork\?\.ok \|\| !artwork\.publicUrl/);
  assert.match(source, /!artwork\?\.ok \|\| !artwork\.publicUrl \|\| artwork\.fallback/);
  assert.match(source, /post\.imagePrompt = imagePrompt/);
  assert.match(source, /zernio-daily-artwork-unavailable/);
});


test("scheduled daily posts preserve brand and topic requirements", async () => {
  const mod = await import(`../services/zernio/utils/socialScheduler.js?daily-qa-policy=${Date.now()}`);
  const post = {
    title: "Transformer attention",
    topic: "Transformer attention",
    content: "A transformer model compares token relationships with attention.\n- The color of each token has no bearing on the calculation. 🎯 #Motivation",
  };

  const daily = mod.runZernioSocialGate({
    contentType: "zernio-daily-tuesday",
    laneKey: "tuesday",
    post,
  });
  const strict = mod.runZernioSocialGate({
    contentType: "zernio-social",
    laneKey: "tuesday",
    post,
  });
  const offTopic = mod.runZernioSocialGate({
    contentType: "zernio-daily-tuesday",
    laneKey: "tuesday",
    post: { title: "Transformer attention", topic: "Transformer attention", content: "A general thought for today." },
  });

  assert.equal(daily.ok, true);
  for (const pattern of [/British English drift/i, /emoji/i, /markdown or bullet/i, /Motivational hashtag/i]) {
    assert.ok(daily.warnings.some((warning) => pattern.test(warning)));
  }
  assert.equal(strict.ok, false);
  for (const pattern of [/British English drift/i, /emoji/i, /markdown or bullet/i, /Motivational hashtag/i]) {
    assert.ok(strict.defects.some((defect) => pattern.test(defect)));
  }
  assert.equal(offTopic.ok, false);
  assert.ok(offTopic.defects.some((defect) => /Tuesday post drifted away/i.test(defect)));

});

test("scheduled daily posts still fail on missing content and hard publication checks", async () => {
  const mod = await import(`../services/zernio/utils/socialScheduler.js?daily-qa-hard-gates=${Date.now()}`);
  const empty = mod.runZernioSocialGate({
    contentType: "zernio-daily-tuesday",
    laneKey: "tuesday",
    post: { title: "Transformer attention", topic: "Transformer attention", content: "" },
  });

  assert.equal(empty.ok, false);
  assert.ok(empty.defects.includes("Post content is empty."));
});
