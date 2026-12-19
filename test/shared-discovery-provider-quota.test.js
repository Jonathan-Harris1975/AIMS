import test from "node:test";
import assert from "node:assert/strict";
import { resolveOpenPageRankFixie } from "../services/shared/utils/openPageRankFixie.js";
import {
  SHARED_DISCOVERY_APPROVAL_KEY, sharedDiscoveryCredentialFingerprint, sharedDiscoveryQuotaEnabled,
} from "../services/shared/utils/sharedDiscoveryProviderQuota.js";
import { readSharedSerpOrganic, readSharedOpenPageRank, sharedSerpRequestKey, sharedOpenPageRankRequestKey } from "../services/shared/utils/sharedDiscoveryProviders.js";
import { getOpenPageRank, serpLookup } from "../services/outreach/services/outreachCore.js";

const apiKey = "synthetic-provider-token-001";
const oprKey = "opr_test_synthetic_value";
const approvalRef = "owner-accepted-exact-brand-panel";
const NOW = Date.parse("2027-01-16T12:00:00Z");
const websiteQuery = "jonathan harris artificial intelligence";
const websiteDomain = "jonathan-harris.online";
const date = ms => new Date(ms).toISOString();

function policy({ provider = "serpapi", operation = "google-organic", credential = apiKey, edits = {} } = {}) {
  const first = provider === "serpapi" ? sharedSerpRequestKey(websiteQuery) : sharedOpenPageRankRequestKey(websiteDomain, operation);
  const second = provider === "serpapi" ? sharedSerpRequestKey("jonathan harris podcast") : sharedOpenPageRankRequestKey("example.com", operation);
  return { schemaVersion: "shared-discovery-approvals/v1", providers: [{
    provider, operation, accountRef: "synthetic-account",
    credentialFingerprint: sharedDiscoveryCredentialFingerprint(credential),
    windowStart: "2027-01-01T00:00:00Z", windowEnd: "2027-02-01T00:00:00Z",
    checkedAt: date(NOW - 60_000), expiresAt: date(NOW + 3_600_000),
    allowanceEvidenceType: "provider_dashboard", allowanceEvidenceRef: "free-plan-record",
    termsEvidenceRef: "allowed-private-retention", ownerApprovalRef: approvalRef,
    active: true, freeOnly: true, noOveragesOrPaidBalance: true, outputUseApproved: true, retentionApproved: true,
    allAccountUsageAccountedFor: true, runtimeAddressVerified: true,
    verifiedPerOperationUpperBound: 1, verifiedFreeCycleCap: 10, verifiedFreeRemaining: 8, outsideReserve: 2,
    allocations: { website: 2, outreach: 4 }, allowedWebsiteRequestKeys: [first, second],
    ...edits,
  }] };
}

function storeFixture(approval = policy()) {
  const objects = new Map();
  let revision = 0;
  const install = (key, value) => objects.set(key, { value: structuredClone(value), etag: String(++revision) });
  if (approval) install(SHARED_DISCOVERY_APPROVAL_KEY, approval);
  return {
    objects,
    install,
    async read(key) { return structuredClone(objects.get(key) || null); },
    async write(key, value, etag) {
      await Promise.resolve();
      const previous = objects.get(key);
      if (previous?.etag !== etag) return false;
      install(key, value);
      return true;
    },
  };
}
const organic = { search_metadata: { status: "Success" }, organic_results: [{
  position: 1, title: "AI author", snippet: "Public source summary", date: "Dec 1",
  link: "https://jonathan-harris.online/ai?private_tracking=discarded#part",
}], api_key: "raw-body-secret-do-not-retain" };
const website = (query = websiteQuery) => ({ lane: "website", query, market: "GB", approvalRef });
const outreach = (query, market = "provider-default") => ({ lane: "outreach", query, market });
const options = (store, client, now = () => NOW) => ({ apiKey, client, configured: true, store, now });
const ledger = store => [...store.objects.values()].find(row => row.value.schemaVersion === "shared-discovery-ledger/v1")?.value;

