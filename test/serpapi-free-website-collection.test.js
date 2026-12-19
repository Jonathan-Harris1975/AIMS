import assert from "node:assert/strict";
import test from "node:test";
import { runSerpApiFreeWebsite, serpApiWebsiteAccountFingerprint, serpApiWebsiteKeyFingerprint,
  SERPAPI_WEBSITE_LEDGER_KEY, SERPAPI_WEBSITE_POLICY_KEY } from "../audits/utils/serpApiFreeWebsiteCollection.js";
import { makeWebsiteScheduledCollectionHandler } from "../services/ops/websiteScheduledCollection.js";

const key = "fixture-only-no-production-serp-credential";
const who = "synthetic-provider-account";
const query = "Jonathan Harris AI books";

function fixture(t, { response, afterReserve, accountEdits = {}, beforeProvider } = {}) {
  let timestamp = Date.parse("2026-12-22T21:16:00Z");
  let revision = 0;
  let renewal = "2026-12-28";
  const env = { WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED: "true", WEBSITE_DISCOVERY_SERPAPI_STANDING_ENABLED: "true",
    WEBSITE_DISCOVERY_SERPAPI_RECURRING_APPROVAL_REF: "owner-use-free-up-to-exhaustion", API_SERP_KEY: key };
  const map = new Map();
  const stored = (path, value) => map.set(path, { etag: String(++revision), value: structuredClone(value) });
  const store = {
    read: async path => structuredClone(map.get(path) ?? null),
    async write(path, value, etag) {
      if ((map.get(path)?.etag ?? null) !== (etag ?? null)) return false;
      stored(path, value);
      if (path === SERPAPI_WEBSITE_LEDGER_KEY && value.state === "reserved") afterReserve?.(map);
      return true;
    },
  };
  const approved = {
    schemaVersion: "website-discovery-serpapi-free-website/v1", scope: "s01-gb-organic-top10-owned-ebooks",
    ownerApprovalRef: env.WEBSITE_DISCOVERY_SERPAPI_RECURRING_APPROVAL_REF, permissionEvidenceRef: "internal-use",
    keyFingerprint: serpApiWebsiteKeyFingerprint(key), accountFingerprint: serpApiWebsiteAccountFingerprint(who),
    approvedAt: "2026-12-19T06:09:26.000Z", expiresAt: "2027-03-18T00:00:00.000Z",
    revoked: false, freeOnly: true, allowSharedFreeExhaustion: true, internalUseOnly: true,
    maxSearchesPerRenewalDate: 1, cooldownDays: 28,
  };
  const approve = edits => stored(SERPAPI_WEBSITE_POLICY_KEY, { ...approved, ...edits });
  approve({});
  const account = t.mock.fn(async () => {
    beforeProvider?.(map);
    return Response.json({
      account_id: who, plan_name: "Free Plan", plan_monthly_price: 0, account_status: "Active",
      searches_per_month: 250, plan_searches_left: 119, total_searches_left: 119, extra_credits: 0,
      plan_renewal_date: renewal, api_key: key, account_email: "not-read@example.com", ...accountEdits,
    });
  });
  const search = t.mock.fn(async () => {
    assert.equal(map.get(SERPAPI_WEBSITE_LEDGER_KEY)?.value.state, "reserved");
    if (response) return response();
    return Response.json({ search_metadata: { status: "Success" }, search_parameters: { engine: "google", q: query, gl: "gb", hl: "en" },
      organic_results: Array.from({ length: 10 }, (_, i) => ({ position: i + 1,
        title: "Do not retain", link: i === 3 ? "https://jonathan-harris.online/ebooks/" : "https://example.com/" })) });
  });
  const send = async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://serpapi.com");
    assert.equal(url.searchParams.get("api_key"), key);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    if (url.pathname === "/account.json") return account();
    assert.equal(url.pathname, "/search.json");
    assert.equal(url.searchParams.get("q"), query);
    assert.equal(url.searchParams.get("no_cache"), "true");
    return search();
  };
  const run = () => runSerpApiFreeWebsite({ provider: "serpapi", slotDate: new Date(timestamp).toISOString().slice(0, 10) },
    { env, now: () => timestamp, store, send });
  return { env, account, search, map, approve, run, set: (time, next) => {
    timestamp = Date.parse(time); if (next) renewal = next;
  } };
}

