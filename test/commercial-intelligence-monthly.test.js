import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { summariseMonthlyCommercial } from "../services/commercial-intelligence/monthly.js";
import { makeCommercialMonthlyHandler } from "../services/commercial-intelligence/readMonthly.js";
import { requireAimsBearerAuth } from "../services/shared/middleware/suiteAuth.js";

const options = { month: "2026-11", now: new Date("2026-12-18T10:00:00Z") };
const source = (rows, state = "complete") => ({ state, refs: ["private-source-ref"], rows });
const amount = (id, amountMinor, extra = {}) => ({
  id, amountMinor, currency: "GBP", ref: "private-record-ref", date: "2026-11-15", ...extra,
});
const cost = (id, amountMinor, extra = {}) => ({
  id, amountMinor, currency: "GBP", ref: "private-invoice-ref", vendor: "hosting-service",
  category: "hosting", serviceStart: "2026-11-01", serviceEnd: "2026-11-30", allocation: "within_month", ...extra,
});
const metric = (metric, definition, value, scope = "website") => ({ id: metric, ref: "private-metric-ref", metric, definition, value, scope });
const allCostCategories = { hosting: "complete", model: "complete", api: "complete", subscription: "complete" };
const snapshot = sources => ({ version: 1, month: "2026-11", asOf: "2026-12-16T12:00:00Z", basis: "calendar_month_utc", sources });

test("accounts by service dates, excludes pending/reversed/renewals from earnings and never turns traffic into sales", () => {
  const data = snapshot({
    kdpEarned: source([amount("kdp-earned", 450)]),
    kdpPaid: source([amount("kdp-payment", 336)]),
    affiliateActions: source([
      amount("locked-other-product", 120, { action: "locked" }),
      amount("locked-adjustment", -20, { action: "locked_adjustment" }),
      amount("pending-product", 240, { action: "pending" }),
      amount("reversed-product", 100, { action: "reversed" }),
      amount("monthly-renewal", 0, { action: "not_commissionable" }),
    ]),
    affiliatePaid: source([amount("affiliate-payment", 42)]),
    costs: {
      ...source([
        cost("nov-usage", 430, { category: "api", vendor: "mixed-invoice" }),
        cost("mixed-hosting", 117, {
          vendor: "mixed-invoice", serviceStart: "2026-10-28", serviceEnd: "2026-11-06", allocation: "daily_prorata",
        }),
        cost("nov-forward-plan", 144, { vendor: "mixed-invoice", category: "subscription" }),
        cost("nov-credit", -24),
      ]),
      categoryCoverage: allCostCategories,
    },
    discovery: source([
      metric("referralSessions", "first_party_referral_sessions", 800),
      metric("outboundRetailerClicks", "first_party_outbound_retailer_clicks", 60),
      metric("verifiedBacklinks", "independently_verified_link_urls", 5),
      metric("verifiedReferringDomains", "independently_verified_referring_domains", 4),
      metric("appleShowListeners", "apple_show_unique_listeners", 42, "show"),
    ]),
  });
  const report = summariseMonthlyCommercial(data, options);
  assert.equal(report.status, "complete");
  assert.deepEqual(report.earnings, { kdpRoyaltyMinor: 450, affiliateLockedMinor: 100, totalMinor: 550, knownEarningsMinor: 550 });
  assert.deepEqual(report.cash, { kdpPaidMinor: 336, affiliatePaidMinor: 42 });
  assert.deepEqual(report.affiliate, { pendingMinor: 240, reversedMinor: 100 });
  assert.deepEqual(report.costs.byCategory, { hosting: 47, model: 0, api: 430, subscription: 144 });
  assert.equal(report.costs.totalMinor, 621);
  assert.deepEqual(report.economics, { surplusMinor: -71, breakEvenRevenueMinor: 621, costRecoveryBps: 8857 });
  assert.equal(report.discovery.outboundRetailerClicks, 60);
  assert.equal(report.discovery.verifiedReferringDomains, 4);
  assert.equal(report.discovery.audienceMetricRows[0].value, 42);
  assert.doesNotMatch(JSON.stringify(report), /private|invoice|payment|locked-other/);
});

test("cross-month allocations conserve signed pennies instead of double counting an invoice", () => {
  for (const either of [117, -117]) {
    const entry = cost("shared-line", either, { serviceStart: "2026-10-28", serviceEnd: "2026-11-06", allocation: "daily_prorata" });
    const nov = snapshot({ costs: { ...source([entry]), categoryCoverage: allCostCategories } });
    const oct = { ...nov, month: "2026-10" };
    const a = summariseMonthlyCommercial(oct, { ...options, month: "2026-10" });
    const b = summariseMonthlyCommercial(nov, options);
    assert.equal(a.costs.totalMinor + b.costs.totalMinor, either);
  }
});

test("unknown currency and uncovered groups make economics unavailable, not zero", () => {
  const report = summariseMonthlyCommercial(snapshot({
    kdpEarned: source([amount("known", 450), amount("pending-jp", 2500, { currency: "JPY" })]),
    affiliateActions: source([], "partial"),
    costs: { ...source([cost("one-cost", 200)], "partial"), categoryCoverage: { ...allCostCategories, api: "unavailable" } },
  }), options);
  assert.equal(report.status, "partial");
  assert.equal(report.components.kdpEarned, "partial");
  assert.equal(report.earnings.kdpRoyaltyMinor, 450);
  assert.equal(report.earnings.affiliateLockedMinor, null);
  assert.equal(report.earnings.totalMinor, null);
  assert.equal(report.cash.kdpPaidMinor, null);
  assert.equal(report.costs.byCategory.api, null);
  assert.equal(report.costs.totalMinor, null);
  assert.equal(report.costs.knownTotalMinor, 200);
  assert.deepEqual(report.economics, { surplusMinor: null, breakEvenRevenueMinor: null, costRecoveryBps: null });
  assert.equal(report.discovery.referralSessions, null);
});

