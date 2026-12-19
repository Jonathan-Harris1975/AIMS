import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import supertest from "supertest";
import {
  brandInputKey, brandMonthBounds, brandNativeApprovalKey, brandNativeKey, readBrandIntelligence,
  readOutreachBrandReview, runClosedBrandEvidenceCollection,
} from "../services/brand-intelligence/monthlyEvidence.js";
import { BRAND_NATIVE_STANDING_POLICY_KEY } from "../services/brand-intelligence/standingAuthority.js";
import { BRAND_REVIEW_QUEUE_KEY } from "../services/outreach/intelligence/brandReviewQueue.js";
import outreachRouter from "../services/outreach/routes/index.js";
import { requireAimsBearerAuth } from "../services/shared/middleware/suiteAuth.js";

const month = "2027-01";
const now = Date.parse("2027-02-02T00:00:00.000Z");
const time = n => new Date(n).toISOString();
const day = 86400000;
const clone = structuredClone;
const monthBounds = brandMonthBounds(month);
const candidate = {
  id: "editorial_candidate_1", kind: "editorial", brand: "ai-edge", sourceEvidence: "primary_receipt_1",
  corroboration: "secondary_receipt_1", eligibility: "eligible_for_review", status: "observed",
};
const website = (ym, clicks) => {
  const b = brandMonthBounds(ym);
  return { reportStatus: "complete", websiteUrl: "https://jonathan-harris.online",
    generatedAt: time(b.end + 1500), sourceStages: { digitalGrowth: { measuredEvidence: {
      schemaVersion: "website-measurement-evidence/v1", origin: "https://jonathan-harris.online",
      period: { month: ym, start: time(b.start).slice(0, 10), end: time(b.end - day).slice(0, 10) },
      sources: { searchConsole: { status: "available", provider: "google-search-console", metrics: { clicks, impressions: 10 } } },
    } } } };
};
const manifest = (id, extras = {}) => ({
  date: month + "-21", id, value: { campaignId: "aims-" + id, listId: "ai-edge", status: "dispatched", campaignStatus: "sent",
    provider: "aims-onecom", sentAt: month + "-21T11:00:00.000Z", updatedAt: month + "-21T11:00:00.000Z", ...extras },
});
function reviewed(ym = month) {
  const b = brandMonthBounds(ym);
  return {
    schemaVersion: "aims-brand-intelligence-input/v1", month: ym, periodStart: time(b.start), periodEnd: time(b.end),
    collectedAt: time(b.end + 1000), authorization: { status: "approved", reference: "approved_evidence" },
    outreachReviewApproval: { status: "approved_for_internal_review", reference: "approved_review_only",
      approvedAt: time(b.end + 2000), expiresAt: time(b.end + 20 * day) },
    measurements: [], opportunities: { coverage: "complete", evidenceRef: "operator_reviews", rows: [candidate] },
  };
}
function nativeApproval(ym = month, sources = ["podcast", "newsletter", "social", "website"]) {
  const b = brandMonthBounds(ym);
  return { schemaVersion: "aims-brand-native-collection-approval/v1", month: ym, sources,
    reference: "approved_owned_council_sources", status: "approved", approvedAt: time(b.end + 1000), expiresAt: time(b.end + 10 * day) };
}
const sampleRSS = `<rss xmlns:atom="http://www.w3.org/2005/Atom"><channel><atom:link rel="self" href="https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml"/>
<lastBuildDate>Mon, 01 Feb 2027 12:00:00 GMT</lastBuildDate>
<item><guid>real-episode</guid><pubDate>Thu, 21 Jan 2027 00:00:00 GMT</pubDate>
<enclosure url="https://example.invalid/known.mp3" length="123" type="audio/mpeg"/></item>
<item><guid>real-episode</guid><pubDate>Thu, 21 Jan 2027 00:00:00 GMT</pubDate>
<enclosure url="https://example.invalid/known.mp3" length="123" type="audio/mpeg"/></item>
<item><guid>later-episode</guid><pubDate>Mon, 01 Feb 2027 00:00:00 GMT</pubDate>
<enclosure url="https://example.invalid/later.mp3" length="123" type="audio/mpeg"/></item>
</channel></rss>`;
const socialObservation = {
  destination: "facebook:owned1", providerPostId: "source-post-1", postId: "verified-platform-1", status: "published",
  publishedAt: month + "-02T12:00:00.000Z", observedAt: month + "-03T12:00:00.000Z",
};
const publishing = { schemaVersion: "social-publishing-outcomes/v1", observedAt: time(now),
  slots: [{ provider: "zernio", required: true, publicationOutcome: "onTime", destinations: ["facebook:owned1"],
    providerIds: [{ provider: "zernio", id: "source-post-1", targets: [{ platform: "facebook", accountId: "owned1" }] }],
    receipts: [socialObservation, { ...socialObservation }, { ...socialObservation, providerPostId: "unjoined", postId: "fake" }] }],
};
function storage(initial = {}) {
  const objects = new Map(), writes = [], reads = [];
  let generation = 0;
  function set(k, value) { objects.set(k, { value: clone(value), etag: "v" + (++generation) }); }
  for (const [key, value] of Object.entries(initial)) set(key, value);
  return {
    objects, set, writes, reads,
    async read({ key, withEtag }) {
      reads.push(key);
      if (!objects.has(key)) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return clone(withEtag ? objects.get(key) : objects.get(key).value);
    },
    async write({ key, payload, etag }) {
      writes.push(key);
      if ((objects.get(key)?.etag ?? null) !== (etag ?? null)) throw new Error("CAS conflict");
      set(key, payload);
    },
  };
}

