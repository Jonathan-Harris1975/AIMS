import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { intelligenceWindow, iso, DAY, readAudienceTrend, summariseDelivery } from "../services/newsletter/intelligence/audience.js";
import { BENCHMARKS, collectBenchmarks, summariseBenchmark } from "../services/newsletter/intelligence/benchmarks.js";
import { ENGAGEMENT_KEY, INPUT_BUCKET, normaliseEngagement } from "../services/newsletter/intelligence/engagement.js";
import { collectNewsletterIntelligence, renderNewsletterIntelligence } from "../services/newsletter/intelligence/index.js";
import { editorialModelSourceReport } from "../audits/utils/contentMasterCouncil.js";
import { evidenceChunks } from "../audits/utils/stagedAuditReview.js";

const window = intelligenceWindow(new Date("2026-12-18T12:00:00.000Z"));
const own = (id = "aims-issue-1", date = window.end - 8 * DAY) => ({ issueId: "private-" + id, metadata: { subject: "AI skills for workplace teams" },
  campaign: { campaignId: id, listId: "ai-edge", sentAt: iso(date) } });
const receipt = (campaignId = "aims-issue-1") => ({ campaignId, status: "complete", provider: "aims-onecom", sent: 14, failed: 2, reconciliationRequired: 0 });
const feed = (source, rows) => "<?xml version='1.0'?><rss><channel><title>" + source.name + "</title>" + rows.map(([when, title, link]) =>
  "<item><title>" + title + "</title><link>" + link + "</link><pubDate>" + new Date(when).toUTCString() +
  "</pubDate><description>Do not retain this third-party text.</description></item>").join("") + "</channel></rss>";
const benchmark = BENCHMARKS[0];
const link = suffix => "https://tldr.tech/ai/2026-12-" + suffix;
const goodFeed = () => feed(benchmark, [[window.start - DAY, "Models", link("01")], [window.end - DAY, "AI policy and workplace", link("17")]]);
const blank = () => ({ records: 0, current_confirmed: 0, current_withdrawn: 0, prior_confirmed: 0, prior_withdrawn: 0 });
const payload = () => ({
  schemaVersion: "aims-newsletter-engagement/v1", publication: "ai-edge", source: "owner-authorised-first-party-export",
  start: iso(window.start), end: iso(window.end - DAY), capturedAt: iso(window.end - DAY / 2),
  sectionClicks: [{ campaignId: "aims-issue-1", section: "big_three", measuredRecipients: 40, humanUniqueClickers: 7 }],
  confirmedSignups: [{ source: "website", verifiedConfirmations: 6 }, { source: "social", verifiedConfirmations: 2 }],
});

test("an actual SQLite read aggregates adjacent exact half-open windows and keeps publication isolated", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE newsletter_consent_events(publication_id TEXT,purpose TEXT,event_type TEXT,occurred_at TEXT)");
  const ins = db.prepare("INSERT INTO newsletter_consent_events VALUES(?,?,?,?)");
  const add = (n, date, event, pub = "ai-edge") => {
    for (let i = 0; i < n; i++) ins.run(pub, "email_newsletter", event, iso(date));
  };
  add(6, window.start, "consent_confirmed");
  add(5, window.end - 1, "consent_withdrawn");
  add(7, window.priorStart, "consent_confirmed");
  add(3, window.start - 1, "consent_withdrawn");
  add(6, window.start, "consent_requested");
  add(8, window.start, "consent_confirmed", "wrong");
  add(6, window.end, "consent_confirmed");
  add(6, window.priorStart - 1, "consent_confirmed");
  const result = await readAudienceTrend(window, { d1: { query: async (sql, args) => ({ results: [db.prepare(sql).get(...args)] }) } });
  assert.equal(result.status, "observed");
  assert.deepEqual(result.current, { confirmed: 6, withdrawn: 5, net: 1 });
  assert.deepEqual(result.previous, { confirmed: 7, withdrawn: null, net: null });
  assert.equal(result.changeInNet, null);
  db.close();
});

test("zero needs a valid read, malformed or capped audience evidence never becomes zero", async () => {
  const run = row => readAudienceTrend(window, { d1: { query: async () => ({ results: [row] }) } });
  assert.equal((await run(blank())).current.confirmed, 0);
  assert.equal((await run({ ...blank(), records: 1 })).status, "unavailable");
  assert.equal((await run({ ...blank(), records: 25_001, current_confirmed: 25_001 })).status, "partial");
  assert.equal((await readAudienceTrend(window, { d1: { query: async () => { throw Error("private"); } } })).reason, "consent_events_unavailable");
});

