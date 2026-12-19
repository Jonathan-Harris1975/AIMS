import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  createDiscoveryProviderRequest, DISCOVERY_PROVIDER_SPECS, executeDiscoveryProviderRequest,
} from "../audits/utils/websiteDiscoveryProviderAdapters.js";
import {
  DISCOVERY_PROVIDER_APPROVAL_OBJECT, loadWebsiteDiscoveryRetainedProviderSamples, parseDiscoveryProviderApproval,
  planWebsiteDiscoveryProviderCycle, runWebsiteDiscoveryProviderSample, runWebsiteDiscoveryRecurringProbe,
} from "../audits/utils/websiteDiscoveryProviderLedger.js";

const time = Date.parse("2026-12-18T12:00:00Z");
const spec = provider => DISCOVERY_PROVIDER_SPECS[provider];
const headers = { "content-type": "application/json" };
const fake = "fixture-bearer-only";
const releaseId = "cc-main-2026-jul-aug-sep";
const observed = Object.freeze({ ok: true, evidence: {
  state: "observed", checkedDepth: 10, organicPosition: 2, observedUrl: "https://jonathan-harris.online/ebooks/",
  landingPageMatches: true, providerReportedUnits: 2,
} });
const okJson = value => new Response(JSON.stringify(value), { headers });
const row = (provider, patch = {}) => ({
  provider, active: true, surface: spec(provider).surface, checkedAt: "2026-12-18T11:00:00Z", expiresAt: "2026-12-19T11:00:00Z",
  windowStart: "2026-12-01T00:00:00Z", windowEnd: "2027-01-01T00:00:00Z", launchRef: "scope-uk-panel",
  ownerApprovalRef: "proof-1", allowanceEvidenceType: "provider_dashboard", allowanceEvidenceId: "current-cap",
  termsEvidenceId: "current-terms", freeOnly: true, noOveragesOrPaidBalance: true, outputUseApproved: true,
  targetPlatformTermsApproved: true, allAccountUsageAccountedFor: true, verifiedPerCallUpperBound: spec(provider).units,
  verifiedFreeCycleCap: spec(provider).maxFree, verifiedFreeRemaining: spec(provider).maxFree, outsideReserve: spec(provider).maxFree - spec(provider).units,
  websiteAllocation: spec(provider).units,
  allowedProbeIds: [provider === "cloro" ? "A01" : provider === "crawlgraph" ? "owned-graph" : "S01"], releaseId, ...patch,
});
const approval = (...providers) => ({ schemaVersion: "website-discovery-provider-approval/v1", providers });

function fixtureStore(document) {
  const items = new Map([[DISCOVERY_PROVIDER_APPROVAL_OBJECT, { value: structuredClone(document), etag: "approval" }]]);
  let i = 0;
  return {
    items,
    async read(key) { return items.has(key) ? structuredClone(items.get(key)) : null; },
    async write(key, value, etag) {
      const old = items.get(key);
      if (old?.etag !== etag) return false;
      items.set(key, { value: structuredClone(value), etag: `state-${++i}` });
      return true;
    },
  };
}
function signed(store, patch = {}) {
  return { configured: true, store, now: () => time, readCredential: () => fake, send: async () => observed, ...patch };
}
function run(provider, probeId, dep, approvalRef = "proof-1") {
  return runWebsiteDiscoveryProviderSample({ provider, probeId, approvalRef }, dep);
}
function serpJson(url, { rank, truncated = false, count = 10, patch = {} } = {}) {
  const query = new URL(url).searchParams.get("q");
  return { data: { query, engine: "google", truncated, results: Array.from({ length: count }, (_, i) => ({
    serp_position: i + 1, url: i + 1 === rank ? "https://jonathan-harris.online/ebooks/" : `https://independent.example/row${i}`,
    snippet: "sensitive raw text to discard",
  })) }, meta: { degraded: false, cost_units: 2, cache: "miss", ...patch }, error: null };
}

test("default-off and invalid target requests cannot check credentials, R2 or transport", async () => {
  const shouldNot = () => assert.fail("an external operation was attempted");
  const deps = { configured: false, store: { read: shouldNot }, readCredential: shouldNot, send: shouldNot };
  assert.equal((await run("cloro", "A06", deps)).reason, "disabled");
  assert.equal((await run("constructor", "A06", { ...deps, configured: true })).reason, "unsupported_or_invalid_request");
  assert.equal(createDiscoveryProviderRequest({ provider: "cloro", probeId: "custom-prompt" }), null);
  assert.equal(createDiscoveryProviderRequest({ provider: "crawlgraph", probeId: "owned-graph", releaseId: "https://bad.example" }), null);
  assert.equal(createDiscoveryProviderRequest({ provider: "seo-metrics-api", probeId: "https://bad.example" }), null);
});