function run(io, extra = {}) {
  return runClosedBrandEvidenceCollection({ month, now, read: io.read, write: io.write, publishing,
    loadSources: async source => source === "podcast" ? sampleRSS : source === "website" ? [website(month, 6)] :
      [manifest("issue-one"), manifest("issue-one"), manifest("not-ours", { listId: "other" })],
    nativeEnabled: true, handoffEnabled: true, ...extra });
}
const metric = (report, brand, source) => report.brands.find(row => row.id === brand).sources.find(row => row.id === source);

test("a closed monthly collection reuses actual private source receipts without copying any identities to the dashboard", async () => {
  const io = storage({ [brandNativeApprovalKey(month)]: nativeApproval(), [brandInputKey(month)]: reviewed() });
  const result = await run(io);
  assert.deepEqual(io.writes.sort(), [brandNativeKey(month), BRAND_REVIEW_QUEUE_KEY].sort());
  assert.deepEqual(result.collection, { status: "partial", observedAt: time(now) });
  assert.deepEqual(result.handoff, { status: "complete", pendingReview: 1, alreadyQueued: 0, held: 0, observedAt: time(now) });
  assert.deepEqual([metric(result, "turings-torch", "podcast").value, metric(result, "ai-edge", "newsletter").value,
    metric(result, "jonathan-harris", "social").value, metric(result, "jonathan-harris", "seo").value], [1, 1, 1, 6]);
  for (const secret of ["approved_owned_council_sources", "primary_receipt", "editorial_candidate", "owned1", "verified-platform", "real-episode", "issue-one"])
    assert.equal(JSON.stringify(result).includes(secret), false);
  await run(io, { now: now + 1000, loadSources: () => assert.fail("should reuse sealed measurements") });
  assert.equal(io.writes.length, 2);
  const review = await readOutreachBrandReview({ month, now, read: io.read });
  assert.equal(review.candidates[0].disposition, "pending_review");
  assert.equal(review.dispatchEnabled, false);
});

