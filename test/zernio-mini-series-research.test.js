import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { testCredential } from "./helpers/testCredentials.js";
import { independentMiniSeriesPublishers, loadMiniSeriesWebEvidence, miniSeriesPublicBriefCandidate, miniSeriesResearchCandidates, shouldSearchMiniSeriesPublicTopic } from
  "../services/zernio/utils/miniSeriesResearch.js";
import { editorialBriefPublicSearchQuery } from "../services/comms-hub/contentAutomationQueueCore.js";

const week = "2026-12-07";
const topic = "Workplace AI output evaluation";
const urls = ["https://www.gov.uk/government/publications/ai-playbook-for-the-uk-government", "https://oecd.org/ai/evaluation-fixture"];
const angles = [
  ["Benchmark design", "Benchmark design samples representative documents before launch. Compare examples of expected answers against actual responses. " +
    "Record common mistakes and keep the benchmark stable while comparing versions."],
  ["Human escalation", "Human escalation gives uncertain responses a clear route to a named reviewer. Separate reversible drafts from decisions that affect customers. " +
    "Capture the reason for each escalation before sharing any response."],
  ["Error monitoring", "Error monitoring tracks recurring mistakes after launch. Review changes across release versions and collect a short record of what triggered each error. " +
    "Inspect a small sample of ordinary responses as well."],
];
const sourceTitle = topic + " benchmark design human escalation error monitoring";
const evidence = urls.map((url) => ({ url, title: sourceTitle, content: angles.map(([, text]) => text).join(" ") }));
const research = { decision: "create", topic, rationale: sourceTitle, suitabilityScore: 90, authorityScore: 90,
  audienceValueScore: 90, suggestedPostCount: 3, sourceUrls: urls };
const theme = { seriesTitle: topic, seriesSummary: sourceTitle, hashtags: ["#WorkplaceEvaluation"],
  posts: angles.map(([angle, brief]) => ({ title: angle, angle, brief: topic + ". " + brief, sourceUrls: urls })) };

test("search leads are normalised, bounded and cannot count copies on one publisher as independent", async () => {
  const rss = [{ title: "Public RSS headline", link: "https://news.example.org/story" }];
  const candidates = miniSeriesResearchCandidates(rss, week);
  assert.equal(candidates.length, 2);
  assert.deepEqual(candidates[0], { kind: "topical", topic: rss[0].title });
  assert.equal(candidates[1].kind, "evergreen");
  const out = await loadMiniSeriesWebEvidence(candidates[0], {
    apiKey: "fixture",
    rssItems: [{ title: "Duplicate", summary: "Duplicate", link: "https://first.example.org/eval#other" }],
    search: async (input) => {
      assert.equal(input.freshness, true);
      assert.match(input.query, /^Public RSS headline /);
      return [
        { title: "First", snippet: "Relevant", url: "https://first.example.org/eval?utm_source=x&utm_medium=y#text" },
        { title: "Second subdomain", snippet: "Relevant", url: "https://second.example.org/eval" },
        { title: "Private address", snippet: "Not evidence", url: "https://127.0.0.1/eval" },
        { title: "Invalid", snippet: "Not evidence", url: "http://other.example.com/eval" },
      ];
    },
  });
  assert.equal(out.status, "available");
  assert.deepEqual(out.sourceItems.map(x => x.link), ["https://first.example.org/eval", "https://second.example.org/eval"]);
  assert.equal(independentMiniSeriesPublishers(out.sourceItems), 1);
});