test("only a current independently attested free plan and exact approved Website request may spend", async () => {
  let sends = 0;
  const client = { async get() { sends += 1; return { data: organic }; } };
  for (const edits of [
    { freeOnly: false }, { noOveragesOrPaidBalance: false }, { allowanceEvidenceRef: "" },
    { verifiedFreeRemaining: 7 }, { outsideReserve: 0 }, { allAccountUsageAccountedFor: false },
    { expiresAt: date(NOW) }, { checkedAt: date(NOW + 1) }, { verifiedPerOperationUpperBound: 2 },
    { credentialFingerprint: "f".repeat(64) },
  ]) {
    const result = await readSharedSerpOrganic(website(), options(storeFixture(policy({ edits })), client));
    assert.equal(result.status, "unavailable");
  }
  const store = storeFixture();
  assert.equal((await readSharedSerpOrganic({ ...website(), approvalRef: "wrong-ref" }, options(store, client))).status, "unavailable");
  assert.equal((await readSharedSerpOrganic(website("unapproved site request"), options(store, client))).status, "unavailable");
  assert.equal((await readSharedSerpOrganic(website(), { ...options(store, client), configured: false })).status, "unavailable");
  assert.equal((await readSharedSerpOrganic(website(), options(storeFixture(null), client))).status, "unavailable");
  assert.equal(sends, 0);
  assert.equal(ledger(store), undefined);
});

test("Website and Outreach share an exact reservation and one sanitized retained result", async () => {
  const store = storeFixture();
  let sends = 0;
  const client = { async get(url, opts) {
    ++sends;
    assert.equal(url, "https://serpapi.com/search");
    assert.equal(opts.params.gl, "gb");
    assert.equal(opts.params.hl, "en");
    assert.equal(opts.params.num, undefined);
    assert.equal(opts.maxRedirects, 0);
    assert.equal(ledger(store).rows[0].state, "reserved");
    return { data: organic };
  } };
  const first = await readSharedSerpOrganic(website(), options(store, client));
  const reuse = await readSharedSerpOrganic(outreach(websiteQuery, "GB"), options(store, client));
  assert.equal(first.status, "observed");
  assert.equal(reuse.cache, "shared-reuse");
  assert.equal(first.evidenceId, reuse.evidenceId);
  assert.equal(sends, 1);
  assert.deepEqual(first.evidence.rows[0], {
    position: 1, title: "AI author", snippet: "Public source summary", date: "Dec 1",
    link: "https://jonathan-harris.online/ai",
  });
  assert.equal(ledger(store).rows[0].lane, "website");
  assert.doesNotMatch(JSON.stringify([...store.objects]), /raw-body-secret|private_tracking|synthetic-provider-token-001|jonathan harris artificial intelligence/);
});

test("contended CAS never double sends, same-account variants preserve the lane reserve", async () => {
  const store = storeFixture();
  let sends = 0;
  const client = { async get() { ++sends; return { data: organic }; } };
  const pool = await Promise.all(Array.from({ length: 20 }, () => readSharedSerpOrganic(website(), options(store, client))));
  assert(pool.some(x => x.status === "observed"));
  assert.equal(sends, 1);
  assert.equal(ledger(store).rows.length, 1);
  for (let n = 0; n < 4; n += 1) {
    assert.equal((await readSharedSerpOrganic(outreach("public article topic " + n), options(store, client))).status, "observed");
  }
  assert.equal((await readSharedSerpOrganic(outreach("public article topic over limit"), options(store, client))).reason, "shared_quota_exhausted");
  assert.equal((await readSharedSerpOrganic(website("jonathan harris podcast"), options(store, client))).status, "observed");
  assert.equal(sends, 6);
  assert.equal(ledger(store).rows.length, 6);
});

test("an ambiguous reservation write cannot send or be retried against another fingerprint", async () => {
  const store = storeFixture();
  const write = store.write.bind(store);
  store.write = async (key, value, etag) => {
    await write(key, value, etag);
    throw new Error("response lost after commit");
  };
  let sends = 0;
  const client = { async get() { sends += 1; return { data: organic }; } };
  assert.equal((await readSharedSerpOrganic(website(), options(store, client))).reason, "shared_store_unavailable_no_retry");
  assert.equal((await readSharedSerpOrganic(outreach("another search"), options(store, client))).reason, "shared_account_busy_or_uncertain");
  assert.equal(ledger(store).rows[0].state, "reserved");
  assert.equal(sends, 0);
});

