import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";

const ORIGINAL_ENV = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    process.env[key] = value;
  }
}

test.afterEach(() => restoreEnv());

test("R2 shared client resolves audits as a private bucket alias", async () => {
  process.env.R2_BUCKET_AUDITS = "audits";
  process.env.R2_ACCESS_KEY_ID = "test";
  process.env.R2_SECRET_ACCESS_KEY = "test";
  process.env.R2_ENDPOINT = "https://r2.example.test";

  const mod = await import(`../services/shared/utils/r2-client.js?r2-audits=${Date.now()}`);
  assert.equal(mod.ensureBucketKey("audits"), "audits");
  assert.equal(mod.buildR2Reference("audits", "audits/on-brand/latest.json"), "r2://audits/audits/on-brand/latest.json");
  assert.throws(() => mod.buildPublicUrl("audits", "audits/on-brand/latest.json"), /no public URL configured/i);
});

test("audit publisher is configured for the audits bucket, not brand-assets", async () => {
  process.env.R2_BUCKET_AUDITS = "audits";
  const mod = await import(`../audits/utils/publishAuditArtifacts.js?publish-config=${Date.now()}`);
  assert.equal(mod.getAuditPublishConfig().bucketAlias, "audits");
  assert.equal(mod.getAuditPublishConfig().bucketEnv, "R2_BUCKET_AUDITS");
  assert.equal(mod.getAuditPublishConfig().publicBaseEnv, null);
  assert.equal(mod.getAuditPublishConfig().publicBaseUrl, null);
  assert.equal(mod.getAuditPublishConfig().accessMode, "private-r2");
  assert.equal(mod.getAuditPublishConfig().storageUri, "r2://audits");
});

test("on-brand deterministic preflight catches key brand defects", async () => {
  const { __testing } = await import(`../audits/utils/onBrandEvidence.js?preflight=${Date.now()}`);
  const longSentence = Array.from({ length: 42 }, (_, index) => `word${index}`).join(" ") + ".";
  const findings = __testing.runDeterministicPreflight({
    zernioBlogSocial: {
      items: [
        {
          title: "Title: AI changes everything",
          content: "In a significant development, teams can optimize the rapidly evolving landscape. Note: draft copy.",
          firstComment: "",
        },
      ],
    },
    rss: {
      items: [
        {
          title: "Why AI governance needs adults",
          summary: "This groundbreaking update includes <b>HTML</b> and Read on Jonathan-Harris RSS Feed.",
          validationFindings: [],
        },
      ],
    },
    podcastTranscripts: {
      items: [
        {
          title: "Transcript",
          textExcerpt: longSentence,
        },
      ],
    },
  });

  const types = findings.map((item) => item.issueType);
  assert.ok(types.includes("banned title prefix"));
  assert.ok(types.includes("formulaic headline start"));
  assert.ok(types.includes("metadata leak"));
  assert.ok(types.includes("overlong podcast sentence"));
  assert.ok(types.includes("RSS wrapper CTA leakage"));
});

test("on-brand report normalisation preserves contract and merges deterministic defects", async () => {
  const { __testing } = await import(`../audits/utils/onBrandAudit.js?normalise=${Date.now()}`);
  const evidence = {
    metadata: {
      sessionId: "brand-test",
      windowStart: "2026-05-01T00:00:00.000Z",
      windowEnd: "2026-05-05T00:00:00.000Z",
      lookbackDays: 4,
      blockedSources: [],
      partialSources: [{ sourceType: "zernio_blog_social", limitations: ["scheduled only"] }],
    },
    zernioBlogSocial: { sourceType: "zernio_blog_social", status: "partial", items: [{}], evidenceMethod: "scheduled posts", limitations: ["scheduled only"] },
    podcastTranscripts: { sourceType: "podcast_transcript", status: "blocked", items: [], evidenceMethod: "R2", limitations: ["missing bucket"] },
    rss: { sourceType: "rss_feed", status: "complete", items: [{ title: "Clean title" }], evidenceMethod: "feed.json", limitations: [] },
    deterministicPreflight: [
      {
        issueId: "OB-001",
        severity: "high",
        confidence: "confirmed",
        sourceType: "rss_feed",
        itemTitleOrId: "Title: Bad",
        issueType: "banned title prefix",
        exactEvidence: "Title: Bad",
        whyItIsOffBrand: "Prefix.",
        violatedRule: "No prefixes.",
        rootCauseLevel: "content",
        exactRemediation: "For future RSS output, remove prefix.",
        verificationMethod: "Generate fresh output and rerun audit.",
      },
    ],
  };

  const report = __testing.normaliseOnBrandReport({ scorecard: { overallBrandFit: 88 } }, evidence);
  assert.equal(report.auditCompletionState, "Partial");
  assert.equal(report.sessionId, "brand-test");
  assert.equal(report.scorecard.overallBrandFit, 88);
  assert.equal(report.confirmedDefectsLedger.length, 1);
  assert.equal(report.sourceCoverage.length, 3);
});