test("explicit separate dated approvals and default-off flags fail closed without an authorised native source", async () => {
  const approvedGeneric = reviewed();
  delete approvedGeneric.outreachReviewApproval;
  const io = storage({ [brandInputKey(month)]: approvedGeneric });
  const read = await run(io, { loadSources: () => assert.fail("not authorised") });
  assert.equal(read.handoff.status, "unavailable");
  assert.equal(read.collection.status, "unavailable");
  assert.equal(io.writes.length, 0);
  io.set(brandNativeApprovalKey(month), { ...nativeApproval(), expiresAt: time(now - 1) });
  await run(io, { loadSources: () => assert.fail("expired") });
  assert.equal(io.writes.length, 0);
  io.set(brandNativeApprovalKey(month), nativeApproval(month, ["podcast"]));
  const called = [];
  const limited = await run(io, { loadSources: source => { called.push(source); return sampleRSS; } });
  assert.deepEqual(called, ["podcast"]);
  assert.equal(metric(limited, "jonathan-harris", "social").value, null);
  await run(io, { nativeEnabled: false, handoffEnabled: false, loadSources: () => assert.fail("feature disabled") });
  assert.equal(io.writes.length, 1);
  assert.equal(await run(io, { month: "2026-12" }), null);
});

test("matched owned-search evidence compares two completed months; partial social counts never become trend denominators", async () => {
  const prior = "2026-12";
  const early = brandMonthBounds(prior).end + day;
  const io = storage({ [brandNativeApprovalKey(prior)]: nativeApproval(prior, ["website"]),
    [brandNativeApprovalKey(month)]: nativeApproval(month, ["website"]) });
  await run(io, { month: prior, now: early, loadSources: async source => source === "website" ? [website(prior, 10)] : null });
  const result = await run(io, { loadSources: async source => source === "website" ? [website(month, 0)] : null });
  const seo = metric(result, "jonathan-harris", "seo");
  assert.deepEqual([seo.value, seo.previousValue, seo.delta], [0, 10, -10]);
  const q = storage({ [brandNativeApprovalKey(month)]: nativeApproval() });
  const conflict = await run(q, { loadSources: async source => source === "website" ? [website(month, 5), website(month, 6)] :
    source === "podcast" ? "<!DOCTYPE rss [<!ENTITY a SYSTEM 'file:///etc/passwd'>]>" + sampleRSS : null });
  assert.equal(metric(conflict, "jonathan-harris", "seo").value, null);
  assert.equal(metric(conflict, "turings-torch", "podcast").value, null);
  assert.equal(metric(conflict, "jonathan-harris", "social").previousValue, null);
});

test("lost write acknowledgements are reconciled, replays and older duplicate opportunities cannot create new queue records", async () => {
  const io = storage({ [brandInputKey(month)]: reviewed() });
  await run(io, { nativeEnabled: false, write: async payload => { await io.write(payload); throw new Error("ambiguous reply"); } });
  assert.equal(io.writes.length, 1);
  await run(io);
  assert.equal(io.writes.length, 1);
  const next = "2027-02";
  io.set(brandInputKey(next), reviewed(next));
  const nextNow = brandMonthBounds(next).end + day;
  const result = await run(io, { month: next, now: nextNow, nativeEnabled: false });
  assert.deepEqual(result.handoff, { status: "complete", pendingReview: 0, alreadyQueued: 1, held: 0, observedAt: time(nextNow) });
  assert.equal(io.objects.get(BRAND_REVIEW_QUEUE_KEY).value.entries.length, 1);
  const withdrawn = reviewed(next);
  delete withdrawn.outreachReviewApproval;
  io.set(brandInputKey(next), withdrawn);
  const q = await readOutreachBrandReview({ month: next, now: nextNow, read: io.read });
  assert.equal(q.handoff.status, "unavailable");
  assert.equal(q.candidates.length, 0);
});

test("no unverified read or CAS conflict is silently retried as a second write", async () => {
  const io = storage({ [brandInputKey(month)]: reviewed() });
  const read = ({ key, ...options }) => key === BRAND_REVIEW_QUEUE_KEY ? Promise.reject(new Error("transport failure")) : io.read({ key, ...options });
  await run(io, { read, nativeEnabled: false, write: () => assert.fail("unknown storage identity") });
  let attempts = 0;
  const result = await run(io, { nativeEnabled: false, write: async () => { attempts += 1; throw new Error("precondition"); } });
  assert.equal(attempts, 1);
  assert.equal(result.handoff.status, "unavailable");
});