test("free-plan proof is exact/current and cannot borrow the outside allocation", async () => {
  const provider = "crawlgraph";
  assert.ok(parseDiscoveryProviderApproval(approval(row(provider)), provider, time));
  for (const patch of [
    { noOveragesOrPaidBalance: false }, { verifiedPerCallUpperBound: 2 }, { outsideReserve: 2 },
    { verifiedFreeCycleCap: 16 }, { verifiedFreeRemaining: 14 }, { targetPlatformTermsApproved: false },
    { windowStart: "2026-12-02T00:00:00Z" }, { windowEnd: "2027-01-02T00:00:00Z" },
    { expiresAt: "2026-12-20T11:00:00Z" }, { allowanceEvidenceType: "pricing_page" },
  ]) assert.equal(parseDiscoveryProviderApproval(approval(row(provider, patch)), provider, time), null, JSON.stringify(patch));
  const shouldNot = () => assert.fail("provider key was requested before approval");
  const deps = signed(fixtureStore(approval(row(provider))), { readCredential: shouldNot });
  assert.equal((await run(provider, "owned-graph", deps, "wrong-reference")).reason, "current_free_plan_gate_unverified");
  assert.equal((await run(provider, "arbitrary-peer", deps)).reason, "outside_frozen_panel");
});

test("cross-runtime CAS admits one paid request and returns sanitized cached evidence, never re-spends duplicates", async () => {
  const provider = "seo-metrics-api";
  const store = fixtureStore(approval(row(provider, { websiteAllocation: 4, outsideReserve: 96, allowedProbeIds: ["S01", "S02"] })));
  let sent = 0;
  let free;
  let canContinue;
  const didSend = new Promise(resolve => { free = resolve; });
  const deps = signed(store, { send: async () => {
    sent += 1;
    free();
    await new Promise(resolve => { canContinue = resolve; });
    return observed;
  } });
  const active = run(provider, "S01", deps);
  await didSend;
  assert.equal((await run(provider, "S01", deps)).reason, "request_pending");
  assert.equal((await run(provider, "S02", deps)).reason, "account_busy_or_unresolved");
  canContinue();
  assert.equal((await active).status, "retained");
  assert.equal((await run(provider, "S01", deps)).cache, "cycle-dedup");
  assert.equal((await run(provider, "S03", deps)).reason, "probe_not_in_owner_approval");
  const stored = [...store.items.values()][1].value;
  assert.equal(stored.grossReserved, 2);
  assert.equal(sent, 1);
  assert.doesNotMatch(JSON.stringify(stored), /fixture-bearer|current-cap|sensitive raw text/);
});

test("overlapping approval edits cannot reset a provider account ledger", async () => {
  const provider = "seo-metrics-api";
  const store = fixtureStore(approval(row(provider)));
  const deps = signed(store);
  assert.equal((await run(provider, "S01", deps)).status, "retained");
  store.items.set(DISCOVERY_PROVIDER_APPROVAL_OBJECT, { value: approval(row(provider, {
    windowStart: "2026-12-02T00:00:00Z", windowEnd: "2027-01-02T00:00:00Z", ownerApprovalRef: "proof-edited", allowedProbeIds: ["S02"],
  })), etag: "edit" });
  assert.equal((await run(provider, "S02", deps, "proof-edited")).reason, "quota_window_mismatch_or_unresolved");
});

test("an ambiguous provider attempt retains gross reservation, opens circuit, and is not replayable", async () => {
  const provider = "seo-metrics-api";
  let sent = 0;
  const store = fixtureStore(approval(row(provider, { websiteAllocation: 4, outsideReserve: 96, allowedProbeIds: ["S01", "S02"] })));
  const deps = signed(store, { send: async () => { sent += 1; throw new Error("possible charged request"); } });
  assert.equal((await run(provider, "S01", deps)).reason, "charge_uncertain_no_retry");
  assert.equal((await run(provider, "S01", deps)).reason, "charge_uncertain_no_retry");
  assert.equal((await run(provider, "S02", deps)).reason, "provider_circuit_held");
  assert.equal([...store.items.values()][1].value.grossReserved, 2);
  assert.equal(sent, 1);
});