test("provider failure burns the call reservation and the other lane cannot retry", async () => {
  const store = storeFixture();
  let sent = 0;
  const client = { async get() { sent += 1; throw Object.assign(new Error("fixture timeout"), { response: { status: 429 } }); } };
  assert.equal((await readSharedSerpOrganic(website(), options(store, client))).reason, "shared_charge_uncertain_no_retry");
  assert.equal((await readSharedSerpOrganic(outreach("a new query"), options(store, client))).reason, "shared_account_busy_or_uncertain");
  assert.equal(ledger(store).rows[0].state, "uncertain");
  assert.equal(sent, 1);
});

test("revocation records no send, charges the old cycle and does not strand a new verified cycle", async () => {
  const store = storeFixture();
  const write = store.write.bind(store);
  let revoke = true;
  store.write = async (key, value, etag) => {
    const ok = await write(key, value, etag);
    if (revoke && key.includes("/ledger/")) {
      revoke = false;
      store.install(SHARED_DISCOVERY_APPROVAL_KEY, policy({ edits: { active: false } }));
    }
    return ok;
  };
  let sent = 0;
  const client = { async get() { sent += 1; return { data: organic }; } };
  assert.equal((await readSharedSerpOrganic(website(), options(store, client))).reason, "shared_reserved_not_sent");
  assert.equal(ledger(store).rows[0].state, "not_sent");
  assert.equal(sent, 0);
  store.install(SHARED_DISCOVERY_APPROVAL_KEY, policy());
  assert.equal((await readSharedSerpOrganic(website(), options(store, client))).reason, "shared_not_sent_no_retry");
  assert.equal(sent, 0);
  const next = Date.parse("2027-02-16T12:00:00Z");
  const nextPolicy = policy({ edits: {
    windowStart: "2027-02-01T00:00:00Z", windowEnd: "2027-03-01T00:00:00Z",
    checkedAt: date(next - 1), expiresAt: date(next + 3_600_000),
  } });
  store.install(SHARED_DISCOVERY_APPROVAL_KEY, nextPolicy);
  assert.equal((await readSharedSerpOrganic(website(), options(store, client, () => next))).status, "observed");
  assert.equal(sent, 1);
});

test("a failed no-send settlement leaves the reservation fail-closed across a reset", async () => {
  const store = storeFixture();
  const write = store.write.bind(store);
  store.write = async (key, value, etag) => {
    if (key.includes("/ledger/") && value.rows.some(row => row.state === "not_sent")) throw new Error("lost settlement");
    const ok = await write(key, value, etag);
    if (key.includes("/ledger/")) store.install(SHARED_DISCOVERY_APPROVAL_KEY, policy({ edits: { active: false } }));
    return ok;
  };
  let sent = 0;
  const client = { async get() { sent += 1; return { data: organic }; } };
  assert.equal((await readSharedSerpOrganic(website(), options(store, client))).reason, "shared_store_unavailable_no_retry");
  assert.equal(ledger(store).rows[0].state, "reserved");
  const next = Date.parse("2027-02-16T12:00:00Z");
  store.install(SHARED_DISCOVERY_APPROVAL_KEY, policy({ edits: {
    windowStart: "2027-02-01T00:00:00Z", windowEnd: "2027-03-01T00:00:00Z",
    checkedAt: date(next - 1), expiresAt: date(next + 3_600_000),
  } }));
  assert.equal((await readSharedSerpOrganic(website(), options(store, client, () => next))).reason, "shared_window_mismatch_or_unresolved");
  assert.equal(sent, 0);
});

