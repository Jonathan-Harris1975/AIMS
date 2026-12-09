import test from "node:test";
import assert from "node:assert/strict";
import { tavilySearch, competitorCandidates, discoverBookResearch, searchQueries } from "../services/kdp/researchDiscovery.js";
import { latestAudit, londonWeek, reviewCycle, runResearchTick, validMondayAudit } from "../services/kdp/researchWorker.js";

test("research searches both storefronts and recent topics without treating snippets as verified prices", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: new URL(url), options });
    return { ok: true, json: async () => ({ results: [{ title: "Book", url: "https://www.amazon.com/dp/B012345678?ref=x", content: "$4.99" }] }) };
  };
  const result = await discoverBookResearch({ ebookId: 1, asin: "B099999999", topic: "AI security" }, { apiKey: "test", fetchImpl, now: () => new Date("2026-10-27T12:00:00Z") });
  assert.equal(calls.length, 4);
  assert.equal(JSON.parse(calls[2].options.body).time_range, "month");
  assert.equal(JSON.parse(calls[1].options.body).country, "united kingdom");
  assert.equal(result.competitors.US[0].price, null);
  assert.equal(result.competitors.US[0].verification, "unverified");
  assert.equal(result.competitors.UK.length, 0);
  assert.equal(result.trendSources.US.length, 1);
});

test("competitors exclude own ASIN, duplicates and foreign or deceptive hosts", () => {
  const urls = ["https://www.amazon.com/dp/B012345678", "https://www.amazon.com/dp/B012345678?x=1",
    "https://www.amazon.com/dp/B099999999", "https://amazon.com.evil.test/dp/B011111111", "https://www.amazon.co.uk/dp/B022222222"];
  const found = competitorCandidates(urls.map((url) => ({ url })), "US", "B099999999");
  assert.deepEqual(found.map((x) => x.asin), ["B012345678"]);
});

test("search failure never treats an invalid provider response as success", async () => {
  await assert.rejects(tavilySearch({ query: "test", country: "US", apiKey: "test", fetchImpl: async () => ({ ok: false, status: 429 }) }), /429/);
  await assert.rejects(tavilySearch({ query: "test", country: "US", apiKey: "test", fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }), /invalid response/);
});

test("worker requires a successful audit from this Monday and saves rotating progress", async () => {
  const date = new Date("2026-10-27T12:00:00Z");
  const audit = { ok: true, complete: true, mode: "public", runId: "audit-1", createdAt: "2026-10-26T12:05:00Z", completedAt: "2026-10-26T12:30:00Z" };
  assert.equal(londonWeek(date), "2026-10-26");
  assert.equal(validMondayAudit(audit, date), true);
  assert.equal(validMondayAudit({ ...audit, complete: false }, date), false);
  let saved = null, archived = null;
  const archiveWeeks = [];
  const env = { TAVILY_SEARCH_API: "test", R2_ENDPOINT: "test", R2_ACCESS_KEY_ID: "test", R2_SECRET_ACCESS_KEY: "test", R2_BUCKET_META_SYSTEM: "test", KDP_RESEARCH_BATCH_SIZE: "1" };
  const options = {
    updateTick: async () => ({}), now: () => date, env, getMetadata: async () => null, readState: async () => saved && structuredClone(saved),
    writeState: async (s) => { saved = structuredClone(s); }, archive: async (week, s) => { archiveWeeks.push(week); archived = structuredClone(s); },
    getAudit: async () => audit, getBooks: async () => [{ ebookId: 1, asin: "B012345678" }, { ebookId: 2, asin: "B012345679" }],
    discover: async (book) => ({ ebookId: book.ebookId }), claim: async () => ({ claimed: true, lease: { backend: "r2" } }), release: async () => {},
  };
  assert.equal((await runResearchTick(options)).status, "complete");
  assert.equal(saved.cursor, 1);
  assert.equal(archived.results.length, 1);
  assert.equal((await runResearchTick(options)).status, "already_complete");
  date.setUTCDate(date.getUTCDate() + 7);
  audit.createdAt = "2026-11-02T12:05:00Z";
  audit.completedAt = "2026-11-02T12:30:00Z";
  assert.equal((await runResearchTick(options)).status, "complete");
  assert.equal(saved.cursor, 2);
  assert.deepEqual(archiveWeeks, ["2026-10-26", "2026-11-02"]);
});

test("worker does not advance when the audit or search fails", async () => {
  const date = new Date("2026-10-27T12:00:00Z");
  const env = { TAVILY_SEARCH_API: "test", R2_ENDPOINT: "test", R2_ACCESS_KEY_ID: "test", R2_SECRET_ACCESS_KEY: "test", R2_BUCKET_META_SYSTEM: "test" };
  let saved = null;
  const options = {
    updateTick: async () => ({}), now: () => date, env, getMetadata: async () => null, readState: async () => saved && structuredClone(saved),
    writeState: async (s) => { saved = structuredClone(s); }, archive: async () => {},
    getAudit: async () => null, getBooks: async () => [{ ebookId: 1, asin: "B012345678" }],
    discover: async () => { throw new Error("provider failed"); },
    claim: async () => ({ claimed: true, lease: { backend: "r2" } }), release: async () => {},
  };
  assert.equal((await runResearchTick(options)).status, "monday_audit_unavailable");
  assert.equal(saved, null);
  options.getAudit = async () => ({ ok: true, complete: true, mode: "public", runId: "1", createdAt: "2026-10-26T12:00:00Z", completedAt: "2026-10-26T12:10:00Z" });
  const first = await runResearchTick(options);
  assert.equal(first.status, "pending");
  assert.equal(first.lastTechnicalFailure.stage, "discovery");
  assert.equal(first.technicalRetryScheduled, true);
  assert.equal(saved.cursor, 0);
  assert.equal(saved.pending.length, 1);
  const second = await runResearchTick(options);
  assert.equal(second.status, "complete");
  assert.equal(second.technicalFailures, 1);
  assert.equal(saved.results[0].optimisation.reason, "technical_failure");
  assert.equal(saved.results[0].optimisation.failure.code, "Error");
});