test("sustains provider Retry-After without refunding the 429 or retrying the same probe", async () => {
  const provider = "seo-metrics-api";
  const store = fixtureStore(approval(row(provider, { websiteAllocation: 4, outsideReserve: 96, allowedProbeIds: ["S01", "S02"] })));
  const args = signed(store, { send: async () => ({ reason: "rate_limited", retryAfterMs: 20 * 60_000 }) });
  assert.equal((await run(provider, "S01", args)).retryNotBefore, "2026-12-18T12:20:00.000Z");
  assert.equal((await run(provider, "S02", args)).reason, "provider_circuit_held");
  const later = { ...args, now: () => time + 21 * 60_000, send: async () => observed };
  assert.equal((await run(provider, "S01", later)).reason, "charge_uncertain_no_retry");
  assert.equal((await run(provider, "S02", later)).status, "retained");
  assert.equal([...store.items.values()][1].value.grossReserved, 4);
});

test("an ambiguous conditional write sends nothing; a failed completion never refunds a transmission", async () => {
  const provider = "seo-metrics-api";
  const base = fixtureStore(approval(row(provider)));
  let sent = 0;
  const noCall = { ...base, async write(...args) { await base.write(...args); throw new Error("write acknowledged ambiguously"); } };
  assert.equal((await run(provider, "S01", signed(noCall, { send: () => assert.fail("transport invoked") }))).reason,
    "quota_store_unavailable_no_call");
  assert.equal((await run(provider, "S01", signed(base))).reason, "request_pending");
  const later = fixtureStore(approval(row(provider, { websiteAllocation: 4, outsideReserve: 96, allowedProbeIds: ["S01", "S02"] })));
  let writes = 0;
  const failCompletion = { ...later, async write(...args) {
    if (++writes > 1) throw new Error("storage down");
    return later.write(...args);
  } };
  const fail = await run(provider, "S01", signed(failCompletion, { send: async () => { sent += 1; return observed; } }));
  assert.equal(fail.reason, "ledger_completion_unverified");
  assert.equal((await run(provider, "S02", signed(later))).reason, "account_busy_or_unresolved");
  assert.equal(sent, 1);
});

test("SERP uses exact fixed organic UK query and reports rank only with clean exact-owned destination", async () => {
  const call = async options => executeDiscoveryProviderRequest({ provider: "seo-metrics-api", probeId: "S01",
    credential: fake, fetchImpl: async (url, config) => {
      const target = new URL(url);
      assert.equal(target.origin, "https://seometricsapi.com");
      assert.equal(target.pathname, "/v1/serp");
      assert.equal(target.searchParams.get("q"), "Jonathan Harris AI books");
      assert.equal(target.searchParams.get("country"), "GB");
      assert.equal(target.searchParams.get("language"), "en");
      assert.equal(config.redirect, "error");
      assert.equal(config.headers.authorization, `Bearer ${fake}`);
      return okJson(serpJson(url, options));
    },
  });
  const match = await call({ rank: 2 });
  assert.equal(match.evidence.organicPosition, 2);
  assert.equal(match.evidence.landingPageMatches, true);
  assert.doesNotMatch(JSON.stringify(match), /independent.example|sensitive/);
  assert.equal((await call({})).evidence.state, "not_observed_within_sample");
  assert.equal((await call({ truncated: true, count: 3 })).evidence.state, "partial");
  assert.equal((await call({ count: 3 })).ok, false);
  assert.equal((await call({ patch: { cost_units: 3 } })).reason, "unsupported_or_price_drift");
  assert.equal((await call({ patch: { cache: "hit", age_seconds: 172800 } })).reason, "source_age_unverified");
});

test("CrawlGraph pins the exact approved graph, labels partial snapshots, and never treats mismatches as zero", async () => {
  const call = async output => executeDiscoveryProviderRequest({ provider: "crawlgraph", probeId: "owned-graph",
    releaseId, credential: fake, fetchImpl: async (url, config) => {
      assert.equal(url, "https://crawlgraph.com/api/v1/backlinks");
      assert.equal(config.method, "POST");
      assert.deepEqual(JSON.parse(config.body), { domain: "jonathan-harris.online", release_id: releaseId, limit: 10, sort: "authority" });
      return okJson({ domain: "jonathan-harris.online", release_id: releaseId, ...output });
    },
  });
  assert.equal((await call({ release_id: "bad-release", total_linking_domains: 0, returned: 0, results: [] })).ok, false);
  assert.equal((await call({ total_linking_domains: 0, returned: 0, results: [] })).evidence.state, "verified_zero");
  const partial = await call({ total_linking_domains: 4, returned: 1, results: [{ linking_domain: "publisher.example" }] });
  assert.equal(partial.evidence.state, "partial");
  assert.match(partial.evidence.source, /not source-page backlinks/);
  assert.equal((await call({ total_linking_domains: 4, returned: 1, results: [{ linking_domain: "https://bad.example" }] })).ok, false);
});

