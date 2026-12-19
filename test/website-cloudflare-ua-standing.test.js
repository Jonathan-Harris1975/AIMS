import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTION_APPROVAL_KEY, CRAWLER_STANDING_POLICY_KEY, loadWebsiteCollectedObservations, runWebsiteScheduledCollection,
} from "../audits/utils/websiteDiscoveryCollection.js";

const lane = "cloudflare-self-identified-crawler";
const api = "https://api.cloudflare.com/client/v4";
const zone = "a".repeat(32), account = "b".repeat(32), tokenId = "c".repeat(32);
const bearer = "d".repeat(40);
const ownerApprovalRef = "owner-w04";
const scope = zone + ":jonathan-harris.online:self-identified-gptbot-ua-v1";
const nowString = "2026-12-21T21:17:00.000Z";
const window = ["2026-12-21T21:14:59.999Z", "2026-12-21T21:45:00.000Z", "2026-12-22T21:17:00.000Z"];
const env = {
  WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED: "true",
  WEBSITE_DISCOVERY_CF_UA_STANDING_RENEWAL_ENABLED: "true",
  WEBSITE_DISCOVERY_CRAWLER_UA_RECURRING_APPROVAL_REF: ownerApprovalRef,
  WEBSITE_DISCOVERY_CF_ZONE_ID: zone,
  WEBSITE_DISCOVERY_CF_ANALYTICS_TOKEN: bearer,
};
const policy = {
  schemaVersion: "website-discovery-cloudflare-ua-standing/v1", scope, ownerApprovalRef,
  permissionEvidenceRef: "verified-analytics-read-scope", accountId: account, tokenId, tokenKind: "account",
  approvedAt: "2026-12-19T03:08:00.000Z", expiresAt: "2027-03-18T03:08:00.000Z", revoked: false,
  planPolicy: "free-website-self-identified-gptbot-v1", noAdditionalSpend: true, readOnly: true,
  outputUseApproved: true, maxAnalyticsQueriesPerWeeklySlot: 1, maxVerificationReadsPerWeeklySlot: 2,
};
const tokenResult = { success: true, errors: [], result: { id: tokenId, status: "active" } };
const zoneResult = { success: true, errors: [], result: { id: zone, name: "jonathan-harris.online",
  status: "active", account: { id: account },
  plan: { legacy_id: "free", name: "Free Website", price: 0, currency: "USD", externally_managed: false },
} };
const graphResult = { data: { viewer: { zones: [{ zoneTag: zone, httpRequestsAdaptiveGroups: [{ count: 2 }] }] } } };
const urls = [`${api}/accounts/${account}/tokens/verify`, `${api}/zones/${zone}`, `${api}/graphql`];
const json = data => new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
const receipt = (status, observedDate = nowString.slice(0, 10)) => ({ ok: true, provider: lane, slotDate: observedDate, status });

function memory(item = policy) {
  let version = 1;
  const rows = new Map(item ? [[CRAWLER_STANDING_POLICY_KEY, { value: structuredClone(item), etag: "1" }]] : []);
  return {
    rows,
    async read(key) { return structuredClone(rows.get(key) ?? null); },
    async write(key, value, etag) {
      if ((rows.get(key)?.etag ?? null) !== etag) return false;
      rows.set(key, { value: structuredClone(value), etag: String(++version) });
      return true;
    },
  };
}
function run(store, options = {}) {
  const clock = options.when ?? nowString;
  return runWebsiteScheduledCollection({ provider: options.provider ?? lane, slotDate: clock.slice(0, 10) }, {
    env, store, now: () => Date.parse(clock), send: async () => { throw new Error("unexpected provider fetch"); }, ...options,
  });
}
function transport(out, replies = [tokenResult, zoneResult, graphResult], verify = urls[0]) {
  const expected = [verify, urls[1], urls[2]];
  const send = async (url, init) => {
    const idx = out.length;
    out.push(url);
    assert.equal(url, expected[idx]);
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.authorization, "Bearer " + bearer);
    assert.equal(init.method, idx < 2 ? "GET" : "POST");
    if (idx < 2) assert.equal(init.body, undefined);
    else {
      const query = JSON.parse(init.body).query;
      assert.match(query, /requestSource: "eyeball"/);
      assert.match(query, /clientRequestHTTPHost: "jonathan-harris.online"/);
      assert.match(query, /userAgent_like: "%GPTBot%"/);
      assert.doesNotMatch(query, /botDetectionIds/);
    }
    const response = replies[idx];
    if (typeof response === "function") return response();
    if (response instanceof Response) return response;
    return json(response);
  };
  return send;
}