test("account, key rotation and overlapping billing-window updates do not reset the ledger", async () => {
  const store = storeFixture();
  const client = { async get() { return { data: organic }; } };
  assert.equal((await readSharedSerpOrganic(website(), options(store, client))).status, "observed");
  store.install(SHARED_DISCOVERY_APPROVAL_KEY, policy({ edits: { accountRef: "different-account" } }));
  assert.equal((await readSharedSerpOrganic(outreach("other"), options(store, client))).reason, "shared_window_mismatch_or_unresolved");
  const rotated = "another-synthetic-token";
  store.install(SHARED_DISCOVERY_APPROVAL_KEY, policy({ credential: rotated }));
  assert.equal((await readSharedSerpOrganic(outreach("other"), { ...options(store, client), apiKey: rotated })).reason, "shared_window_mismatch_or_unresolved");
  store.install(SHARED_DISCOVERY_APPROVAL_KEY, policy({ edits: { windowStart: "2027-01-02T00:00:00Z" } }));
  assert.equal((await readSharedSerpOrganic(outreach("other"), options(store, client))).reason, "shared_window_mismatch_or_unresolved");
});

test("OpenPageRank uses only its verified surface and rejects runtime address/base drift", async () => {
  const input = { lane: "website", domain: websiteDomain, approvalRef };
  const plan = policy({ provider: "openpagerank", operation: "current-bulk", credential: oprKey });
  const store = storeFixture(plan);
  let posts = 0, gets = 0;
  const client = {
    async post(url, body, opts) {
      posts += 1;
      assert.equal(url, "https://openpagerank.keywordseverywhere.com/v1/domains/bulk");
      assert.equal(opts.maxRedirects, 0);
      assert.deepEqual(body, { domains: [websiteDomain], include_history: false });
      return { data: { results: [{ domain: websiteDomain, open_page_rank: 0, rank: null }] } };
    },
    async get() { ++gets; throw new Error("must not fall back"); },
  };
  const opts = { apiKey: oprKey, client, configured: true, store, now: () => NOW };
  assert.equal((await readSharedOpenPageRank(input, { ...opts, currentBase: "https://example.org" })).status, "unavailable");
  store.install(SHARED_DISCOVERY_APPROVAL_KEY, { ...plan, providers: [{ ...plan.providers[0], runtimeAddressVerified: false }] });
  assert.equal((await readSharedOpenPageRank(input, opts)).status, "unavailable");
  store.install(SHARED_DISCOVERY_APPROVAL_KEY, plan);
  assert.deepEqual((await readSharedOpenPageRank(input, opts)).evidence, { page_rank_decimal: 0, rank: null });
  assert.equal((await readSharedOpenPageRank({ ...input, lane: "outreach" }, opts)).cache, "shared-reuse");
  assert.equal(posts, 1);
  assert.equal(gets, 0);
});

test("existing Outreach SerpApi and OpenPageRank entries cannot bypass the active shared gate", async t => {
  const previous = process.env.SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED;
  process.env.SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED = "true";
  t.after(() => {
    if (previous === undefined) delete process.env.SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED;
    else process.env.SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED = previous;
  });
  const store = storeFixture(null);
  let calls = 0;
  const client = { async get() { calls += 1; return { data: organic }; }, async post() { calls += 1; throw new Error("unexpected"); } };
  const sharedOptions = { store, now: () => NOW };
  await assert.rejects(serpLookup("public topic", { apiKey, client, sharedOptions }), { code: "guest_article_search_shared_quota_unavailable" });
  assert.equal(await getOpenPageRank(websiteDomain, { apiKey: oprKey, client, sharedOptions }), null);
  assert.equal(calls, 0);
  store.install(SHARED_DISCOVERY_APPROVAL_KEY, policy());
  const first = await serpLookup("public topic", { apiKey, client, sharedOptions });
  const second = await serpLookup("public topic", { apiKey, client, sharedOptions });
  assert.deepEqual(first, second);
  assert.equal(calls, 1);
});

test("a corrupted cached sample is unavailable and cannot authorize another vendor call", async () => {
  const store = storeFixture();
  let sends = 0;
  const client = { async get() { sends += 1; return { data: organic }; } };
  assert.equal((await readSharedSerpOrganic(website(), options(store, client))).status, "observed");
  const [key, { value }] = [...store.objects].find(([, row]) => row.value.schemaVersion === "shared-discovery-sample/v1");
  store.install(key, { ...value, evidence: { fullyEmpty: false, rows: [null], partial: false } });
  assert.equal((await readSharedSerpOrganic(website(), options(store, client))).reason, "shared_receipt_unverified");
  assert.equal(sends, 1);
});