test("/audits/on-brand/health returns ok and audit routes mount cleanly", async () => {
  const { default: router } = await import(`../audits/routes/index.js?onbrand-route=${Date.now()}`);
  const app = express();
  app.use(express.json());
  app.use("/audits", router);

  const response = await request(app).get("/audits/on-brand/health").expect(200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.auditType, "on-brand");
});

test("Zernio client fetches historic published posts with pagination and date filtering", async () => {
  process.env.ZERNIO_META_API_KEY = "test-key";
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const parsed = new URL(String(url));
    calls.push({
      pathname: parsed.pathname,
      page: parsed.searchParams.get("page"),
      authorization: init?.headers?.Authorization,
    });
    const page = Number(parsed.searchParams.get("page") || 1);
    const rows = page === 1
      ? Array.from({ length: 50 }, (_, index) => ({ content: `Post ${index}`, status: "published", publishedAt: "2026-05-04T10:00:00.000Z", postId: `A${index}` }))
      : [
          { content: "Older post", status: "published", publishedAt: "2026-04-01T10:00:00.000Z", postId: "OLD" },
          { content: "Recent post", status: "published", publishedAt: "2026-05-03T10:00:00.000Z", postId: "NEW" },
        ];
    return new Response(JSON.stringify({ posts: rows }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const { fetchPublishedPostsHistory } = await import(`../services/zernio/utils/zernioClient.js?published-history=${Date.now()}`);
    const result = await fetchPublishedPostsHistory({
      maxPages: 2,
      windowStart: new Date("2026-05-01T00:00:00.000Z"),
      windowEnd: new Date("2026-05-05T00:00:00.000Z"),
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].pathname, "/api/v1/analytics");
    assert.equal(calls[0].page, "1");
    assert.equal(calls[1].page, "2");
    assert.equal(calls[0].authorization, "Bearer test-key");
    assert.equal(result.rawCount, 52);
    assert.equal(result.data.some((row) => row.postId === "OLD"), true);
    assert.equal(result.data.some((row) => row.postId === "NEW"), true);
  } finally {
    global.fetch = originalFetch;
  }
});

test("transcript discovery ranks latest html or txt object per session", async () => {
  const { __testing } = await import(`../audits/utils/onBrandEvidence.js?transcript-rank=${Date.now()}`);
  const ranked = __testing.normaliseTranscriptObjects([
    { key: "episode-a.txt", lastModified: "2026-05-01T09:00:00.000Z", size: 100 },
    { key: "episode-a.html", lastModified: "2026-05-01T10:00:00.000Z", size: 200 },
    { key: "episode-b.txt", lastModified: "2026-05-02T08:00:00.000Z", size: 100 },
    { key: "notes/readme.md", lastModified: "2026-05-05T08:00:00.000Z", size: 10 },
  ]);

  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].key, "episode-b.txt");
  assert.equal(ranked[1].key, "episode-a.html");
  assert.equal(ranked[1].extension, "html");
});

