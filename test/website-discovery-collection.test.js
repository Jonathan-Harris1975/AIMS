import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import {
  COLLECTION_APPROVAL_KEY, COLLECTION_ROOT, runWebsiteScheduledCollection, loadWebsiteCollectedObservations,
} from "../audits/utils/websiteDiscoveryCollection.js";
import { buildWebsiteDiscoveryEvidence, DISCOVERY_IMPORT_SCHEMA, DISCOVERY_ORIGIN } from "../audits/utils/websiteDiscoveryEvidence.js";
import { buildWebsiteAuditHtml } from "../audits/utils/websiteAuditCouncil.js";
import { makeWebsiteScheduledCollectionHandler } from "../services/ops/websiteScheduledCollection.js";

const slotDate = "2026-12-19";
const timestamp = `${slotDate}T12:15:00.000Z`;
const previousTimestamp = "2026-11-19T12:15:00.000Z";
const ownerRef = "owner-grant-1";
const cfZone = "a".repeat(32);
const cfToken = "b".repeat(40);
const gscToken = "c".repeat(40);
const scopeEmail = "example-reader@counter-fact.iam.gserviceaccount.com";
const fixtureKey = generateKeyPairSync("rsa", {
  modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const origin = DISCOVERY_ORIGIN + "/";
const env = {
  WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED: "true",
  WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED: "true",
  WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED: "true",
  SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED: "true",
  WEBSITE_DISCOVERY_SEO_RECURRING_APPROVAL_REF: ownerRef,
  WEBSITE_DISCOVERY_CLORO_RECURRING_APPROVAL_REF: ownerRef,
  WEBSITE_DISCOVERY_SERPAPI_RECURRING_APPROVAL_REF: ownerRef,
  WEBSITE_DISCOVERY_OPENPAGERANK_RECURRING_APPROVAL_REF: ownerRef,
  WEBSITE_DISCOVERY_CRAWLER_RECURRING_APPROVAL_REF: ownerRef,
  WEBSITE_DISCOVERY_CRAWLER_UA_RECURRING_APPROVAL_REF: ownerRef,
  WEBSITE_DISCOVERY_INDEX_RECURRING_APPROVAL_REF: ownerRef,
  WEBSITE_DISCOVERY_CF_ZONE_ID: cfZone,
  WEBSITE_DISCOVERY_CF_ANALYTICS_TOKEN: cfToken,
  WEBSITE_DISCOVERY_SEARCH_CONSOLE_CLIENT_EMAIL: scopeEmail,
  WEBSITE_DISCOVERY_SEARCH_CONSOLE_PRIVATE_KEY: fixtureKey,
};
const status = (provider, state, date = slotDate) => ({ ok: true, provider, slotDate: date, status: state });
const json = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
function ownerRow(provider, scope) {
  return { provider, scope, ownerApprovalRef: ownerRef, entitlementEvidenceRef: "verified-allowance",
    permissionEvidenceRef: "owner-gate", noAdditionalSpend: true, readOnly: true, outputUseApproved: true,
    checkedAt: "2026-12-19T11:00:00.000Z", expiresAt: "2026-12-20T02:00:00.000Z", maxQueriesPerUtcDay: 1 };
}
function memory() {
  let version = 0;
  const rows = new Map();
  const write = async (key, value, etag) => {
    const actual = rows.get(key)?.etag ?? null;
    if (etag !== actual) return false;
    rows.set(key, { etag: String(++version), value: structuredClone(value) });
    return true;
  };
  return { rows, write, read: async key => structuredClone(rows.get(key) ?? null) };
}
function run(provider, overrides = {}, date = slotDate) {
  return runWebsiteScheduledCollection({ provider, slotDate: date }, { env, now: () => Date.parse(timestamp), ...overrides });
}

test("an invalid Search Console signing key cannot claim a slot or acquire a token", async () => {
  const store = memory();
  await store.write(COLLECTION_APPROVAL_KEY, { schemaVersion: "website-discovery-owned-read-approvals/v1",
    sources: [ownerRow("google-index-inspection", `${origin}:inspect-root:${scopeEmail}`)] }, null);
  const result = await run("google-index-inspection", {
    store, env: { ...env, WEBSITE_DISCOVERY_SEARCH_CONSOLE_PRIVATE_KEY: "not-a-key" },
    acquireGoogleToken: async () => assert.fail("unexpected token acquisition"),
    send: async () => assert.fail("unexpected provider request"),
  });
  assert.equal(result.reason, "approval_unavailable");
  assert.equal(store.rows.size, 1);
});

test("master switch, provider switch and invalid/outdated slot all fail before storage or credentials", async () => {
  const store = { read() { assert.fail("no read"); }, write() { assert.fail("no write"); } };
  const send = () => assert.fail("no provider call");
  assert.equal((await run("seo-metrics-api", { store, send, env: {} })).reason, "disabled");
  assert.equal((await run("seo-metrics-api", { store, send, env: { ...env, WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED: "false" } })).reason, "disabled");
  assert.equal((await run("serpapi", { store, send, env: { ...env, SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED: "false" } })).reason, "disabled");
  assert.equal((await run("cloro", { store, send }, "2026-12-18")).reason, "invalid_slot");
  assert.equal((await run("not-allowlisted", { store, send })).reason, "invalid_slot");
});

test("Website and MAST gate each shared provider independently before storage", async () => {
  const cases = [
    ["serpapi", "openpagerank", "SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED", "readSharedSerpOrganic"],
    ["openpagerank", "serpapi", "SHARED_DISCOVERY_OPENPAGERANK_QUOTA_ENABLED", "readSharedOpenPageRank"],
  ];
  for (const [allowed, disabled, flag, method] of cases) {
    const selected = { ...env, SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED: "false", [flag]: "true" };
    const store = memory();
    let loads = 0, calls = 0;
    const loadShared = async () => {
      loads += 1;
      return { async [method]() {
        calls += 1;
        return { status: "unavailable" };
      } };
    };
    assert.equal((await run(disabled, { env: selected, store, loadShared })).reason, "disabled");
    assert.equal(store.rows.size, 0);
    assert.deepEqual([loads, calls], [0, 0]);
    assert.equal((await run(allowed, { env: selected, store, loadShared })).reason, "collection_unavailable");
    assert.deepEqual([loads, calls], [1, 1]);
    assert.equal(store.rows.size, 1);
  }
});

test("loss of the selected shared mode during the Website slot claim cannot dispatch", async () => {
  const selected = { ...env, SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED: "false", SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED: "true" };
  const underlying = memory();
  const store = { ...underlying, async write(...args) {
    const result = await underlying.write(...args);
    selected.SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED = "false";
    return result;
  } };
  const loadShared = async () => assert.fail("revoked shared mode must not load transport");
  assert.equal((await run("serpapi", { env: selected, store, loadShared })).reason, "disabled");
  assert.equal(underlying.rows.size, 1);
});

test("exact same-day attempts reserve once across replicas and an unknown result is never reissued", async () => {
  const store = memory();
  let sends = 0;
  const runLegacy = async received => {
    sends += 1; assert.deepEqual(received, { provider: "cloro", approvalRef: ownerRef });
    throw new Error("body and token never echoed");
  };
  const a = await Promise.all(Array.from({ length: 5 }, () => run("cloro", { store, runLegacy })));
  assert.equal(sends, 1);
  assert.equal(a.filter(row => row.status === "duplicate").length, 4);
  const failure = a.find(row => row.ok === false);
  assert.equal(failure.reason, "collection_unavailable");
  assert.ok(!JSON.stringify(failure).includes("body and token"));
  assert.deepEqual(await run("cloro", { store, runLegacy }), status("cloro", "duplicate"));
  assert.equal(sends, 1);
});

test("lost acknowledgement, expired day, missing approval and corrupted storage fail closed", async () => {
  let sends = 0;
  const runLegacy = async () => { sends++; return { status: "retained" }; };
  const underlying = memory();
  const store = { ...underlying, async write(...args) { await underlying.write(...args); throw new Error("timeout"); } };
  assert.equal((await run("seo-metrics-api", { store, runLegacy })).status, "unavailable");
  assert.equal((await run("seo-metrics-api", { store: underlying, runLegacy })).status, "duplicate");
  let clock = Date.parse(timestamp);
  const timed = memory();
  const timedStore = { ...timed, async write(...args) { const r = await timed.write(...args); clock = Date.parse("2026-12-20T00:00:00.000Z"); return r; } };
  assert.equal((await run("seo-metrics-api", { store: timedStore, now: () => clock, runLegacy })).reason, "slot_expired");
  assert.equal(sends, 0);
  const noDirect = () => assert.fail("unapproved receipt cannot call source");
  assert.equal((await run("cloudflare-crawler", { store: memory(), send: noDirect })).reason, "approval_unavailable");
  const wrong = memory();
  await wrong.write(COLLECTION_APPROVAL_KEY, { schemaVersion: "website-discovery-owned-read-approvals/v1",
    sources: [ownerRow("cloudflare-crawler", `${cfZone}:other-site.example:verified-detections`)] }, null);
  assert.equal((await run("cloudflare-crawler", { store: wrong, send: noDirect })).reason, "approval_unavailable");
});

test("shared quota bridge stores only fixed exact rank and vendor score, preserving original time and rejecting partial", async () => {
  const store = memory();
  const rows = Array.from({ length: 12 }, (_, i) => ({
    position: i + 1, title: "should-not-leak", snippet: "raw-data-private",
    link: i === 2 ? origin + "ebooks/" : `https://example.com/page${i}`,
  }));
  const loadShared = async () => ({
    async readSharedSerpOrganic(request) {
      assert.deepEqual(request, { lane: "website", query: "Jonathan Harris AI books", market: "GB", approvalRef: ownerRef });
      return { status: "observed", evidenceId: "shared-0124", observedAt: timestamp, evidence: { rows, partial: false } };
    },
    async readSharedOpenPageRank(request) {
      assert.deepEqual(request, { lane: "website", domain: "jonathan-harris.online", approvalRef: ownerRef });
      return { status: "observed", evidenceId: "shared-0125", observedAt: timestamp, evidence: { page_rank_decimal: 3.21, rank: 1250 } };
    },
  });
  assert.deepEqual(await run("serpapi", { store, loadShared }), status("serpapi", "retained"));
  assert.deepEqual(await run("openpagerank", { store, loadShared }), status("openpagerank", "retained"));
  const report = await loadWebsiteCollectedObservations(timestamp, { store });
  assert.deepEqual(report.map(row => [row.kind, row.current.value]), [["keyword", 3], ["authority", 3.21]]);
  const raw = JSON.stringify([...store.rows.values()]);
  for (const privateValue of ["raw-data-private", "should-not-leak", "example.com", ownerRef]) assert.ok(!raw.includes(privateValue));
  for (const [provider, evidence, observedAt, expected] of [
    ["serpapi", { rows, partial: true }, timestamp, "unavailable"],
    ["serpapi", { rows: rows.slice(0, 8) }, timestamp, "unavailable"],
    ["serpapi", { rows }, "2026-12-18T23:00:00.000Z", "no_work"],
    ["openpagerank", { page_rank_decimal: "3" }, timestamp, "unavailable"],
  ]) {
    const blank = memory();
    const fixture = async () => ({ status: "observed", observedAt, evidenceId: "shared-dead1", evidence });
    const result = await run(provider, { store: blank, loadShared: async () => ({
      readSharedSerpOrganic: fixture, readSharedOpenPageRank: fixture,
    }) });
    assert.equal(result.status, expected);
    assert.equal((await loadWebsiteCollectedObservations(timestamp, { store: blank })).length, 0);
  }
});

test("direct sources use fixed verified crawler detections and exact readonly Google property; distinct observations", async () => {
  const store = memory();
  await store.write(COLLECTION_APPROVAL_KEY, { schemaVersion: "website-discovery-owned-read-approvals/v1", sources: [
    ownerRow("cloudflare-crawler", `${cfZone}:jonathan-harris.online:verified-detections`),
    ownerRow("google-index-inspection", `${origin}:inspect-root:${scopeEmail}`),
  ] }, null);
  const outputs = [];
  const send = async (url, init) => {
    outputs.push(url);
    assert.equal(init.method, "POST"); assert.equal(init.redirect, "error"); assert.ok(init.signal);
    const body = JSON.parse(init.body);
    if (url === "https://api.cloudflare.com/client/v4/graphql") {
      assert.equal(init.headers.authorization, `Bearer ${cfToken}`);
      assert.match(body.query, /botDetectionIds_hasany: \[123815556,126255384\]/);
      assert.match(body.query, /clientRequestHTTPHost: "jonathan-harris.online"/);
      assert.match(body.query, /datetime_lt: "2026-12-19T00:00:00.000Z"/);
      assert.doesNotMatch(body.query, /userAgent/);
      return json({ data: { viewer: { zones: [{ zoneTag: cfZone, httpRequestsAdaptiveGroups: [{ count: 12 }] }] } } });
    }
    assert.equal(url, "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect");
    assert.equal(init.headers.authorization, `Bearer ${gscToken}`);
    assert.deepEqual(body, { siteUrl: origin, inspectionUrl: origin, languageCode: "en-GB" });
    return json({ inspectionResult: { inspectionResultLink: "https://private.example/record",
      indexStatusResult: { verdict: "PASS", googleCanonical: origin, referringUrls: ["https://private.example/referrer"] } } });
  };
  assert.deepEqual(await run("cloudflare-crawler", { store, send }), status("cloudflare-crawler", "retained"));
  assert.deepEqual(await run("google-index-inspection", { store, send, acquireGoogleToken: async () => gscToken }), status("google-index-inspection", "retained"));
  assert.equal(outputs.length, 2);
  const collected = await loadWebsiteCollectedObservations(timestamp, { store });
  const report = buildWebsiteDiscoveryEvidence({ origin: DISCOVERY_ORIGIN, generatedAt: timestamp, collected });
  assert.deepEqual(report.observations.map(row => [row.kind, row.current.value, row.provenance]),
    [["crawler", 12, "governed_collection"], ["indexing", 1, "governed_collection"]]);
  assert.equal(report.sourceStates.find(row => row.kind === "citation").status, "unavailable");
  assert.ok(!JSON.stringify(report).includes("private.example"));
  assert.ok(!JSON.stringify(report).includes(cfToken));
  const indexOnlyImport = { schemaVersion: DISCOVERY_IMPORT_SCHEMA, origin: DISCOVERY_ORIGIN, period: "2026-12",
    observations: [collected[1]] };
  assert.equal(buildWebsiteDiscoveryEvidence({ origin: DISCOVERY_ORIGIN, generatedAt: timestamp,
    imported: indexOnlyImport }).observations.length, 0);
});

test("empty or malformed direct evidence is unavailable; disallowed canonical is never indexed", async () => {
  for (const [provider, fixture] of [
    ["cloudflare-crawler", { data: { viewer: { zones: [{ zoneTag: cfZone, httpRequestsAdaptiveGroups: [] }] } } }],
    ["cloudflare-crawler", { errors: [{ message: "Bot Management permission required" }] }],
    ["cloudflare-crawler", { data: { viewer: { zones: [{ zoneTag: "b".repeat(32), httpRequestsAdaptiveGroups: [{ count: 0 }] }] } } }],
    ["google-index-inspection", { inspectionResult: { indexStatusResult: { indexingState: "INDEXING_ALLOWED", verdict: "PASS", googleCanonical: "https://external.example/" } } }],
    ["google-index-inspection", { inspectionResult: { indexStatusResult: { verdict: "VERDICT_UNSPECIFIED", indexingState: "INDEXING_ALLOWED" } } }],
  ]) {
    const store = memory();
    await store.write(COLLECTION_APPROVAL_KEY, { schemaVersion: "website-discovery-owned-read-approvals/v1", sources: [
      ownerRow("cloudflare-crawler", `${cfZone}:jonathan-harris.online:verified-detections`),
      ownerRow("google-index-inspection", `${origin}:inspect-root:${scopeEmail}`),
    ] }, null);
    assert.equal((await run(provider, { store, send: async () => json(fixture), acquireGoogleToken: async () => gscToken })).status, "unavailable");
    assert.deepEqual(await loadWebsiteCollectedObservations(timestamp, { store }), []);
  }
});

test("reads current and previous compatible observations without a provider call", async () => {
  const store = memory();
  const checked = value => ({ status: "observed", evidenceId: "quota-now", observedAt: timestamp, evidence: { page_rank_decimal: value } });
  const old = { status: "observed", evidenceId: "quota-previous", observedAt: previousTimestamp, evidence: { page_rank_decimal: 2.5 } };
  const now = () => Date.parse(previousTimestamp);
  await run("openpagerank", { store, now, loadShared: async () => ({ readSharedOpenPageRank: async () => old }) }, "2026-11-19");
  await run("openpagerank", { store, loadShared: async () => ({ readSharedOpenPageRank: async () => checked(3) }) });
  assert.equal([...store.rows.keys()].filter(k => k.startsWith(COLLECTION_ROOT + "/monthly/")).length, 2);
  const collected = await loadWebsiteCollectedObservations(timestamp, { store });
  const report = buildWebsiteDiscoveryEvidence({ origin: DISCOVERY_ORIGIN, generatedAt: timestamp, collected });
  assert.deepEqual(report.observations[0].comparison, { state: "observed", reason: "compatible_samples", difference: 0.5 });
});

test("mounted MAST handler needs both auth layers and never emits body/provider raw data", async t => {
  const schedulerToken = "t".repeat(40);
  let jobs = 0;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => req.get("Authorization") === "Bearer suite-fixture" ? next() : res.sendStatus(401));
  app.post("/ops/website-discovery/provider-recurring", makeWebsiteScheduledCollectionHandler({
    env: { ...env, WEBSITE_DISCOVERY_MAST_TOKEN: schedulerToken }, now: () => Date.parse(timestamp),
    run: async request => { jobs++; return { ...status(request.provider,
      request.provider === "cloro" ? "retained" : "no_work"), grant: ownerRef, evidence: "private" }; },
  }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/ops/website-discovery/provider-recurring`;
  async function call(body, headers = {}) {
    return fetch(url, { method: "POST", headers: { authorization: "Bearer suite-fixture",
      "X-AIMS-Website-Scheduler-Token": schedulerToken, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }
  assert.equal((await call({ provider: "cloro", slotDate }, { authorization: "Bearer bad" })).status, 401);
  assert.equal((await call({ provider: "cloro", slotDate }, { "X-AIMS-Website-Scheduler-Token": "wrong" })).status, 401);
  assert.equal((await call({ provider: "cloro", slotDate: "2026-12-18" })).status, 400);
  assert.equal((await call({ provider: "cloro", slotDate, ownerRef })).status, 400);
  const result = await call({ provider: "cloro", slotDate });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), status("cloro", "retained"));
  const noWork = await call({ provider: "cloudflare-self-identified-crawler", slotDate });
  assert.equal(noWork.status, 200);
  assert.deepEqual(await noWork.json(), status("cloudflare-self-identified-crawler", "no_work"));
  assert.equal((await call({ provider: "crawlgraph", slotDate }, { "X-AIMS-Website-Scheduler-Token": "wrong" })).status, 401);
  assert.equal((await call({ provider: "crawlgraph", slotDate, releaseId: "not-caller-supplied" })).status, 400);
  const graph = await call({ provider: "crawlgraph", slotDate });
  assert.equal(graph.status, 200);
  assert.deepEqual(await graph.json(), status("crawlgraph", "no_work"));
  assert.equal(jobs, 3);
});

// An all-plan Cloudflare query is a distinct User-Agent match sample. It does
// not obtain verified-bot status from a zone, a recognized substring or an API 200.
test("free crawler UA panel retains a separate nonzero count or unknown empty sample only", async () => {
  const provider = "cloudflare-self-identified-crawler";
  for (const [rows, expected] of [[[], null], [[{ count: 9 }], 9]]) {
    const store = memory();
    await store.write(COLLECTION_APPROVAL_KEY, { schemaVersion: "website-discovery-owned-read-approvals/v1", sources: [
      ownerRow(provider, `${cfZone}:jonathan-harris.online:self-identified-gptbot-ua-v1`),
    ] }, null);
    assert.deepEqual(await run(provider, { store, send: async (url, opts) => {
      assert.equal(url, "https://api.cloudflare.com/client/v4/graphql");
      const body = JSON.parse(opts.body);
      assert.match(body.query, /userAgent_like: "%GPTBot%"/);
      assert.match(body.query, /requestSource: "eyeball"/);
      assert.doesNotMatch(body.query, /botDetectionIds/);
      return json({ data: { viewer: { zones: [{ zoneTag: cfZone, httpRequestsAdaptiveGroups: rows }] } } });
    } }), status(provider, "retained"));
    const collected = await loadWebsiteCollectedObservations(timestamp, { store });
    const report = buildWebsiteDiscoveryEvidence({ origin: DISCOVERY_ORIGIN, generatedAt: timestamp, collected });
    assert.deepEqual(report.observations.map(row => [row.current.provider, row.unit, row.current.state, row.current.value]),
      [["cloudflare-self-identified-ua", "self-identified-user-agent-requests",
        expected == null ? "not_observed_within_sample" : "observed", expected]]);
    assert.equal(report.sourceStates.find(row => row.kind === "indexing").status, "unavailable");
    assert.equal(report.sourceStates.find(row => row.kind === "citation").status, "unavailable");
    const html = buildWebsiteAuditHtml({ websiteUrl: DISCOVERY_ORIGIN, sessionId: "fixture",
      generatedAt: timestamp, council: {}, stageReports: {}, websiteDiscovery: report });
    assert.match(html, /self-identified-user-agent-requests/);
    assert.match(html, /They are not verified bot identities/);
    assert.match(html, expected == null ? /not_observed_within_sample/ : />9<\/td>/);
  }
});

// Exercise the gap between an authorized R2 read and acknowledgement of the
// durable claim, and the second gap while a Google token is being acquired.
test("a revoked or rotated owned grant after CAS consumes the slot without collector traffic", async () => {
  const provider = "cloudflare-self-identified-crawler";
  const ownerGrant = ownerRow(provider, `${cfZone}:jonathan-harris.online:self-identified-gptbot-ua-v1`);
  for (const replacement of [
    [],
    [{ ...ownerGrant, permissionEvidenceRef: "rotated-proof-no-same-slot" }],
    [{ ...ownerGrant, expiresAt: "2026-12-20T03:00:00.000Z" }],
  ]) {
    const store = memory();
    const doc = { schemaVersion: "website-discovery-owned-read-approvals/v1", sources: [ownerGrant] };
    await store.write(COLLECTION_APPROVAL_KEY, doc, null);
    const gatedStore = { ...store, async write(key, value, etag) {
      const written = await store.write(key, value, etag);
      if (written && key.includes("/slots/")) {
        const old = await store.read(COLLECTION_APPROVAL_KEY);
        await store.write(COLLECTION_APPROVAL_KEY, { ...doc, sources: replacement }, old.etag);
      }
      return written;
    } };
    let calls = 0;
    const send = async () => { calls += 1; };
    const result = await run(provider, { store: gatedStore, send });
    assert.equal(result.reason, "approval_unavailable");
    assert.equal(calls, 0);
    const updated = await store.read(COLLECTION_APPROVAL_KEY);
    await store.write(COLLECTION_APPROVAL_KEY, doc, updated.etag);
    const repeats = await Promise.all(Array.from({ length: 3 }, () => run(provider, { store, send })));
    assert.ok(repeats.every(item => item.status === "duplicate"));
    assert.equal(calls, 0);
    assert.deepEqual(await loadWebsiteCollectedObservations(timestamp, { store }), []);
  }
});

test("revocation during Google token acquisition blocks the inspection and a regrant cannot replay it", async () => {
  const provider = "google-index-inspection", store = memory();
  const grant = ownerRow(provider, `${origin}:inspect-root:${scopeEmail}`);
  const source = { schemaVersion: "website-discovery-owned-read-approvals/v1", sources: [grant] };
  await store.write(COLLECTION_APPROVAL_KEY, source, null);
  let sends = 0, auth = 0;
  const send = async () => { sends += 1; };
  const acquireGoogleToken = async () => {
    auth += 1;
    const current = await store.read(COLLECTION_APPROVAL_KEY);
    await store.write(COLLECTION_APPROVAL_KEY, { ...source, sources: [] }, current.etag);
    return gscToken;
  };
  const result = await run(provider, { store, send, acquireGoogleToken });
  assert.equal(result.reason, "approval_unavailable");
  assert.equal(auth, 1);
  assert.equal(sends, 0);
  const current = await store.read(COLLECTION_APPROVAL_KEY);
  await store.write(COLLECTION_APPROVAL_KEY, source, current.etag);
  assert.equal((await run(provider, { store, send, acquireGoogleToken })).status, "duplicate");
  assert.equal(auth, 1);
  assert.equal(sends, 0);
});

test("an unrelated owned-source grant change does not revoke the exact admitted Cloudflare row", async () => {
  const provider = "cloudflare-self-identified-crawler", store = memory();
  const grant = ownerRow(provider, `${cfZone}:jonathan-harris.online:self-identified-gptbot-ua-v1`);
  const gscGrant = ownerRow("google-index-inspection", `${origin}:inspect-root:${scopeEmail}`);
  const source = { schemaVersion: "website-discovery-owned-read-approvals/v1", sources: [grant, gscGrant] };
  await store.write(COLLECTION_APPROVAL_KEY, source, null);
  const gatedStore = { ...store, async write(key, value, etag) {
    const written = await store.write(key, value, etag);
    if (written && key.includes("/slots/")) {
      const old = await store.read(COLLECTION_APPROVAL_KEY);
      await store.write(COLLECTION_APPROVAL_KEY, { ...source, sources: [grant] }, old.etag);
    }
    return written;
  } };
  let sends = 0;
  const result = await run(provider, { store: gatedStore, send: async () => {
    sends += 1;
    return json({ data: { viewer: { zones: [{ zoneTag: cfZone, httpRequestsAdaptiveGroups: [] }] } } });
  } });
  assert.equal(result.status, "retained");
  assert.equal(sends, 1);
});