test("OpenPageRank does not turn a verified absence into zero or a root score into a subdomain score", async () => {
  const document = policy({ provider: "openpagerank", operation: "current-bulk", credential: oprKey });
  const store = storeFixture(document);
  const requests = [];
  const client = { async post(_url, input) {
    const [domain] = input.domains;
    requests.push(domain);
    if (domain === websiteDomain) return { data: { results: [{
      domain, found: false, open_page_rank: null, rank: null,
    }] } };
    return { data: { results: [{
      domain: "example.com", open_page_rank: 7.5, rank: 99, hosts: [
        { host: "blog.example.com", found: true, open_page_rank: 3.25, rank: 531 },
      ],
    }] } };
  } };
  const opts = { apiKey: oprKey, client, configured: true, store, now: () => NOW };
  const absent = await readSharedOpenPageRank({ lane: "website", domain: websiteDomain, approvalRef }, opts);
  assert.equal(absent.status, "observed");
  assert.deepEqual(absent.evidence, { page_rank_decimal: null, rank: null });
  const host = await readSharedOpenPageRank({ lane: "outreach", domain: "blog.example.com" }, opts);
  assert.equal(host.status, "observed");
  assert.deepEqual(host.evidence, { page_rank_decimal: 3.25, rank: 531 });
  assert.deepEqual(requests, [websiteDomain, "blog.example.com"]);
});

const globalQuota = "SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED";
const serpQuota = "SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED";
const oprQuota = "SHARED_DISCOVERY_OPENPAGERANK_QUOTA_ENABLED";
function quotaFlags(t, flags) {
  const keys = [globalQuota, serpQuota, oprQuota];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) {
    if (Object.hasOwn(flags, key)) process.env[key] = flags[key];
    else delete process.env[key];
  }
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
}

test("shared discovery activation defaults off and keeps the legacy all-on contract", () => {
  for (const [flags, expected] of [
    [{}, [false, false]],
    [{ [globalQuota]: "TRUE", [serpQuota]: "1", [oprQuota]: "yes" }, [false, false]],
    [{ [globalQuota]: "false", [serpQuota]: "true" }, [true, false]],
    [{ [oprQuota]: "true" }, [false, true]],
    [{ [serpQuota]: "true", [oprQuota]: "true" }, [true, true]],
    [{ [globalQuota]: "true", [serpQuota]: "false", [oprQuota]: "false" }, [true, true]],
  ]) {
    assert.deepEqual(["serpapi", "openpagerank"].map(provider => sharedDiscoveryQuotaEnabled(provider, flags)), expected);
    assert.equal(sharedDiscoveryQuotaEnabled("unknown-provider", flags), false);
  }
});

test("SerpApi-only mode protects both callers but preserves legacy OpenPageRank Outreach", async t => {
  quotaFlags(t, { [serpQuota]: "true", [oprQuota]: "false" });
  const store = storeFixture(null);
  let unguarded = 0;
  const forbidden = () => { unguarded += 1; assert.fail("must not reach the vendor"); };
  const noDirect = { get: forbidden, post: forbidden };
  const sharedOptions = { store, now: () => NOW };
  assert.equal((await readSharedSerpOrganic(website(), { apiKey, client: noDirect, ...sharedOptions })).reason, "verified_free_shared_approval_required");
  await assert.rejects(serpLookup("public topic", { apiKey, client: noDirect, sharedOptions }), { code: "guest_article_search_shared_quota_unavailable" });
  const noQuotaRead = { read() { assert.fail("inactive provider must not access approval or quota"); } };
  const legacyKey = "synthetic-legacy-authority-token";
  const direct = [];
  const legacy = { async get(url, opts) {
    direct.push(url);
    assert.equal(opts.headers["API-OPR"], legacyKey);
    return { data: { response: [{ domain: websiteDomain, page_rank_decimal: 2.41, rank: 444 }] } };
  } };
  const webAuthority = await readSharedOpenPageRank({ lane: "website", domain: websiteDomain, approvalRef }, {
    apiKey: legacyKey, client: noDirect, store: noQuotaRead, now: () => NOW,
  });
  assert.equal(webAuthority.reason, "shared_quota_disabled");
  const oldAuthority = await getOpenPageRank(websiteDomain, { apiKey: legacyKey, client: legacy, sharedOptions: { store: noQuotaRead } });
  assert.equal(oldAuthority.page_rank_decimal, 2.41);
  assert.deepEqual(direct, ["https://openpagerank.com/api/v1.0/getPageRank"]);
  assert.equal(ledger(store), undefined);
  assert.equal(unguarded, 0);
});