async function withRoute(t, options, run) {
  const env = { NODE_ENV: "test", TAVILY_SEARCH_API: options.configured === false ? "" : "fixture",
    OPENROUTER_API_KEY: testCredential("openrouter"), OPENROUTER_API_BASE: "https://openrouter.example/api/v1",
    AI_MODEL_AUDIT: "anthropic/claude-sonnet-test", AI_MODEL_HIGH_QUALITY: "anthropic/claude-sonnet-test",
    OPENROUTER_CLAUDE_SONNET_5: "anthropic/claude-sonnet-test", HEADROOM_ENABLED: "false",
    ZERNIO_API_KEY: "", ASYNC_SERVICE_ROUTES_ALWAYS: "false", R2_ACCESS_KEY_ID: "", R2_SECRET_ACCESS_KEY: "",
    ZERNIO_MINI_SERIES_BOOK_FALLBACK_ENABLED: options.bookFallbackEnabled ? "true" : "false",
    FEATURED_BOOK_API_URL: "https://featured-book.example/featured-book.json" };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const searches = [];
  const prompts = [];
  const bookRequests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { hostname } = new URL(url);
    if (hostname === "featured-book.example") {
      bookRequests.push(hostname);
      return Response.json({ selection: {}, book: {} });
    }
    const body = JSON.parse(init.body);
    if (hostname === "api.tavily.com") {
      searches.push(body);
      return options.searchFails ? new Response("", { status: 503 })
        : Response.json({ results: (options.searchResults?.(body, searches.length) ?? options.evidence ?? evidence) });
    }
    assert.equal(hostname, "openrouter.example", "must not call Zernio, artwork or other providers");
    const [system, user] = body.messages.map((message) => message.content);
    assert.equal(typeof system, "string", "preserve the structured prompt");
    assert.equal(typeof user, "string");
    prompts.push({ system, user });
    let response;
    if (system.includes("You are the Research Panel")) response = options.rejectResearch?.(prompts) ? { decision: "skip" } : research;
    else if (system.includes("Theme Panel")) {
      const themeCalls = prompts.filter(({ system }) => system.includes("Theme Panel")).length;
      if (options.repairTheme && themeCalls === 1) response = { ...theme, posts: [] };
      else {
        if (options.repairTheme) assert.match(user, /This is theme repair attempt 2/);
        response = theme;
      }
    }
    else if (system.includes("writing one post")) {
      const i = Number(user.match(/Part: (\d) of 3/)[1]) - 1;
      assert.ok(user.includes(urls[0]), "each part receives approved evidence");
      response = { title: angles[i][0], topic, content: `${topic}. ${angles[i][1]}`, imagePrompt: angles[i][0] };
    } else assert.fail("unexpected model call: " + system.slice(-500));
    return Response.json({ model: "anthropic/claude-sonnet-test",
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(response) } }],
      usage: { prompt_tokens: 20, completion_tokens: 10 } });
  });
  const { default: router } = await import("../services/zernio/routes/social.js");
  const app = express().use(express.json()).use("/zernio", router);
  const post = (body = {}) => request(app).post("/zernio/mini-series/weekly").send({ dryRun: true, weekStartDate: week, ...body });
  await run({ post, searches, prompts, bookRequests });
}

test("weekly route dry run recovers once and drafts three distinct sourced parts without scheduling", async (t) => {
  await withRoute(t, { rejectResearch: (prompts) => prompts.length === 1, repairTheme: true }, async ({ post, searches, prompts }) => {
    const { status, body } = await post();
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.outcome, "drafted", JSON.stringify(body).slice(0, 3000));
    assert.equal(body.previewCount, 3);
    assert.equal(body.scheduledCount, 0);
    assert.equal(body.confirmed, false);
    assert.equal(new Set(body.posts.map(({ post }) => post.content)).size, 3);
    assert.equal(searches.length, 2);
    assert.notEqual(searches[0].query, searches[1].query);
    assert.ok(searches[1].include_domains.some((domain) => domain === "gov.uk"));
    assert.ok(searches[1].include_domains.some((domain) => domain === "oecd.org"));
    assert.equal(searches[1].include_domains_mode, "restrict");
    assert.equal(searches[1].chunks_per_source, 3);
    assert.equal(searches[1].search_depth, "basic");
    assert.equal(prompts.filter(({ system }) => system.includes("writing one post")).length, 3);
  });
});

test("weekly route distinguishes unavailable search from a well-behaved zero-post editorial decision", async (t) => {
  await t.test("provider error", async (t) => {
    await withRoute(t, { searchFails: true }, async ({ post, searches, prompts }) => {
      const { body } = await post();
      assert.equal(body.ok, false);
      assert.equal(body.outcome, "search-unavailable");
      assert.equal(body.reason, "mini-series-web-search-failed");
      assert.equal(searches.length, 1);
      assert.equal(prompts.length, 0);
    });
  });
  await t.test("missing search configuration", async (t) => {
    await withRoute(t, { configured: false }, async ({ post, searches, prompts }) => {
      const { body } = await post();
      assert.equal(body.ok, false);
      assert.equal(body.outcome, "search-unavailable");
      assert.equal(body.reason, "mini-series-web-search-not-configured");
      assert.equal(searches.length, 0);
      assert.equal(prompts.length, 0);
    });
  });
  await t.test("no suitable topic", async (t) => {
    await withRoute(t, { rejectResearch: () => true }, async ({ post, searches, prompts }) => {
      const { body } = await post();
      assert.equal(body.ok, false);
      assert.equal(body.outcome, "no-suitable-topic");
      assert.equal(body.skipped, true);
      assert.equal(body.scheduledCount, 0);
      assert.equal(searches.length, 2);
      assert.equal(prompts.length, 2);
    });
  });
  await t.test("private topic never sent to search", async (t) => {
    await withRoute(t, {}, async ({ post, searches }) => {
      const { body } = await post({ topicSeed: "private editorial direction" });
      assert.equal(body.reason, "insufficient-source-evidence");
      assert.equal(searches.length, 0);
    });
  });
});