test("W04 requalifies each scheduled slot with two fixed authenticated reads, one sample and no grant writes", async () => {
  const store = memory(), calls = [];
  const result = await Promise.all(Array.from({ length: 4 }, () => run(store, { send: transport(calls) })));
  assert.equal(result.filter(r => r.status === "retained").length, 1);
  assert.equal(result.filter(r => r.status === "duplicate").length, 3);
  assert.deepEqual(calls, urls);
  assert.ok(!store.rows.has(COLLECTION_APPROVAL_KEY));
  assert.deepEqual(store.rows.get(CRAWLER_STANDING_POLICY_KEY), { value: policy, etag: "1" });
  const next = "2026-12-28T21:17:00.000Z";
  const nextCalls = [];
  const emptyGraph = { data: { viewer: { zones: [{ zoneTag: zone, httpRequestsAdaptiveGroups: [] }] } } };
  assert.deepEqual(await run(store, { when: next, send: transport(nextCalls, [tokenResult, zoneResult, emptyGraph]) }),
    receipt("retained", next.slice(0, 10)));
  assert.deepEqual(nextCalls, urls);
  const [report] = await loadWebsiteCollectedObservations(next, { store });
  assert.equal(report.current.state, "not_observed_within_sample");
  assert.equal(report.current.value, null);
  assert.equal(report.current.method, "self-identified-gptbot-ua-adaptive-groups");
  assert.ok(!JSON.stringify(report).includes("verified-analytics-read-scope"));
  assert.ok(!JSON.stringify(report).includes(tokenId));
});

test("disabled standing mode, other sources, invalid policy and out-of-slot calls never use the standing credential", async () => {
  let sends = 0;
  const send = async () => { sends++; return json(tokenResult); };
  const enabled = memory();
  for (const when of window) assert.equal((await run(enabled, { when, send })).status, "unavailable");
  assert.equal((await run(enabled, { env: { ...env, WEBSITE_DISCOVERY_CF_UA_STANDING_RENEWAL_ENABLED: "" }, send })).reason, "approval_unavailable");
  assert.equal((await run(enabled, { provider: "cloudflare-crawler",
    env: { ...env, WEBSITE_DISCOVERY_CRAWLER_RECURRING_APPROVAL_REF: ownerApprovalRef }, send })).reason, "approval_unavailable");
  for (const bad of [
    null, { ...policy, scope: scope.replace("jonathan-harris.online", "elsewhere.example") },
    { ...policy, revoked: true }, { ...policy, ownerApprovalRef: "another-owner-ref" },
    { ...policy, accountId: "../other/" }, { ...policy, maxAnalyticsQueriesPerWeeklySlot: 2 },
    { ...policy, maxVerificationReadsPerWeeklySlot: "2" }, { ...policy, noAdditionalSpend: "true" },
    { ...policy, expiresAt: "2026-12-21T21:17:00.000Z" }, { ...policy, expiresAt: "2027-03-20T03:09:00.000Z" },
    { ...policy, expectedDailyAllowance: 1 },
  ]) {
    const store = memory(bad);
    assert.equal((await run(store, { send })).reason, "approval_unavailable");
    assert.equal([...store.rows.keys()].some(key => key.includes("/slots/")), false);
  }
  assert.equal(sends, 0);
  assert.equal(enabled.rows.size, 1);
});