test("OpenPageRank-only mode leaves SerpApi Outreach on the current legacy path", async t => {
  quotaFlags(t, { [oprQuota]: "true" });
  let unguarded = 0;
  const forbidden = () => { unguarded += 1; assert.fail("must not reach the vendor"); };
  const noDirect = { get: forbidden, post: forbidden };
  const store = storeFixture(null);
  assert.equal(await getOpenPageRank(websiteDomain, { apiKey: oprKey, client: noDirect, sharedOptions: { store, now: () => NOW } }), null);
  const outside = await readSharedSerpOrganic(website(), { apiKey, client: noDirect, store, now: () => NOW });
  assert.equal(outside.reason, "shared_quota_disabled");
  let legacyCalls = 0;
  const legacySearch = await serpLookup("public topic", { apiKey, client: { async get(url, opts) {
    legacyCalls += 1;
    assert.equal(url, "https://serpapi.com/search");
    assert.equal(opts.params.q, "public topic");
    return { data: organic };
  } } });
  assert.deepEqual(legacySearch, organic.organic_results);
  assert.equal(legacyCalls, 1);
  assert.equal(ledger(store), undefined);
  assert.equal(unguarded, 0);
});

test("provider disabled after a shared reservation does not send or fall back", async t => {
  quotaFlags(t, { [serpQuota]: "true" });
  const store = storeFixture();
  const realWrite = store.write.bind(store);
  store.write = async (key, value, etag) => {
    const ok = await realWrite(key, value, etag);
    if (key.includes("/ledger/") && value.rows.some(row => row.state === "reserved")) {
      process.env[serpQuota] = "false";
    }
    return ok;
  };
  const client = { get() { assert.fail("late revocation must not send or fall back"); } };
  await assert.rejects(serpLookup("public topic", { apiKey, client, sharedOptions: { store, now: () => NOW } }),
    { code: "guest_article_search_shared_quota_unavailable" });
  assert.equal(ledger(store).rows[0].state, "not_sent");
});

test("Fixie preserves TLS identity while using only independently pinned ingress", () => {
  const env = {
    OPENPAGERANK_FIXIE_HTTPS_URL: "https://fixie:synth-test-secret@mock-eu.usefixie.com:443/",
    OPENPAGERANK_FIXIE_IPV4: "8.8.4.4",
    OPENPAGERANK_FIXIE_PINNED_TLS_IPV4: "9.9.9.9",
    OPENPAGERANK_FIXIE_API_KEY: "opr_live_" + "fixture_only_key",
  };
  assert.equal(resolveOpenPageRankFixie({}).state, "not_configured");
  for (const edits of [
    { OPENPAGERANK_FIXIE_IPV4: "127.0.0.1" },
    { OPENPAGERANK_FIXIE_PINNED_TLS_IPV4: undefined },
    { OPENPAGERANK_FIXIE_PINNED_TLS_IPV4: "169.254.169.254" },
    { OPENPAGERANK_FIXIE_HTTPS_URL: env.OPENPAGERANK_FIXIE_HTTPS_URL.replace("https:", "http:") },
    { OPENPAGERANK_FIXIE_HTTPS_URL: env.OPENPAGERANK_FIXIE_HTTPS_URL.replace("usefixie.com", "usefixie.com.example.net") },
    { OPENPAGERANK_FIXIE_API_KEY: "legacy-key" },
  ]) {
    assert.equal(resolveOpenPageRankFixie({ ...env, ...edits }).state, "invalid");
  }
  const fixed = resolveOpenPageRankFixie(env);
  assert.equal(fixed.state, "ready");
  assert.notEqual(fixed.fingerprint, resolveOpenPageRankFixie({ ...env, OPENPAGERANK_FIXIE_IPV4: "8.8.8.8" }).fingerprint);
  const agent = fixed.makeAgent();
  try {
    assert.equal(agent.proxy.username, "");
    assert.equal(agent.proxy.password, "");
    assert.equal(agent.connectOpts.servername, "mock-eu.usefixie.com");
    assert.equal(agent.connectOpts.rejectUnauthorized, true);
    agent.connectOpts.lookup(agent.proxy.hostname, { all: true }, (error, result) => {
      assert.ifError(error);
      assert.deepEqual(result, [{ address: env.OPENPAGERANK_FIXIE_PINNED_TLS_IPV4, family: 4 }]);
    });
    agent.connectOpts.lookup("unrelated.example.com", {}, error => assert.ok(error));
  } finally { agent.destroy(); }
});