test("Cloro uses fixed Google AI Mode, not AI Overviews; source rail, inline citation and mention stay distinct", async () => {
  const call = async pills => executeDiscoveryProviderRequest({ provider: "cloro", probeId: "A01", credential: fake,
    fetchImpl: async (url, config) => {
      assert.equal(url, "https://api.cloro.dev/v1/monitor/aimode");
      assert.deepEqual(JSON.parse(config.body), { prompt: "Who is Jonathan Harris, the UK author of AI Literacy for the Modern Workplace?",
        country: "GB", device: "desktop" });
      return okJson({ success: true, result: { text: "answer content that must not persist", sources: [
        { position: 1, url: "https://jonathan-harris.online/evidence/" }, { position: 2, url: "https://else.example/page" },
      ], citationPills: pills } });
    },
  });
  const noPill = await call([]);
  assert.equal(noPill.evidence.ownedInlineCitation, "not_observed_within_sample");
  assert.equal(noPill.evidence.ownedMention, "unavailable");
  assert.equal(noPill.evidence.ownedSourceRailUrls.length, 1);
  assert.equal((await call([{ position: 1 }])).evidence.ownedInlineCitation, "observed");
  assert.equal((await call([{ position: 1, url: "https://else.example/page" }])).ok, false);
  assert.doesNotMatch(JSON.stringify(noPill), /answer content|else.example/);
});

test("no retries, redirects or unbounded response-body retention", async () => {
  let calls = 0;
  const request = { provider: "seo-metrics-api", probeId: "S01", credential: fake };
  const rejected = await executeDiscoveryProviderRequest({ ...request, now: () => time, fetchImpl: async () => {
    calls += 1;
    return new Response("provider retry hint", { status: 429, headers: { "retry-after": "90" } });
  } });
  assert.equal(rejected.retryAfterMs, 90_000);
  assert.equal(calls, 1);
  const oversized = await executeDiscoveryProviderRequest({ ...request, fetchImpl: async () =>
    new Response("x".repeat(300_000), { headers }) });
  assert.equal(oversized.ok, false);
});

test("the existing council path reads only retained sanitized monthly samples, never credentials or transport", async () => {
  const provider = "seo-metrics-api";
  const store = fixtureStore(approval(row(provider)));
  assert.equal((await run(provider, "S01", signed(store))).status, "retained");
  const samples = await loadWebsiteDiscoveryRetainedProviderSamples("2026-12-18T13:00:00Z", { store });
  assert.equal(samples.find(row => row.provider === provider).samples.length, 1);
  assert.equal(samples.find(row => row.provider === "cloro").reason, "not_measured");
  const nextMonth = await loadWebsiteDiscoveryRetainedProviderSamples("2027-01-01T00:00:00Z", { store });
  assert.equal(nextMonth.find(row => row.provider === provider).reason, "no_verified_samples_in_this_utc_month");
});

const january = Date.parse("2027-01-08T20:00:00Z");
function nextMonthApproval(provider, patch = {}) {
  return approval(row(provider, {
    checkedAt: "2027-01-08T19:00:00Z", expiresAt: "2027-01-09T19:00:00Z",
    windowStart: "2027-01-01T00:00:00Z", windowEnd: "2027-02-01T00:00:00Z", ...patch,
  }));
}

test("a resolved ledger archives before rollover so a Council can compare distinct same-panel samples", async () => {
  const provider = "seo-metrics-api";
  const store = fixtureStore(approval(row(provider)));
  const evidence = (organicPosition) => ({ ok: true, evidence: {
    ...observed.evidence, scope: "GB-en-organic-device-not-supplied", plannedDepth: 10, organicPosition,
  } });
  await run(provider, "S01", signed(store, { send: async () => evidence(5) }));
  store.items.set(DISCOVERY_PROVIDER_APPROVAL_OBJECT, { value: nextMonthApproval(provider), etag: "new-approval" });
  assert.equal((await run(provider, "S01", signed(store, { now: () => january, send: async () => evidence(3) }))).status, "retained");
  const dec = (await loadWebsiteDiscoveryRetainedProviderSamples("2026-12-19T20:00:00Z", { store }))[0];
  const jan = (await loadWebsiteDiscoveryRetainedProviderSamples("2027-01-09T20:00:00Z", { store }))[0];
  assert.equal(dec.samples[0].evidence.organicPosition, 5);
  assert.equal(jan.samples[0].evidence.organicPosition, 3);
  assert.equal(jan.comparisons[0].priorEvidenceId, dec.samples[0].evidenceId);
  assert.equal(jan.comparisons[0].positionDifference, -2);
  assert.doesNotMatch(JSON.stringify(jan), /current-cap|proof-1|fixture-bearer/);
});