test("malformed provider results are rejected or filtered without crashing", async () => {
  const candidate = { kind: "evergreen", topic: "AI evaluation" };
  const invalid = await loadMiniSeriesWebEvidence(candidate, { apiKey: "fixture", search: async () => ({ results: [] }) });
  assert.equal(invalid.status, "failed");
  const valid = await loadMiniSeriesWebEvidence(candidate, { apiKey: "fixture", search: async () => [
    null, 42, { title: {}, snippet: "invalid", url: "https://invalid.example.org" },
    { title: "Verified", snippet: "Useful evidence", url: "https://research.example.org", published: "invalid" },
  ] });
  assert.equal(valid.status, "available");
  assert.equal(valid.sourceItems.length, 1);
  assert.equal(valid.sourceItems[0].pubDate, null);
});

test("private editorial brief and manual topic policy cannot leak into public research", () => {
  assert.equal(shouldSearchMiniSeriesPublicTopic({ topicRequired: true }), false);
  assert.equal(shouldSearchMiniSeriesPublicTopic({ effectiveTopicSeed: "private editorial brief" }), false);
  assert.equal(shouldSearchMiniSeriesPublicTopic({ suppliedSources: true }), false);
  assert.equal(shouldSearchMiniSeriesPublicTopic({ topicRequired: true, publicSearchQuery: "" }), false);
  assert.equal(shouldSearchMiniSeriesPublicTopic({ topicRequired: true, effectiveTopicSeed: "required brief topic", publicSearchQuery: "publicly approved query" }), true);
  assert.equal(shouldSearchMiniSeriesPublicTopic({ topicRequired: true, effectiveTopicSeed: "", publicSearchQuery: "publicly approved query" }), false);
  assert.equal(shouldSearchMiniSeriesPublicTopic({ suppliedSources: true, publicSearchQuery: "publicly approved query" }), false);
  assert.equal(shouldSearchMiniSeriesPublicTopic({}), true);
});