test("fixed OpenPageRank requires exact egress evidence and shared quota before each HTTPS request", async t => {
  const env = {
    OPENPAGERANK_FIXIE_HTTPS_URL: "https://fixie:synthetic-test-value@mock-eu.usefixie.com:443/",
    OPENPAGERANK_FIXIE_IPV4: "8.8.4.4",
    OPENPAGERANK_FIXIE_PINNED_TLS_IPV4: "9.9.9.9",
    OPENPAGERANK_FIXIE_API_KEY: "opr_live_" + "fixture_only_key",
  };
  const saved = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const fixed = resolveOpenPageRankFixie(env);
  const makePolicy = edits => policy({ provider: "openpagerank", operation: "current-bulk",
    credential: fixed.credential, edits: { fixedEgressFingerprint: fixed.fingerprint, ...edits } });
  const input = { lane: "website", domain: websiteDomain, approvalRef };
  let sends = 0;
  let store;
  const client = { async post(url, body, request) {
    sends += 1;
    assert.equal(url, "https://openpagerank.keywordseverywhere.com/v1/domains/bulk");
    assert.equal(request.proxy, false);
    assert.equal(request.maxRedirects, 0);
    assert.equal(request.maxContentLength, 65536);
    assert.equal(request.headers.Authorization, "Bearer " + fixed.credential);
    assert.equal(request.httpsAgent.connectOpts.servername, "mock-eu.usefixie.com");
    assert.equal(ledger(store).rows[0].state, "reserved");
    assert.deepEqual(body, { domains: [websiteDomain], include_history: false });
    return { data: { results: [{ domain: websiteDomain, found: true, open_page_rank: 3, rank: 200 }] } };
  }, async get() { assert.fail("Direct or legacy fallback"); } };
  for (const edits of [
    { fixedEgressFingerprint: undefined },
    { fixedEgressFingerprint: "f".repeat(64) },
    { windowEnd: "2027-01-31T00:00:00Z" },
    { verifiedFreeCycleCap: 500, verifiedFreeRemaining: 500, allocations: { website: 50, outreach: 51 } },
  ]) {
    store = storeFixture(makePolicy(edits));
    assert.equal((await readSharedOpenPageRank(input, options(store, client))).status, "unavailable");
    assert.equal(ledger(store), undefined);
  }
  store = storeFixture(makePolicy());
  assert.equal((await readSharedOpenPageRank(input, { ...options(store, client), configured: false })).status, "unavailable");
  assert.equal(await getOpenPageRank(websiteDomain, { apiKey: oprKey, client }), null);
  assert.equal(sends, 0);
  assert.deepEqual((await readSharedOpenPageRank(input, options(store, client))).evidence, { page_rank_decimal: 3, rank: 200 });
  assert.equal((await readSharedOpenPageRank({ ...input, lane: "outreach" }, options(store, client))).cache, "shared-reuse");
  assert.equal(sends, 1);
});