test("verified currency conversion uses explicit evidence; complete empty sources are measured zero", () => {
  const report = summariseMonthlyCommercial(snapshot({
    kdpEarned: source([amount("one-fx", 1550, { currency: "JPY", gbpMinor: 814, fxRef: "documented-rate" })]),
    affiliateActions: source([]),
    costs: { ...source([]), categoryCoverage: allCostCategories },
  }), options);
  assert.equal(report.earnings.kdpRoyaltyMinor, 814);
  assert.equal(report.earnings.affiliateLockedMinor, 0);
  assert.equal(report.costs.totalMinor, 0);
  assert.equal(report.economics.surplusMinor, 814);
  assert.equal(report.economics.costRecoveryBps, null);
});

test("rejects duplicate rows, unsupported semantics, mixed windows without allocation and unredacted fields", () => {
  const invalid = [
    snapshot({ costs: { ...source([cost("one", 10), cost("one", 10, { category: "api" })]), categoryCoverage: allCostCategories } }),
    snapshot({ costs: { ...source([cost("mixed", 20, { serviceStart: "2026-10-30" })]), categoryCoverage: allCostCategories } }),
    snapshot({ costs: { ...source([cost("future", 20, { serviceStart: "2026-12-01", serviceEnd: "2026-12-31" })]),
      categoryCoverage: allCostCategories } }),
    snapshot({ affiliateActions: source([amount("renewal", 100, { action: "not_commissionable" })]) }),
    snapshot({ kdpEarned: source([amount("private", 20, { payee: "unexpected raw field" })]) }),
    snapshot({ kdpEarned: source([amount("fx-jp", 20, { currency: "JPY", gbpMinor: -20, fxRef: "ref" })]) }),
    snapshot({ kdpPaid: source([amount("impossible-date", 20, { date: "2026-11-31" })]) }),
    snapshot({ discovery: source([metric("outboundRetailerClicks", "purchases", 500)]) }),
    snapshot({ discovery: source([metric("appleShowListeners", "apple_show_unique_listeners", 5, "episode")]) }),
    snapshot({ discovery: source([metric("verifiedBacklinks", "independently_verified_link_urls", 2),
      metric("verifiedReferringDomains", "independently_verified_referring_domains", 3)]) }),
    { ...snapshot({}), asOf: "2026-11-30T23:59:59Z" },
    { ...snapshot({}), asOf: "2026-12-19T00:00:00Z" },
  ];
  for (const payload of invalid) {
    assert.deepEqual(summariseMonthlyCommercial(payload, options), {
      month: "2026-11", status: "invalid", reason: "invalid_commercial_snapshot",
    });
  }
  assert.equal(summariseMonthlyCommercial(null, options).status, "unavailable");
  assert.equal(summariseMonthlyCommercial(snapshot({}), { ...options, month: "2026-12" }).reason, "invalid_or_open_month");
});

test("authenticated route reads only the fixed private object, cannot be used as an importer, and never exposes storage failures", async () => {
  const prev = { NODE_ENV: process.env.NODE_ENV, AIMS_API_KEY: process.env.AIMS_API_KEY };
  process.env.NODE_ENV = "test";
  process.env.AIMS_API_KEY = "synthetic-commercial-test-credential";
  const seen = [];
  let answer = Buffer.from(JSON.stringify(snapshot({ kdpEarned: source([amount("test", 450)]) })));
  const app = express();
  const route = "/ops/commercial-intelligence/monthly";
  app.use(requireAimsBearerAuth);
  app.get(route, makeCommercialMonthlyHandler({
    clock: () => options.now,
    read: (path, max) => {
      seen.push([path, max]);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  }));
  const authed = url => request(app).get(url).auth(process.env.AIMS_API_KEY, { type: "bearer" });
  try {
    assert.equal((await request(app).get(`${route}?month=2026-11`)).status, 401);
    assert.equal((await authed(`${route}?month=2026-11&month=2026-10`)).status, 400);
    assert.equal((await authed(`${route}?month=../other`)).status, 400);
    assert.equal((await authed(`${route}?month=2026-11&source=external`)).status, 400);
    assert.equal(seen.length, 0);

    const result = await authed(`${route}?month=2026-11`);
    assert.equal(result.status, 200);
    assert.equal(result.headers["cache-control"], "private, no-store");
    assert.equal(result.body.report.earnings.kdpRoyaltyMinor, 450);
    assert.deepEqual(seen[0], ["reports/commercial-intelligence/2026-11.json", 512 * 1024]);

    await request(app).post(route).auth(process.env.AIMS_API_KEY, { type: "bearer" }).send({ month: "2026-11" }).expect(404);
    assert.equal(seen.length, 1);
    answer = null;
    assert.equal((await authed(`${route}?month=2026-11`)).body.status, "unavailable");
    answer = Buffer.from("null");
    assert.equal((await authed(`${route}?month=2026-11`)).status, 422);
    answer = new Error("SENSITIVE backend storage path");
    const failure = await authed(`${route}?month=2026-11`);
    assert.equal(failure.status, 503);
    assert.doesNotMatch(JSON.stringify(failure.body), /SENSITIVE/);
  } finally {
    for (const [key, value] of Object.entries(prev)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test("route is closed even if the parent router's development auth is permissive", async () => {
  const app = express();
  app.get("/", makeCommercialMonthlyHandler({ read: () => assert.fail("must not read") }));
  await request(app).get("/?month=2026-11").expect(401);
});