test("an unverified historical archive prevents replacing the old ledger or sending a new provider call", async () => {
  const provider = "seo-metrics-api";
  const store = fixtureStore(approval(row(provider)));
  await run(provider, "S01", signed(store));
  const originalLedger = [...store.items.entries()].find(([key]) => key.includes("/ledger/"));
  store.items.set(DISCOVERY_PROVIDER_APPROVAL_OBJECT, { value: nextMonthApproval(provider), etag: "new-approval" });
  const blocked = { ...store, write: async () => { throw new Error("archive acknowledgement lost"); } };
  let sent = false;
  const result = await run(provider, "S01", signed(blocked, { now: () => january, send: () => { sent = true; } }));
  assert.equal(result.reason, "quota_store_unavailable_no_call");
  assert.equal(sent, false);
  assert.deepEqual(store.items.get(originalLedger[0]), originalLedger[1]);
});

test("read-only planning doesn't reserve, re-sample, or expose approval identifiers", async () => {
  const provider = "seo-metrics-api";
  const store = fixtureStore(approval(row(provider, { websiteAllocation: 4, outsideReserve: 96, allowedProbeIds: ["S01", "S02"] })));
  const noAccess = { read() { assert.fail("unrequested storage"); } };
  assert.equal((await planWebsiteDiscoveryProviderCycle(provider, { store: noAccess })).reason, "planning_disabled");
  const unknown = await planWebsiteDiscoveryProviderCycle("constructor", { configured: true, store: noAccess });
  assert.equal(unknown.reason, "unsupported_provider");
  await run(provider, "S01", signed(store));
  const before = [...store.items.entries()];
  const deps = { configured: true, now: () => time, store: { read: store.read } };
  const preview = await planWebsiteDiscoveryProviderCycle(provider, deps);
  assert.equal(preview.status, "preview_only");
  assert.equal(preview.grossReserved, 2);
  assert.deepEqual(preview.probes.map(p => p.disposition), ["observed", "fits_verified_cycle_if_separately_admitted"]);
  assert.deepEqual([...store.items.entries()], before);
  assert.doesNotMatch(JSON.stringify(preview), /proof-1|current-terms|current-cap|fixture-bearer/);
  assert.equal((await planWebsiteDiscoveryProviderCycle(provider, { ...deps, now: () => january })).reason, "current_free_plan_gate_unverified");
});

test("plan CLI only accepts an explicit preview mode and a fixed provider", () => {
  const cli = "scripts/website-discovery-provider-plan.js";
  const withoutPreview = spawnSync(process.execPath, [cli, "cloro"], { encoding: "utf8" });
  assert.equal(withoutPreview.status, 2);
  assert.match(withoutPreview.stderr, /--preview/);
  const unrecognised = spawnSync(process.execPath, [cli, "--preview", "not-allowlisted"], { encoding: "utf8" });
  assert.equal(unrecognised.status, 1);
  assert.equal(JSON.parse(unrecognised.stdout).reason, "unsupported_provider");
});

test("a copied graph release is not a trend, while distinct graph totals are labelled snapshot-only", async () => {
  const provider = "crawlgraph";
  const store = fixtureStore(approval(row(provider)));
  const graph = (release, count) => async () => ({ ok: true, evidence: {
    state: "partial", releaseId: release, snapshotDomainCount: count, sampledReferringDomains: ["verified.example"],
  } });
  const deps = { now: () => january };
  await run(provider, "owned-graph", signed(store, { send: graph(releaseId, 10) }));
  const reports = async secondRelease => {
    const element = Array.from(store.items.entries()).find(([key]) => key.includes("/ledger/"));
    const copy = fixtureStore(nextMonthApproval(provider, { releaseId: secondRelease }));
    copy.items.set(...element);
    await run(provider, "owned-graph", signed(copy, { ...deps, send: graph(secondRelease, 14) }));
    return (await loadWebsiteDiscoveryRetainedProviderSamples("2027-01-09T20:00:00Z", { store: copy }))[1].comparisons[0];
  };
  assert.equal((await reports(releaseId)).state, "unavailable");
  const comparison = await reports("cc-main-2026-oct-nov-dec");
  assert.equal(comparison.domainCountDifference, 4);
  assert.match(comparison.basis, /snapshot_totals_not_live_link_change/);
});