test("monthly quota is persisted before provider calls and prevents the next call", async () => {
  const date = new Date("2026-10-27T12:00:00Z");
  const env = { TAVILY_SEARCH_API: "test", R2_ENDPOINT: "test", R2_ACCESS_KEY_ID: "test", R2_SECRET_ACCESS_KEY: "test",
    R2_BUCKET_META_SYSTEM: "test", KDP_RESEARCH_MONTHLY_SEARCH_LIMIT: "1" };
  let saved = null;
  const options = {
    updateTick: async () => ({}), now: () => date, env, getMetadata: async () => null, readState: async () => saved && structuredClone(saved),
    writeState: async (s) => { saved = structuredClone(s); }, archive: async () => {},
    getAudit: async () => ({ ok: true, complete: true, mode: "public", runId: "1", createdAt: "2026-10-26T12:00:00Z", completedAt: "2026-10-26T12:10:00Z" }),
    getBooks: async () => [{ ebookId: 1, asin: "B012345678" }],
    discover: async (_book, { beforeRequest }) => { await beforeRequest(); await beforeRequest(); },
    claim: async () => ({ claimed: true, lease: { backend: "r2" } }), release: async () => {},
  };
  assert.equal((await runResearchTick(options)).status, "research_monthly_limit");
  assert.equal(saved.requestsReserved, 1);
  assert.equal(saved.pending.length, 1);
  assert.equal(saved.cursor, 0);
  assert.equal(saved.lastTechnicalFailure.code, "research_monthly_limit");
});

test("Amazon blocks disable competitor pricing without starving the metadata research cursor", async () => {
  const date = new Date("2026-10-27T12:00:00Z");
  const env = { TAVILY_SEARCH_API: "test", R2_ENDPOINT: "test", R2_ACCESS_KEY_ID: "test", R2_SECRET_ACCESS_KEY: "test",
    R2_BUCKET_META_SYSTEM: "test" };
  let saved = null, searches = 0, reviews = 0;
  const options = {
    updateTick: async () => ({}), now: () => date, env, getMetadata: async () => ({
      cacheVersion: 3, syncedAt: date.toISOString(),
      books: [{ asin: 'B012345678', titleId: 'A123456789012', format: 'kindle', syncedAt: date.toISOString() }],
      stats: { complete: true, pagesScanned: 1, discoveredRefs: 1, syncedCount: 1, skippedCount: 0 },
    }),
    readState: async () => saved && structuredClone(saved),
    writeState: async (s) => { saved = structuredClone(s); }, archive: async () => {},
    getAudit: async () => ({ ok: true, complete: true, mode: "public", runId: "1", createdAt: "2026-10-26T12:00:00Z", completedAt: "2026-10-26T12:10:00Z" }),
    getBooks: async () => [{ ebookId: 1, asin: "B012345678" }],
    discover: async () => { searches++; return { ebookId: 1 }; },
    captureEvidence: async () => ({ markets: { US: { status: "blocked", listings: [{ asin: "B012345679", price: "$9.99" }] } } }),
    draft: async (_book, research) => {
      reviews++;
      assert.deepEqual(research.competitorEvidence.markets.US.listings, []);
      return { status: "blocked", reason: "insufficient_content_or_dated_sources" };
    },
    claim: async () => ({ claimed: true, lease: { backend: "r2" } }), release: async () => {},
  };
  assert.equal((await runResearchTick(options)).status, "complete");
  assert.equal(saved.cursor, 1);
  assert.equal(saved.results[0].competitorEvidence.markets.US.status, "blocked");
  assert.equal(saved.results[0].optimisation.reason, "insufficient_content_or_dated_sources");
  assert.equal(searches, 1);
  assert.equal(reviews, 1);
});

test("a later signed-in audit does not hide the valid Monday public report", async () => {
  const report = { mode: "public", ok: true, complete: true, runId: "public", createdAt: "2026-10-26T12:00:00Z", completedAt: "2026-10-26T12:10:00Z" };
  const found = await latestAudit(new Date("2026-10-27T12:00:00Z"), {
    readPointer: async () => ({ reportRef: "r2://kdp/audit/reports/2026-10-27/signed.json" }),
    readReport: async (key) => key.endsWith("signed.json") ? { mode: "kdp" } : report,
    listReports: async (_bucket, prefix) => [{ key: `${prefix}public.json` }],
  });
  assert.equal(found.runId, "public");
});

test("four-week cycle", () => {
 assert.equal(reviewCycle(new Date("2026-11-03T12:00:00Z")), "2026-10-26");
 assert.equal(reviewCycle(new Date("2026-11-24T12:00:00Z")), "2026-11-23");
});


test("specific book subject takes priority over a broad catalogue category", () => {
  const queries = searchQueries({ title: "AI and Formula 1: Race strategy", topic: "Transportation" });
  assert.match(queries.US, /AI and Formula 1/);
  assert.match(queries.trendsUK, /Race strategy/);
  assert.doesNotMatch(queries.UK, /Transportation/);
});