test("live token and whole exact Free plan must be proven before requesting analytics; no fallback or replay", async () => {
  const changeToken = changes => ({ ...tokenResult, result: { ...tokenResult.result, ...changes } });
  const changeZone = changes => ({ ...zoneResult, result: { ...zoneResult.result, ...changes } });
  const changePlan = changes => changeZone({ plan: { ...zoneResult.result.plan, ...changes } });
  for (const [replies, reqs] of [
    [[changeToken({ status: "disabled" })], 1], [[changeToken({ id: zone })], 1],
    [[changeToken({ expires_on: "2026-12-21T21:17:00Z" })], 1], [[changeToken({ expires_on: "tomorrow" })], 1],
    [[changeToken({ not_before: "2026-12-21T21:17:01Z" })], 1],
    [[{ ...tokenResult, errors: [{ message: "credential rejected" }] }], 1],
    [[tokenResult, new Response(null, { status: 403 })], 2],
    [[tokenResult, changeZone({ account: { id: tokenId } })], 2],
    [[tokenResult, changeZone({ name: "unowned.example" })], 2], [[tokenResult, changeZone({ id: tokenId })], 2],
    [[tokenResult, changeZone({ status: "pending" })], 2], [[tokenResult, changeZone({ plan: null })], 2],
    [[tokenResult, changePlan({ legacy_id: "pro" })], 2], [[tokenResult, changePlan({ price: "0" })], 2],
    [[tokenResult, changePlan({ price: 9 })], 2], [[tokenResult, changePlan({ externally_managed: true })], 2],
    [[tokenResult, changePlan({ name: "Another Plan" })], 2],
  ]) {
    const store = memory(), calls = [];
    // A current legacy grant cannot become fallback if standing renewal is selected.
    await store.write(COLLECTION_APPROVAL_KEY, { schemaVersion: "website-discovery-owned-read-approvals/v1", sources: [
      { provider: lane, scope, ownerApprovalRef, entitlementEvidenceRef: "entitlement-receipt",
        permissionEvidenceRef: "read-only", noAdditionalSpend: true, readOnly: true, outputUseApproved: true,
        maxQueriesPerUtcDay: 1, checkedAt: "2026-12-21T21:00:00.000Z", expiresAt: "2026-12-22T05:00:00.000Z" },
    ] }, null);
    const send = transport(calls, replies);
    assert.equal((await run(store, { send })).reason, "approval_unavailable");
    assert.deepEqual(await run(store, { send }), receipt("duplicate"));
    assert.deepEqual(calls, urls.slice(0, reqs));
    assert.equal((await loadWebsiteCollectedObservations(nowString, { store })).length, 0);
  }
});

test("the explicit user token path never falls back to an account or broader token", async () => {
  const store = memory({ ...policy, tokenKind: "user" });
  const calls = [];
  const user = `${api}/user/tokens/verify`;
  assert.deepEqual(await run(store, { send: transport(calls, undefined, user) }), receipt("retained"));
  assert.deepEqual(calls, [user, ...urls.slice(1)]);
});

test("owner can revoke after durable claim or during either verification read; rotation and deadline also stop", async () => {
  for (const phase of ["claim", "verify", "zone", "window", "tokenExpiration", "runtimeRotation", "replace"]) {
    const store = memory(), calls = [];
    const localEnv = { ...env };
    let clock = Date.parse(nowString);
    const originalWrite = store.write;
    const revoke = async () => originalWrite(CRAWLER_STANDING_POLICY_KEY, { ...policy, revoked: true }, "1");
    const act = async () => {
      if (phase === "runtimeRotation") localEnv.WEBSITE_DISCOVERY_CF_ANALYTICS_TOKEN = "e".repeat(40);
      else if (phase === "window") clock = Date.parse("2026-12-21T21:45:00.000Z");
      else if (phase === "tokenExpiration") clock += 2000;
      else if (phase === "replace") await originalWrite(CRAWLER_STANDING_POLICY_KEY, policy, "1");
      else await revoke();
    };
    store.write = async (key, ...args) => {
      const result = await originalWrite(key, ...args);
      if (key.includes("/slots/") && phase === "claim") await act();
      return result;
    };
    const verify = async () => {
      if (phase === "verify") await act();
      return json(phase === "tokenExpiration" ?
        { ...tokenResult, result: { ...tokenResult.result, expires_on: "2026-12-21T21:17:01Z" } } : tokenResult);
    };
    const resolveZone = async () => {
      if (phase !== "verify" && phase !== "claim") await act();
      return json(zoneResult);
    };
    const options = { now: () => clock, env: localEnv, send: transport(calls, [verify, resolveZone, graphResult]) };
    assert.equal((await run(store, options)).reason, "approval_unavailable");
    assert.equal(calls.length, phase === "claim" ? 0 : phase === "verify" ? 1 : 2);
    assert.equal((await loadWebsiteCollectedObservations(nowString, { store })).length, 0);
    assert.equal([...store.rows.keys()].filter(key => key.includes("/slots/")).length, 1);
  }
});