test("delivery reports verified SMTP counts only, deduplicates and withholds small counts", () => {
  const end = own("aims-end", window.end);
  const valid = summariseDelivery([own(), end], { status: "complete", items: [receipt(), receipt("aims-end")] }, window);
  assert.equal(valid.status, "observed");
  assert.equal(valid.windows[3].smtpAccepted, 14);
  assert.equal(valid.windows[3].failed, null);
  assert.equal(valid.windows[0].smtpAccepted, null);
  assert.equal(valid.inboxPlacement, null);
  assert.equal(summariseDelivery([own(), own()], { status: "complete", items: [receipt()] }, window).observedCampaigns, 0);
  assert.equal(summariseDelivery([own()], { status: "complete", items: [{ ...receipt(), sent: 0, failed: 0 }] }, window).status, "unavailable");
  assert.equal(summariseDelivery([own()], { status: "complete", items: [{ ...receipt(), provider: "different" }] }, window).status, "unavailable");
});

test("public metadata validates identity and dates, projects headline counts, rejects DTD and conflicting rows", () => {
  const measured = summariseBenchmark(goodFeed(), benchmark, window);
  assert.equal(measured.status, "observed");
  assert.equal(measured.observedIssues, 1);
  assert.equal(measured.topics.workplace_practice, 1);
  assert.doesNotMatch(JSON.stringify(measured), /third-party text|AI policy and workplace/);
  assert.equal(summariseBenchmark(goodFeed().replace("TLDR AI", "Someone else"), benchmark, window).status, "invalid");
  assert.equal(summariseBenchmark("<!DOCTYPE rss>" + goodFeed(), benchmark, window).status, "invalid");
  assert.equal(summariseBenchmark(feed(benchmark, [[window.end - DAY, "Two", link("17")], [window.end - DAY, "One", link("17")]]),
    benchmark, window).status, "invalid");
  assert.equal(summariseBenchmark(feed(benchmark, [[window.start - DAY, "Old", link("01")]]), benchmark, window).observedIssues, null);
});

test("collector only uses two fixed metadata requests, refuses redirects and keeps Import AI as reference", async () => {
  const calls = [];
  const result = await collectBenchmarks(window, async (url, options) => {
    calls.push({ url, options });
    return url === benchmark.metadata ? new Response(goodFeed()) : new Response("", { status: 302 });
  });
  assert.deepEqual(calls.map(row => row.url), BENCHMARKS.slice(0, 2).map(b => b.metadata));
  assert.ok(calls.every(row => row.options.redirect === "error"));
  assert.deepEqual(result.map(r => r.status), ["observed", "unavailable", "reference_only"]);
});

test("engagement imports require provenance, exact newsletter campaign, privacy floor and scoped dates", () => {
  const input = payload();
  const result = normaliseEngagement(input, window, [own()]);
  assert.equal(result.status, "sample");
  assert.equal(result.clicks[0].clickPercent, 17.5);
  assert.equal(result.signups[1].confirmed, null);
  assert.doesNotMatch(JSON.stringify(result), /aims-issue-1|private-/);
  for (const changed of [{ ...input, publication: "wrong" }, { ...input, source: "guessed" },
    { ...input, start: iso(window.start - 1) }, { ...input, capturedAt: iso(window.end + DAY) },
    { ...input, sectionClicks: [input.sectionClicks[0], input.sectionClicks[0]] },
    { ...input, sectionClicks: [{ ...input.sectionClicks[0], campaignId: "unmatched" }] },
    { ...input, confirmedSignups: [{ source: "website", verifiedConfirmations: 6, address: "private" }] }]) {
    assert.equal(normaliseEngagement(changed, window, [own()]).status, "unavailable");
  }
  input.sectionClicks[0].measuredRecipients = 8;
  assert.equal(normaliseEngagement(input, window, [own()]).clicks[0].clickPercent, null);
});

test("complete reporting is advisory, uses only private fixed import, and leaves model evidence byte-identical", async () => {
  let selected;
  const evidence = await collectNewsletterIntelligence({ publication: "ai-edge", now: window.end, issues: [own()],
    campaignPerformance: { status: "complete", items: [receipt()] },
    d1: { query: async () => ({ results: [blank()] }) }, fetcher: async () => { throw Error("offline"); },
    read: async (...args) => { selected = args; return Buffer.from(JSON.stringify(payload())); } });
  assert.deepEqual(selected, [INPUT_BUCKET, ENGAGEMENT_KEY, { maxBytes: 65536 }]);
  assert.equal(evidence.own.topics.workplace_practice, 1);
  assert.equal(evidence.delivery.status, "observed");
  assert.match(renderNewsletterIntelligence(evidence), /SMTP acceptance is not inbox placement/);
  assert.doesNotMatch(renderNewsletterIntelligence(evidence), /private-aims|aims-issue-1/);
  const original = { profiles: [{ profileId: "ai-edge", qa: { issueCount: 1 } }] };
  const enriched = { profiles: [{ ...original.profiles[0], intelligence: evidence }] };
  assert.deepEqual(evidenceChunks({ newsletter: editorialModelSourceReport(enriched) }), evidenceChunks({ newsletter: original }));
  assert.equal(await collectNewsletterIntelligence({ publication: "other" }), null);
});