test("Outreach review candidates require suite authentication and administrator access, and have no direct mutation endpoint", async t => {
  const key = "synthetic-brands-review";
  const was = { key: process.env.AIMS_API_KEY, node: process.env.NODE_ENV };
  process.env.NODE_ENV = "production";
  process.env.AIMS_API_KEY = key;
  t.after(() => {
    if (was.key === undefined) delete process.env.AIMS_API_KEY; else process.env.AIMS_API_KEY = was.key;
    if (was.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = was.node;
  });
  const app = express();
  app.use(requireAimsBearerAuth, outreachRouter);
  const route = "/brand-review-candidates";
  await supertest(app).get(route).expect(401);
  await supertest(app).get(route).auth(key, { type: "bearer" }).set("x-comms-hub-role", "viewer").expect(403);
  await supertest(app).get(route + "?month=2999-01").auth(key, { type: "bearer" }).expect(400);
  await supertest(app).post(route).auth(key, { type: "bearer" }).expect(404);
});

test("an expired handoff authorisation no longer leaks previously retained review candidates", async () => {
  const io = storage({ [brandInputKey(month)]: reviewed() });
  await run(io);
  assert.equal((await readOutreachBrandReview({ month, now, read: io.read })).candidates.length, 1);
  const expired = await readOutreachBrandReview({ month, now: now + 30 * day, read: io.read });
  assert.equal(expired.candidates.length, 0);
  const report = await readBrandIntelligence({ month, now: now + 30 * day, read: io.read });
  assert.equal(report.handoff.status, "unavailable");
});

test("a reapproved scope cannot reuse an earlier queue receipt and is held rather than duplicated", async () => {
  const io = storage({ [brandInputKey(month)]: reviewed() });
  await run(io);
  const latest = reviewed();
  latest.outreachReviewApproval = { ...latest.outreachReviewApproval, reference: "replacement_review_approval", approvedAt: time(now + 1000) };
  io.set(brandInputKey(month), latest);
  const newNow = now + 2000;
  assert.equal((await readOutreachBrandReview({ month, now: newNow, read: io.read })).candidates.length, 0);
  const report = await run(io, { now: newNow });
  assert.equal(report.handoff.held, 1);
  assert.equal(report.handoff.pendingReview, 0);
  assert.equal(io.objects.get(BRAND_REVIEW_QUEUE_KEY).value.entries.length, 1);
});

function standing(overrides = {}) {
  return {
    schemaVersion: "aims-brand-native-standing-policy/v1",
    status: "active",
    purpose: "closed_month_brand_council",
    reference: "owner_decision_first_party_only",
    firstMonth: "2027-01", lastMonth: "2027-03",
    approvedAt: "2027-01-10T00:00:00.000Z", expiresAt: "2027-04-12T00:00:00.000Z",
    sources: [
      { source: "podcast", custody: "turing-torch-rss-r2", verificationReference: "custody_podcast_ref", verifiedAt: "2027-01-09T00:00:00.000Z" },
      { source: "newsletter", custody: "ai-edge-campaign-manifests-r2", verificationReference: "custody_newsletter_ref", verifiedAt: "2027-01-09T00:00:00.000Z" },
      { source: "social", custody: "brand-council-retained-social-r2", verificationReference: "custody_social_ref", verifiedAt: "2027-01-09T00:00:00.000Z" },
    ],
    ...overrides,
  };
}

test("standing authority derives an exact private month from approved first-party custody only and renews automatically", async () => {
  const ordinaryLedger = reviewed();
  delete ordinaryLedger.outreachReviewApproval;
  const io = storage({ [BRAND_NATIVE_STANDING_POLICY_KEY]: standing(), [brandInputKey(month)]: ordinaryLedger });
  const calls = [];
  const preview = await readBrandIntelligence({ month, now, read: io.read });
  assert.equal(preview.collection.status, "unavailable");
  assert.equal(io.reads.includes(BRAND_NATIVE_STANDING_POLICY_KEY), false);
  const load = (source, ym) => {
    calls.push([source, ym]);
    if (source === "podcast") return sampleRSS;
    assert.equal(source, "newsletter");
    return [
      manifest("issue-one"), manifest("issue-one"), manifest("wrong-list", { listId: "unrelated" }),
      manifest("not-sent", { campaignStatus: "pending" }), manifest("wrong-month", { sentAt: "2027-02-03T00:00:00.000Z" }),
    ];
  };
  const result = await run(io, { loadSources: load, retainedPublishing: publishing });
  assert.deepEqual(calls, [["podcast", month], ["newsletter", month]]);
  assert.deepEqual(io.writes, [brandNativeKey(month)]);
  assert.deepEqual(result.collection, { status: "partial", observedAt: time(now) });
  assert.equal(result.handoff.status, "unavailable");
  assert.equal(metric(result, "jonathan-harris", "seo").value, null);
  assert.deepEqual([metric(result, "turings-torch", "podcast").value, metric(result, "ai-edge", "newsletter").value,
    metric(result, "jonathan-harris", "social").value], [1, 1, 1]);
  const receipt = io.objects.get(brandNativeKey(month)).value.approvalReceipts[0];
  assert.equal(receipt.authorizationMode, "standing_first_party");
  assert.equal(receipt.expiresAt, "2027-03-01T00:00:00.000Z");
  assert.equal(io.objects.has(brandNativeApprovalKey(month)), false);
  assert.doesNotMatch(JSON.stringify(result), /owner_decision|custody_.+_ref|standing_first_party/);
  await run(io, { loadSources: load, retainedPublishing: publishing });
  assert.deepEqual(calls, [["podcast", month], ["newsletter", month]]);
  assert.deepEqual(io.writes, [brandNativeKey(month)]);
  // The next closed month uses the same authorities but never reuses prior-month observations as current.
  const february = "2027-02";
  const next = await run(io, { month: february, now: Date.parse("2027-03-02T00:00:00.000Z"), loadSources: load, retainedPublishing: publishing });
  assert.deepEqual(calls.slice(2), [["podcast", february], ["newsletter", february]]);
  assert.equal(next.collection.status, "unavailable");
  assert.equal(metric(next, "ai-edge", "newsletter").value, null);
  assert.deepEqual(io.writes, [brandNativeKey(month)]);
  const renewed = await run(io, { month: february, now: Date.parse("2027-03-02T00:00:00.000Z"),
    loadSources: (source, ym) => source === "podcast" && ym === february ? sampleRSS
      .replace("Mon, 01 Feb 2027 12:00:00 GMT", "Mon, 01 Mar 2027 12:00:00 GMT")
      .replaceAll("Thu, 21 Jan 2027", "Sun, 21 Feb 2027") : null });
  assert.equal(metric(renewed, "turings-torch", "podcast").value, 2);
  assert.equal(metric(renewed, "turings-torch", "podcast").previousValue, null);
  assert.deepEqual(io.writes, [brandNativeKey(month), brandNativeKey(february)]);
  assert.equal(io.objects.has(brandNativeApprovalKey(february)), false);
});

test("standing social is retained-only, has no vendor read, and does not count the freshly refreshed council input", async () => {
  const policy = standing();
  policy.sources = policy.sources.filter(row => row.source === "social");
  const io = storage({ [BRAND_NATIVE_STANDING_POLICY_KEY]: policy });
  const called = [];
  const loadSources = source => { called.push(source); return null; };
  const unloaded = await run(io, { loadSources });
  assert.equal(unloaded.collection.status, "unavailable");
  assert.equal(metric(unloaded, "jonathan-harris", "social").value, null);
  const loaded = await run(io, { loadSources, retainedPublishing: publishing });
  assert.equal(metric(loaded, "jonathan-harris", "social").value, 1);
  assert.deepEqual(called, []);
  assert.deepEqual(io.writes, [brandNativeKey(month)]);
});

test("policy timing, purpose, custody, revocation and malformed monthly records fail closed before source I/O", async () => {
  const good = standing();
  const invalidPolicies = [
    { ...good, status: "revoked" }, { ...good, purpose: "outreach" },
    { ...good, firstMonth: "2027-02" }, { ...good, lastMonth: "2027-10" },
    { ...good, approvedAt: "2027-02-03T00:00:00.000Z" }, { ...good, expiresAt: time(now) },
    { ...good, expiresAt: "2028-02-03T00:00:00.000Z" },
    { ...good, sources: [{ ...good.sources[0], custody: good.sources[1].custody }] },
    { ...good, sources: [{ ...good.sources[0], verifiedAt: "2026-10-09T00:00:00.000Z" }] },
    { ...good, sources: [{ ...good.sources[0], verifiedAt: "2027-01-11T00:00:00.000Z" }] },
    { ...good, sources: [{ ...good.sources[0], verificationReference: good.reference }] },
    { ...good, sources: [good.sources[0], good.sources[0]] },
    { ...good, sources: [{ ...good.sources[0], source: "website" }] }, nativeApproval(),
  ];
  for (const value of invalidPolicies) {
    const io = storage({ [BRAND_NATIVE_STANDING_POLICY_KEY]: value });
    const called = [], read = await run(io, { loadSources: source => called.push(source) });
    assert.equal(read.collection.status, "unavailable");
    assert.deepEqual([called, io.writes], [[], []]);
  }
  const exact = storage({ [BRAND_NATIVE_STANDING_POLICY_KEY]: good, [brandNativeApprovalKey(month)]: { status: "revoked" } });
  const called = [];
  await run(exact, { loadSources: source => called.push(source) });
  assert.deepEqual([called, exact.writes], [[], []]);
  exact.set(brandNativeApprovalKey(month), nativeApproval(month, ["website"]));
  const manual = await run(exact);
  assert.equal(metric(manual, "jonathan-harris", "seo").value, 6);
  assert.equal(metric(manual, "turings-torch", "podcast").value, null);
  const blocked = storage({ [BRAND_NATIVE_STANDING_POLICY_KEY]: good });
  const text404 = ({ key, ...opts }) => key === brandNativeApprovalKey(month)
    ? Promise.reject(Object.assign(new Error("unverified storage"), { $metadata: { httpStatusCode: 404 } })) : blocked.read({ key, ...opts });
  await run(blocked, { read: text404, loadSources: source => called.push(source) });
  await run(blocked, { nativeEnabled: false, loadSources: source => called.push(source) });
  assert.deepEqual([called, blocked.writes], [[], []]);
});

test("standing renewal will not seal evidence if revoked or overridden during collection; no CAS retries", async () => {
  const p = standing();
  p.sources = [p.sources[0]];
  for (const revoke of [
    io => io.set(BRAND_NATIVE_STANDING_POLICY_KEY, { status: "revoked" }),
    io => io.set(BRAND_NATIVE_STANDING_POLICY_KEY, { ...p, reference: "different_owner_decision" }),
    io => io.set(brandNativeApprovalKey(month), { status: "revoked" }),
  ]) {
    const io = storage({ [BRAND_NATIVE_STANDING_POLICY_KEY]: p });
    const view = await run(io, { loadSources: () => { revoke(io); return sampleRSS; } });
    assert.equal(view.collection.status, "unavailable");
    assert.deepEqual(io.writes, []);
  }
  const io = storage({ [BRAND_NATIVE_STANDING_POLICY_KEY]: p });
  const attempts = [];
  await run(io, { write: ({ key }) => { attempts.push(key); throw new Error("timeout"); } });
  assert.deepEqual(attempts, [brandNativeKey(month)]);
});