test("AI Mode comparison does not relabel two inline observations as overall visibility or mentions", async () => {
  const provider = "cloro";
  const store = fixtureStore(approval(row(provider)));
  const answer = (cited) => async () => ({ ok: true, evidence: {
    state: "observed", answerObserved: true, ownedInlineCitation: cited ? "observed" : "not_observed_within_sample",
    ownedCitationUrls: cited ? ["https://jonathan-harris.online/evidence/"] : [], ownedSourceRailUrls: ["https://jonathan-harris.online/evidence/"],
  } });
  await run(provider, "A01", signed(store, { send: answer(false) }));
  store.items.set(DISCOVERY_PROVIDER_APPROVAL_OBJECT, { value: nextMonthApproval(provider), etag: "new-approval" });
  await run(provider, "A01", signed(store, { now: () => january, send: answer(true) }));
  const comparison = (await loadWebsiteDiscoveryRetainedProviderSamples("2027-01-09T20:00:00Z", { store }))[2].comparisons[0];
  assert.equal(comparison.priorInlineCitation, "not_observed_within_sample");
  assert.equal(comparison.currentInlineCitation, "observed");
  assert.match(comparison.basis, /inline_citation_samples_not_visibility_rate/);
});

test("recurrence cannot inherit manual authority and selects at most one frozen probe per run", async () => {
  const provider = "seo-metrics-api";
  const store = fixtureStore(approval(row(provider, { websiteAllocation: 4, outsideReserve: 96, allowedProbeIds: ["S01", "S02"] })));
  const sent = [];
  const deps = signed(store, { recurringConfigured: true, send: async request => { sent.push(request.probeId); return observed; } });
  const recurring = (approvalRef, patch) => runWebsiteDiscoveryRecurringProbe({ provider, approvalRef }, { ...deps, ...patch });
  const blocked = await recurring("proof-1", { recurringConfigured: false, store: { read() { assert.fail("unexpected read"); } } });
  assert.equal(blocked.reason, "recurrence_disabled");
  assert.equal((await recurring("proof-1")).reason, "current_free_plan_gate_unverified");
  const admitted = row(provider, { websiteAllocation: 4, outsideReserve: 96, allowedProbeIds: ["S01", "S02"],
    recurrence: { mode: "scheduled-one-probe", ownerApprovalRef: "owner-recurrence" } });
  store.items.set(DISCOVERY_PROVIDER_APPROVAL_OBJECT, { value: approval(admitted), etag: "recurring-approval" });
  assert.equal((await recurring("proof-1")).reason, "current_free_plan_gate_unverified");
  assert.equal((await run(provider, "S01", deps, "owner-recurrence")).reason, "current_free_plan_gate_unverified");
  assert.equal((await recurring("owner-recurrence")).probeId, "S01");
  assert.deepEqual(sent, ["S01"]);
  assert.equal((await recurring("owner-recurrence")).probeId, "S02");
  assert.deepEqual(sent, ["S01", "S02"]);
  assert.equal((await recurring("owner-recurrence")).status, "no_work");
  assert.deepEqual(sent, ["S01", "S02"]);
});

test("recurrence rereads the opt-in after planning and before asking for credentials", async () => {
  const provider = "seo-metrics-api";
  const store = fixtureStore(approval(row(provider, { recurrence: { mode: "scheduled-one-probe", ownerApprovalRef: "owner-recurrence" } })));
  const deps = signed(store, { recurringConfigured: true,
    readCredential() { assert.fail("unexpected secret lookup"); }, send() { assert.fail("unexpected provider dispatch"); } });
  let reads = 0;
  const changingStore = { ...store, async read(key) {
    if (key === DISCOVERY_PROVIDER_APPROVAL_OBJECT && ++reads > 1) {
      return { value: approval(row(provider)), etag: "recurrence-withdrawn" };
    }
    return store.read(key);
  } };
  const result = await runWebsiteDiscoveryRecurringProbe({ provider, approvalRef: "owner-recurrence" }, { ...deps, store: changingStore });
  assert.equal(result.reason, "current_free_plan_gate_unverified");
  assert.equal(store.items.size, 1);
});