test("transcript HTML extraction keeps audit evidence out of navigation chrome", async () => {
  const { __testing } = await import(`../audits/utils/onBrandEvidence.js?html-extract=${Date.now()}`);
  const html = `<!doctype html><html><body>
    <header>Jonathan Harris Home eBooks Podcast Newsletter Topics About Resources Blog Glossary Topics Comparisons Contact Browse Books</header>
    <main><section class="transcript-text">
      <h2 class="transcript-heading">Full Episode Transcript</h2>
      <p class="transcript-para">First real spoken paragraph. It contains the actual podcast copy.</p>
      <p class="transcript-para">Second real spoken paragraph with no site navigation.</p>
    </section></main>
    <footer>Browse transcript archive</footer>
  </body></html>`;

  const text = __testing.extractTranscriptText(html, { isHtml: true });
  assert.match(text, /First real spoken paragraph/);
  assert.match(text, /Second real spoken paragraph/);
  assert.doesNotMatch(text, /Jonathan Harris Home eBooks/);
  assert.doesNotMatch(text, /Full Episode Transcript/);
});

test("dry-run report normalisation derives useful source sections and remediation", async () => {
  const { __testing } = await import(`../audits/utils/onBrandAudit.js?derive-report=${Date.now()}`);
  const evidence = {
    metadata: {
      sessionId: "dry-report-test",
      windowStart: "2026-05-01T00:00:00.000Z",
      windowEnd: "2026-05-05T00:00:00.000Z",
      lookbackDays: 4,
      blockedSources: [],
      partialSources: [],
    },
    zernioBlogSocial: {
      sourceType: "zernio_blog_social",
      status: "complete",
      items: [{ title: "Published post" }],
      evidenceMethod: "Zernio analytics endpoint paginated historic scan",
      limitations: [],
    },
    podcastTranscripts: {
      sourceType: "podcast_transcript",
      status: "complete",
      items: [{ title: "Transcript" }],
      evidenceMethod: "R2 transcript bucket object scan, transcript-body extraction for HTML",
      limitations: [],
    },
    rss: {
      sourceType: "rss_feed",
      status: "complete",
      items: [{ title: "RSS item" }],
      evidenceMethod: "R2 rss/feed.json",
      limitations: [],
    },
    deterministicPreflight: [
      {
        issueId: "OB-001",
        severity: "high",
        confidence: "confirmed",
        sourceType: "rss_feed",
        itemTitleOrId: "RSS item",
        issueType: "existing RSS validator finding",
        exactEvidence: "Summary contains banned filler",
        whyItIsOffBrand: "The validator caught filler.",
        violatedRule: "RSS prompt and feedGenerator publication rules.",
        rootCauseLevel: "validator",
        exactRemediation: "For future RSS output, tighten the RSS rewrite retry path.",
        verificationMethod: "Generate fresh output and rerun audit.",
      },
    ],
  };

  const report = __testing.normaliseOnBrandReport({}, evidence, { rawModelError: "dryRun=true" });
  assert.equal(report.zernioBlogSocialFindings.postPatternAnalysis.includes("Zernio analytics endpoint"), true);
  assert.equal(report.rssFindings.defects.length, 1);
  assert.ok(report.confirmedStrengths.length >= 3);
  assert.ok(report.rankedRemediationPlan.length >= 1);
  assert.match(report.executiveVerdict.bluntAssessment, /future/i);
  assert.match(report.rankedRemediationPlan[0].whyThisComesFirst, /future generated output|future-output/i);
});


test("on-brand report HTML frames findings as future QA guardrails", async () => {
  const { renderOnBrandReportHtml } = await import(`../audits/utils/onBrandReportHtml.js?future-html=${Date.now()}`);
  const html = renderOnBrandReportHtml({
    sessionId: "future-report",
    generatedAt: "2026-05-05T00:00:00.000Z",
    window: { start: "2026-05-01T00:00:00.000Z", end: "2026-05-05T00:00:00.000Z" },
    executiveVerdict: { status: "Mostly on-brand", summary: "QA calibration", bluntAssessment: "Use evidence for future output." },
    scorecard: {},
    sourceCoverage: [],
    confirmedDefectsLedger: [
      {
        issueId: "OB-001",
        severity: "medium",
        sourceType: "rss_feed",
        confidence: "confirmed",
        issueType: "future wording risk",
        itemTitleOrId: "RSS item",
        exactEvidence: "the future of",
        whyItIsOffBrand: "Filler",
        violatedRule: "No filler",
        exactRemediation: "For future RSS output, cut the filler.",
        verificationMethod: "Generate fresh RSS output and rerun the audit.",
      },
    ],
  });

  assert.match(html, /How to use this QA report/);
  assert.match(html, /future social posts, podcast transcript layouts, spoken-copy passes, and RSS feed wording/);
  assert.match(html, /Future QA findings ledger/);
  assert.match(html, /Future guardrail/);
  assert.match(html, /Ranked future QA refinement plan/);
});