test("single fresh S01 sample claims one free search, stores only the exact rank, and respects date identity and cooldown", async t => {
  const h = fixture(t);
  assert.deepEqual((await Promise.all([h.run(), h.run(), h.run()])).map(r => r.status).sort(), ["duplicate", "duplicate", "retained"]);
  assert.equal(h.account.mock.callCount(), 1);
  assert.equal(h.search.mock.callCount(), 1);
  assert.equal(h.map.get("audits/evidence/website-discovery/collection/v1/monthly/2026-12/serpapi.json").value.value, 4);
  assert.doesNotMatch(JSON.stringify([...h.map]), /not-read|Do not retain|no-production-serp-credential/);
  h.set("2026-12-29T21:16:00Z", "2027-01-28");
  assert.equal((await h.run()).status, "no_work");
  assert.equal(h.account.mock.callCount(), 1);
  h.set("2027-01-19T21:16:00Z");
  assert.equal((await h.run()).status, "retained");
  assert.equal(h.search.mock.callCount(), 2);
});

test("no call for paid accounts, changed identity, unknown quota, zero balance, shared-mode overlap or outside slot", async t => {
  for (const edits of [{ plan_monthly_price: 1 }, { extra_credits: 3 }, { total_searches_left: 118 },
    { account_id: "other-fixture-account" }, { plan_renewal_date: null }, { plan_searches_left: 0, total_searches_left: 0 }]) {
    const h = fixture(t, { accountEdits: edits });
    assert.notEqual((await h.run()).status, "retained");
    assert.equal(h.search.mock.callCount(), 0);
  }
  const h = fixture(t);
  h.env.SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED = "true";
  assert.equal((await h.run()).reason, "disabled");
  delete h.env.SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED;
  h.set("2026-12-22T21:45:00Z");
  assert.equal((await h.run()).reason, "invalid_slot");
  assert.equal(h.account.mock.callCount(), 0);
});

test("replaced policy vetoes the pre-send reservation, and an uncertain result cannot replay", async t => {
  const replaced = fixture(t, { afterReserve(map) { map.get(SERPAPI_WEBSITE_POLICY_KEY).etag = "changed"; } });
  assert.equal((await replaced.run()).reason, "approval_unavailable");
  assert.equal(replaced.search.mock.callCount(), 0);
  assert.equal(replaced.map.get(SERPAPI_WEBSITE_LEDGER_KEY).value.state, "not_sent");
  const h = fixture(t, { response() { throw new Error("timeout"); } });
  assert.equal((await h.run()).status, "unavailable");
  assert.equal(h.map.get(SERPAPI_WEBSITE_LEDGER_KEY).value.state, "uncertain");
  assert.equal((await h.run()).status, "duplicate");
  h.set("2026-12-29T21:16:00Z", "2027-01-28");
  assert.equal((await h.run()).status, "no_work");
  assert.equal(h.search.mock.callCount(), 1);
});

test("the live scheduler routes only SerpApi in explicit mode after auth and does not fall back", async t => {
  const scheduler = "a-real-shape-but-synthetic-scheduler-credential";
  const env = { WEBSITE_DISCOVERY_MAST_TOKEN: scheduler, WEBSITE_DISCOVERY_SERPAPI_STANDING_ENABLED: "true" };
  const legacy = t.mock.fn(async () => ({ ok: true, status: "retained" }));
  const free = t.mock.fn(async () => ({ ok: false, reason: "approval_unavailable" }));
  const handle = makeWebsiteScheduledCollectionHandler({ env, now: () => Date.parse("2026-12-22T21:16:00Z"),
    run: legacy, runSerpStanding: free });
  const request = (provider, token) => handle({
    get: () => token, is: () => true, body: { provider, slotDate: "2026-12-22" },
  }, { status: n => ({ json: () => n }), set() {}, json: value => value });
  assert.equal(await request("serpapi", "wrong-key"), 401);
  assert.equal(free.mock.callCount(), 0);
  assert.equal(await request("serpapi", scheduler), 503);
  assert.equal(free.mock.callCount(), 1);
  assert.equal(legacy.mock.callCount(), 0);
  assert.equal((await request("crawlgraph", scheduler)).status, "retained");
  delete env.WEBSITE_DISCOVERY_SERPAPI_STANDING_ENABLED;
  assert.equal((await request("serpapi", scheduler)).status, "retained");
});