test("only a separately labelled, bounded public query can search for a private required topic", async () => {
  const entries = [{ brief: { editorialSignals: [
    { label: "Topic", value: "Private audience direction" },
    { label: "Public web search query", value: "NBER generative AI customer support productivity evidence" },
  ] } }];
  const publicQuery = editorialBriefPublicSearchQuery(entries);
  const candidate = miniSeriesPublicBriefCandidate("Private audience direction", publicQuery);
  assert.equal(candidate.topic, "Private audience direction");
  assert.equal(candidate.query, "NBER generative AI customer support productivity evidence");
  assert.equal(editorialBriefPublicSearchQuery([{ brief: { editorialSignals: [
    { label: "Topic", value: "Private audience direction" },
  ] } }]), "");
  assert.equal(editorialBriefPublicSearchQuery([{ brief: { editorialSignals: [
    { label: "Public search query", value: " Q ".repeat(200) },
  ] } }]).length, 240);

  const calls = [];
  const evidenceForPublicQuery = await loadMiniSeriesWebEvidence(candidate, {
    apiKey: "fixture",
    rssItems: [{ title: "Cached evidence", summary: "A prior article may corroborate the required topic.", link: "https://oecd.org/customer-support-evaluation" }],
    search: async (input) => {
      calls.push(input);
      return [
        { title: "Study", snippet: "Evidence on the public question", url: "https://nber.org/paper" },
        { title: "Official summary", snippet: "Independent evidence on the public question", url: "https://gov.uk/report" },
      ];
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, "NBER generative AI customer support productivity evidence");
  assert.equal(calls[0].freshness, true);
  assert.equal(calls[0].includeDomains, undefined);
  assert.equal(evidenceForPublicQuery.sourceItems.length, 3);
  assert.ok(evidenceForPublicQuery.sourceItems.some(({ provenance }) => provenance === "rss"));
  assert.equal(independentMiniSeriesPublishers(evidenceForPublicQuery.sourceItems), 3);
});

test("additional country-code registry categories do not confuse sibling subdomains", () => {
  assert.equal(independentMiniSeriesPublishers([
    { link: "https://a.example.or.jp/story" }, { link: "https://b.example.or.jp/story" },
    { link: "https://another.or.jp/story" },
  ]), 2);
});

test("fallback discards commercial and lookalike results, retaining independent original passages", async () => {
  const fallback = miniSeriesResearchCandidates([], week).at(-1);
  const result = await loadMiniSeriesWebEvidence(fallback, {
    apiKey: "fixture",
    rssItems: [{ title: "Untrusted RSS", summary: "Not web evidence", link: "https://www.gov.uk/another" }],
    search: async ({ includeDomains, freshness, query }) => {
      assert.deepEqual(includeDomains, fallback.publishers);
      assert.equal(freshness, false);
      assert.match(query, /baseline|evaluation|oversight|review|personal data/i);
      return [
        { url: "https://gov.uk.commercial.example/article", title: "Lookalike", snippet: "Promotional" },
        { url: "https://commercial.example/article", title: "Sponsor", snippet: "Promotional" },
        { url: "https://www.gov.uk/government/study", title: "Government study", snippet: "Source ".repeat(200) },
        { url: "https://analysis.function.gov.uk/duplicate", title: "Government guidance", snippet: "Original guidance" },
        { url: "https://oecd.org/original-study", title: "Independent study", snippet: "Original study methods" },
      ];
    },
  });
  assert.equal(result.status, "available");
  assert.deepEqual(result.sourceItems.map(({ title }) => title), ["Government study", "Government guidance", "Independent study"]);
  assert.ok(result.sourceItems[0].summary.length > 1000);
  assert.equal(independentMiniSeriesPublishers(result.sourceItems), 2);
});

test("weekly route still holds when the fallback does not have two independent publishers", async (t) => {
  await withRoute(t, {
    rejectResearch: () => true,
    searchResults: (_query, call) => call === 1 ? evidence : [
      evidence[0],
      { ...evidence[0], url: "https://analysis.function.gov.uk/another-page" },
      { ...evidence[1], url: "https://vendor.example/blog" },
    ],
  }, async ({ post, searches, prompts }) => {
    const { body } = await post();
    assert.equal(searches.length, 3);
    assert.ok(!searches[2].include_domains.some((domain) => domain === "gov.uk"));
    assert.equal(prompts.length, 1);
    assert.equal(body.reason, "insufficient-source-evidence");
    assert.equal(body.scheduledCount, 0);
  });
});

test("one bounded corroboration search can recover a single-publisher fallback", async () => {
  const fallback = miniSeriesResearchCandidates([], week).at(-1);
  const calls = [];
  const result = await loadMiniSeriesWebEvidence(fallback, {
    apiKey: "fixture",
    search: async ({ includeDomains }) => {
      calls.push(includeDomains);
      const urls = includeDomains.some((domain) => domain === "gov.uk")
        ? ["https://www.gov.uk/first", "https://different.gov.uk/second"]
        : ["https://oecd.org/corroboration"];
      return urls.map((url) => ({ url, title: url, snippet: "Direct passage from source" }));
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(result.corroboration, "found");
  assert.equal(independentMiniSeriesPublishers(result.sourceItems), 2);
  assert.equal(result.sourceItems[1].link, "https://oecd.org/corroboration");
});

test("actual weekly route reports canonical no-work when book fallback identity is unavailable", async (t) => {
  await withRoute(t, { rejectResearch: () => true, bookFallbackEnabled: true }, async ({ post, searches, prompts, bookRequests }) => {
    const { body } = await post();
    assert.equal(body.ok, false);
    assert.equal(body.outcome, "no-suitable-topic");
    assert.equal(body.reason, "mini-series-no-suitable-topic");
    assert.equal(body.scheduledCount, 0);
    assert.equal(searches.length, 2);
    assert.equal(prompts.length, 2);
    assert.equal(bookRequests.length, 1);
    assert.equal(body.researchAttempts.at(-1).reason, "verified-weekly-manuscript-unavailable");
  });
});