test("podcast website report lane produces RAMS-readable source-owner findings without static repo patches", async () => {
  const { __podcastWebsiteReportsTestHooks } = await import(`../audits/utils/podcastWebsiteReports.js?podcast-report=${Date.now()}`);
  const findings = __podcastWebsiteReportsTestHooks.buildEpisodeFindings({
    status: "complete",
    evidenceMethod: "fixture podcast RSS",
    limitations: [],
    items: [
      {
        title: "Fixture episode",
        guid: "TT-2026-06-01",
        link: "",
        enclosureUrl: "https://audio.example/episode.mp3",
        transcriptUrl: "",
        description: "Short.",
      },
    ],
  });

  assert.ok(findings.length >= 2);
  assert.ok(findings.every((finding) => finding.sourceOwner === "aims_r2_podcast"));
  assert.ok(findings.every((finding) => Array.isArray(finding.affectedPaths) && finding.affectedPaths.length === 0));
  assert.ok(findings.every((finding) => finding.ramsPolicy?.codePatchAllowed === false));
});

test("podcast audit reads the canonical published R2 feed and falls back to the public feed", async () => {
  const { __podcastWebsiteReportsTestHooks: hooks } = await import("../audits/utils/podcastWebsiteReports.js");
  const xml = "<rss><channel><item><title>Fixture episode</title></item></channel></rss>";
  const requests = [];
  const r2 = {
    getObjectAsText: async (...args) => { requests.push(args); return xml; },
    buildPublicUrl: (_alias, key) => `https://podcast-rss-feeds.jonathan-harris.online/${key}`,
  };
  const fromR2 = await hooks.readPodcastRssXml({ r2, configuredUrl: "" });
  assert.deepEqual(requests, [["podcastRss", "turing-torch.xml"]]);
  assert.equal(fromR2.xml, xml);
  assert.match(fromR2.method, /turing-torch\.xml/);
  assert.deepEqual(fromR2.attempts, []);

  const originalFetch = globalThis.fetch;
  const fetchedUrls = [];
  try {
    globalThis.fetch = async (url) => {
      fetchedUrls.push(String(url));
      return { ok: true, text: async () => xml };
    };
    const unavailableR2 = { getObjectAsText: async () => { throw new Error("R2 unavailable"); } };
    const publicFallback = await hooks.readPodcastRssXml({ r2: unavailableR2, configuredUrl: "" });
    assert.equal(publicFallback.xml, xml);
    assert.equal(publicFallback.method, "public podcast RSS fetch");
    assert.equal(publicFallback.attempts.length, 1);
    assert.deepEqual(fetchedUrls, ["https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml"]);

    const configuredFallback = await hooks.readPodcastRssXml({
      r2: unavailableR2, configuredUrl: "https://custom.example.test/podcasts/",
    });
    assert.equal(configuredFallback.feedUrl, "https://custom.example.test/podcasts/turing-torch.xml");
    assert.equal(fetchedUrls.at(-1), configuredFallback.feedUrl);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(hooks.resolvePodcastRssFeedUrl(""), "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml");
  assert.equal(hooks.resolvePodcastRssFeedUrl("https://custom.example.test/podcasts/"), "https://custom.example.test/podcasts/turing-torch.xml");
  assert.equal(hooks.resolvePodcastRssFeedUrl("https://custom.example.test/custom.xml"), "https://custom.example.test/custom.xml");
});

test("/audits/podcast-website/health mounts the separate podcast and transcript report lane", async () => {
  const { default: router } = await import(`../audits/routes/index.js?podcast-report-route=${Date.now()}`);
  const app = express();
  app.use(express.json());
  app.use("/audits", router);

  const response = await request(app).get("/audits/podcast-website/health").expect(200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.auditType, "podcast-website");
  assert.deepEqual(response.body.outputAuditTypes, ["podcast-episode", "podcast-transcript"]);
});

test("AIMS applies selected SEO/GEO skills as deterministic report lenses", async () => {
  const { AIMS_AUDIT_SKILL_LENSES, buildSkillLensSummary } = await import(`../audits/utils/seoGeoSkillLenses.js?skill-lenses=${Date.now()}`);
  const names = AIMS_AUDIT_SKILL_LENSES.map((lens) => lens.name);
  for (const expected of [
    "content-quality-auditor",
    "geo-content-optimizer",
    "schema-markup-generator",
    "entity-optimizer",
    "internal-linking-optimizer",
    "on-page-seo-auditor",
    "technical-seo-checker",
    "meta-tags-optimizer",
    "content-refresher",
    "performance-reporter",
  ]) {
    assert.ok(names.includes(expected), `${expected} should be registered as an AIMS audit lens`);
  }

  const summary = buildSkillLensSummary({
    reportKind: "podcast-transcript",
    evidence: {
      sourceType: "podcast_transcript",
      status: "complete",
      items: [{
        sourceFormat: "html",
        date: "2026-06-01T00:00:00.000Z",
        htmlFeatureFlags: {
          hasAeoSummaryBlock: false,
          hasCanonicalLink: false,
          hasFaqJsonLd: false,
          hasPodcastEpisodeJsonLd: false,
          hasInternalLink: false,
        },
      }],
    },
  });

  assert.equal(summary.mode.includes("deterministic/report-first"), true);
  assert.equal(summary.measuredSignals.itemsInspected, 1);
  assert.equal(summary.safetyPolicy.historicContentRewriteAllowed, false);
});

test("podcast transcript skill lenses create source-owner gated findings", async () => {
  const { __podcastWebsiteReportsTestHooks } = await import(`../audits/utils/podcastWebsiteReports.js?skill-findings=${Date.now()}`);
  const findings = __podcastWebsiteReportsTestHooks.buildTranscriptSkillLensFindings({
    status: "complete",
    items: [{
      title: "Fixture transcript",
      sessionId: "fixture-transcript",
      sourceFormat: "html",
      textExcerpt: "Short transcript body about AI.",
      textCharCount: 120,
      date: "2026-06-01T00:00:00.000Z",
      htmlFeatureFlags: {
        hasAeoSummaryBlock: false,
        hasFullTranscriptAnchor: false,
        hasFaqJsonLd: false,
        hasPodcastEpisodeJsonLd: false,
        hasCanonicalLink: false,
        hasMetaDescription: false,
        hasRelatedBookLink: false,
        hasTopicLink: false,
      },
    }],
  }, __podcastWebsiteReportsTestHooks.makeFinding);

  assert.ok(findings.length >= 6);
  assert.ok(findings.some((finding) => /GEO lens/.test(finding.title)));
  assert.ok(findings.some((finding) => /Schema lens/.test(finding.title)));
  assert.ok(findings.some((finding) => /Internal linking lens/.test(finding.title)));
  assert.ok(findings.every((finding) => finding.sourceOwner === "podcast_transcript_pipeline"));
  assert.ok(findings.every((finding) => finding.ramsPolicy?.codePatchAllowed === false));
});

test('on-brand fallback stays partial and missing editorial scores remain unscored', async () => {
  const {__testing}=await import('../audits/utils/onBrandAudit.js');
  const {renderOnBrandReportHtml}=await import('../audits/utils/onBrandReportHtml.js');
  const result=__testing.normaliseOnBrandReport({auditCompletionState:'Complete',scorecard:{}},{metadata:{},deterministicPreflight:[]});
  assert.equal(result.auditCompletionState,'Partial');
  assert.ok(Object.values(result.scorecard).every(value=>value===null));
  assert.match(renderOnBrandReportHtml(result),/Unscored/);
});

test('monthly on-brand schema repair repeats only the unfinished section', async () => {
  const {runMonthlyBrandSections}=await import('../audits/utils/onBrandAudit.js');
  const calls=[];
  let broken=false;
  const result=await runMonthlyBrandSections({sessionId:'test',messages:[{content:'system'},{content:'evidence'}],evidence:{metadata:{}}},async(_route,options)=>{
    calls.push(options.section);
    assert.equal(options.maxRetries,0);
    if(options.section.endsWith('defects')&&!broken){broken=true;return '{broken';}
    const keys=options.messages[0].content.match(/Produce ONLY these keys for this call: (.*?)\./)[1].split(', ');
    return JSON.stringify(Object.fromEntries(keys.map(key=>[key,key.endsWith('Defects')?[]:key==='auditCompletionState'?'Complete':{}])));
  });
  assert.deepEqual(calls,['monthly-on-brand-verdict','monthly-on-brand-rss_feed-defects','monthly-on-brand-rss_feed-defects',
    'monthly-on-brand-zernio_blog_social-defects','monthly-on-brand-podcast_transcript-defects','monthly-on-brand-pipeline-defects',
    'monthly-on-brand-channels','monthly-on-brand-guardrails']);
  assert.equal(result.auditCompletionState,'Partial');
});

test('source-split monthly defects retain model findings and every deterministic finding', async () => {
  const {runMonthlyBrandSections}=await import('../audits/utils/onBrandAudit.js');
  const evidence={metadata:{},zernioBlogSocial:{status:'complete',items:[]},podcastTranscripts:{status:'complete',items:[]},rss:{status:'complete',items:[]},
    deterministicPreflight:[{sourceType:'rss_feed',itemTitleOrId:'RSS-1',issueType:'observed prefix',exactEvidence:'Title: Bad'}]};
  const scores=Object.fromEntries(['overallBrandFit','rssBrandFit','zernioBlogSocialBrandFit','podcastTranscriptBrandFit','titleQuality',
    'spokenNaturalness','editorialAuthority','antiHypeControl','implementationReadiness'].map(key=>[key,8]));
  const run=async badShape=>runMonthlyBrandSections({sessionId:'split',messages:[{content:'system'},{content:'evidence'}],evidence},async(_route,options)=>{
    const keys=options.messages[0].content.match(/Produce ONLY these keys for this call: (.*?)\./)[1].split(', ');
    return JSON.stringify(Object.fromEntries(keys.map(key=>[key,
      key==='auditCompletionState'?'Complete':key==='scorecard'?scores:key==='executiveVerdict'?{summary:'Reviewed original observations'}:
      key==='socialDefects'?(badShape?{}:[{sourceType:'zernio_blog_social',itemTitleOrId:'POST-1',issueType:'observed label',exactEvidence:'Unpublished label'}]):
      key.endsWith('Defects')?[]:{}])));
  });
  const complete=await run(false);
  assert.equal(complete.auditCompletionState,'Complete');
  assert.ok(complete.confirmedDefectsLedger.some(row=>row.exactEvidence==='Title: Bad'));
  assert.ok(complete.confirmedDefectsLedger.some(row=>row.exactEvidence==='Unpublished label'));
  const partial=await run(true);
  assert.equal(partial.auditCompletionState,'Partial');
  assert.ok(partial.limitations.some(row=>row.includes('must be an array')));
  assert.ok(partial.confirmedDefectsLedger.some(row=>row.exactEvidence==='Title: Bad'));
});

test('monthly verdict receives a section-only request and recovers one truncated response', async () => {
  const { buildOnBrandAuditMessages } = await import('../audits/utils/onBrandPrompts.js');
  const { runMonthlyBrandSections } = await import('../audits/utils/onBrandAudit.js');
  const evidence = { metadata: {} };
  const messages = buildOnBrandAuditMessages({ evidence, sectioned: true });
  assert.doesNotMatch(messages[1].content, /Required JSON contract|confirmedDefectsLedger/);
  assert.match(messages[1].content, /requested section only/);
  const calls = [];
  await runMonthlyBrandSections({ sessionId: 'test-verdict', evidence, messages }, async (_route, options) => {
    calls.push(options.section);
    if (calls.length === 1) throw Object.assign(new Error('truncated at 8000 tokens'), { code: 'AI_TRUNCATED_COMPLETION' });
    if (calls.length === 2) assert.match(options.messages[0].content, /at most 20 words/);
    const keys = options.messages[0].content.match(/Produce ONLY these keys for this call: (.*?)\./)[1].split(', ');
    return JSON.stringify(Object.fromEntries(keys.map(key => [key, key.endsWith('Defects') ? [] : {}])));
  });
  assert.deepEqual(calls.slice(0, 3), ['monthly-on-brand-verdict', 'monthly-on-brand-verdict-retry-truncated', 'monthly-on-brand-rss_feed-defects']);
});
