import assert from "node:assert/strict";
import test from "node:test";
import { runWebsiteScheduledCollection } from "../audits/utils/websiteDiscoveryCollection.js";
import {
  crawlGraphScheduledCredentialFingerprint, DISCOVERY_PROVIDER_APPROVAL_OBJECT,
  loadWebsiteDiscoveryRetainedProviderSamples, runWebsiteDiscoveryProviderSample,
} from "../audits/utils/websiteDiscoveryProviderLedger.js";
import { executeDiscoveryProviderRequest } from "../audits/utils/websiteDiscoveryProviderAdapters.js";

const releaseId = "cc-main-2026-jul-aug-sep";
const nextReleaseId = "cc-main-2026-aug-sep-oct";
const accountKey = "synthetic-crawlgraph-fixture";
const ledgerKey = "audits/evidence/website-discovery/providers/v1/ledger/crawlgraph.json";
const defaultEnv = {
  WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED: "true",
  WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED: "true",
  WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED: "true",
  WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_ENABLED: "true",
  WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_APPROVAL_REF: "explicit-crawl-recurring",
  CRAWLGRAPH_API_KEY: accountKey,
};

function setup(t, { date = "2026-12-18T09:41:00Z", reply, onReserve } = {}) {
  let time = Date.parse(date);
  let revision = 0;
  const state = new Map();
  const env = { ...defaultEnv };
  const now = () => time;
  const store = {
    read: async key => structuredClone(state.get(key) ?? null),
    async write(key, value, etag) {
      if ((state.get(key)?.etag ?? null) !== (etag ?? null)) return false;
      state.set(key, { value: structuredClone(value), etag: String(++revision) });
      if (key === ledgerKey && value.entries.at(-1).state === "reserved") onReserve?.(state, env);
      return true;
    },
  };
  const proof = patch => {
    const observed = new Date(now() - 60 * 60_000);
    const end = new Date(observed);
    observed.setUTCDate(1);
    observed.setUTCHours(0, 0, 0, 0);
    end.setUTCMonth(end.getUTCMonth() + 1, 1);
    end.setUTCHours(0, 0, 0, 0);
    return {
      provider: "crawlgraph", surface: "common-crawl-domain-graph", active: true, freeOnly: true,
      noOveragesOrPaidBalance: true, outputUseApproved: true, targetPlatformTermsApproved: true,
      allAccountUsageAccountedFor: true, ownerApprovalRef: "separate-owner-manual", allowanceEvidenceType: "provider_api_readback",
      allowanceEvidenceId: "readback-allowance", termsEvidenceId: "reviewed-terms",
      windowStart: observed.toISOString(), windowEnd: end.toISOString(),
      checkedAt: new Date(now() - 60 * 60_000).toISOString(), expiresAt: new Date(now() + 60 * 60_000).toISOString(),
      verifiedFreeCycleCap: 15, verifiedFreeRemaining: 4, verifiedPerCallUpperBound: 1, outsideReserve: 3, websiteAllocation: 1,
      releaseId, allowedProbeIds: ["owned-graph"],
      recurrence: { mode: "scheduled-one-probe", ownerApprovalRef: defaultEnv.WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_APPROVAL_REF,
        retentionApproved: true, credentialFingerprint: crawlGraphScheduledCredentialFingerprint(accountKey) },
      ...patch,
    };
  };
  const approve = (patch = {}) => state.set(DISCOVERY_PROVIDER_APPROVAL_OBJECT,
    { value: { schemaVersion: "website-discovery-provider-approval/v1", providers: [proof(patch)] }, etag: String(++revision) });
  approve();
  const transport = t.mock.fn(async (url, options) => {
    assert.equal(url, "https://crawlgraph.com/api/v1/backlinks");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer " + accountKey);
    const body = JSON.parse(options.body);
    const activeRelease = state.get(DISCOVERY_PROVIDER_APPROVAL_OBJECT).value.providers[0].releaseId;
    assert.deepEqual(body, { domain: "jonathan-harris.online", release_id: activeRelease, limit: 10, sort: "authority" });
    assert.equal(state.get(ledgerKey).value.entries.at(-1).state, "reserved");
    assert.equal(state.get(ledgerKey).value.grossReserved, 1);
    return reply ? reply() : Response.json({ domain: body.domain, release_id: activeRelease,
      total_linking_domains: 2, returned: 1, results: [{ linking_domain: "example.org", num_hosts: 1 }] });
  });
  const slot = () => new Date(now()).toISOString().slice(0, 10);
  const run = () => runWebsiteScheduledCollection({ provider: "crawlgraph", slotDate: slot() }, {
    env, now, store, runCrawlGraph: (request, deps) => runWebsiteDiscoveryProviderSample(request, {
      ...deps, send: args => executeDiscoveryProviderRequest({ ...args, fetchImpl: transport }),
    }),
  });
  return { state, env, now, store, approve, proof, run, transport, advance: to => { time = Date.parse(to); } };
}

test("W03 is disabled by default, checks the exact Friday UTC window, and consumes no quota without four free units", async t => {
  const cases = [
    { flag: false, expected: "disabled" },
    { date: "2026-12-18T09:39:59.999Z", expected: "invalid_slot" },
    { date: "2026-12-18T10:10:00.000Z", expected: "invalid_slot" },
    { date: "2026-12-19T09:41:00Z", expected: "invalid_slot" },
    { proof: { verifiedFreeRemaining: 3 }, expected: "approval_unavailable" },
    { proof: { allowedProbeIds: ["competitor"] }, expected: "approval_unavailable" },
    { proof: { recurrence: null }, expected: "approval_unavailable" },
    { changedKey: true, expected: "approval_unavailable" },
  ];
  for (const scenario of cases) {
    const h = setup(t, { date: scenario.date });
    if (scenario.flag === false) delete h.env.WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_ENABLED;
    if (scenario.proof) h.approve(scenario.proof);
    if (scenario.changedKey) h.env.CRAWLGRAPH_API_KEY = "different-synthetic-key";
    assert.equal((await h.run()).reason, scenario.expected);
    assert.equal(h.transport.mock.callCount(), 0);
    assert.equal(h.state.has(ledgerKey), false);
  }
});

test("one exact owned-host request is retained, no repeat same release across resets, new release needs independent evidence", async t => {
  const h = setup(t);
  const results = await Promise.all([h.run(), h.run(), h.run()]);
  assert.deepEqual(results.map(result => result.status).sort(), ["duplicate", "duplicate", "retained"]);
  assert.equal(h.transport.mock.callCount(), 1);
  h.advance("2027-01-08T09:41:00Z");
  h.approve();
  assert.equal((await h.run()).status, "no_work");
  assert.equal(h.transport.mock.callCount(), 1);
  h.advance("2027-01-15T09:41:00Z");
  h.approve({ releaseId: nextReleaseId });
  assert.equal((await h.run()).status, "retained");
  assert.equal(h.transport.mock.callCount(), 2);
  const evidence = (await loadWebsiteDiscoveryRetainedProviderSamples(new Date(h.now()).toISOString(), { store: h.store }))
    .find(row => row.provider === "crawlgraph");
  assert.equal(evidence.samples[0].evidence.releaseId, nextReleaseId);
  assert.equal(evidence.comparisons[0].basis, "same_owned_domain_different_graph_snapshot_totals_not_live_link_change");
});

test("uncertain scheduled release is not retried through a new slot or billing cycle", async t => {
  const h = setup(t, { reply: () => { throw new Error("uncertain outbound fixture"); } });
  assert.equal((await h.run()).status, "unavailable");
  assert.equal((await h.run()).status, "duplicate");
  h.advance("2027-01-08T09:41:00Z");
  h.approve();
  assert.equal((await h.run()).status, "no_work");
  assert.equal(h.transport.mock.callCount(), 1);
});

test("a changed exact release grant after reservation vetoes transport without replay and settles as not sent", async t => {
  let changed = false;
  const h = setup(t, { onReserve: records => {
    if (changed) return;
    changed = true;
    records.get(DISCOVERY_PROVIDER_APPROVAL_OBJECT).value.providers[0].releaseId = nextReleaseId;
  } });
  assert.equal((await h.run()).status, "unavailable");
  assert.equal(h.state.get(ledgerKey).value.entries[0].state, "not_sent");
  assert.equal((await h.run()).status, "duplicate");
  assert.equal(h.transport.mock.callCount(), 0);
  h.advance("2027-01-08T09:41:00Z");
  h.approve({ releaseId: nextReleaseId });
  assert.equal((await h.run()).status, "retained");
  assert.equal(h.transport.mock.callCount(), 1);
});

test("a real-shaped legacy manual receipt suppresses repeat collection even after subsequent billing rollovers", async t => {
  const h = setup(t);
  const manual = await runWebsiteDiscoveryProviderSample({
    provider: "crawlgraph", probeId: "owned-graph", approvalRef: "separate-owner-manual",
  }, { configured: true, store: h.store, now: h.now, readCredential: () => accountKey,
    send: args => executeDiscoveryProviderRequest({ ...args, fetchImpl: h.transport }),
  });
  assert.equal(manual.status, "retained");
  // Simulate a production ledger written before the new metadata existed.
  delete h.state.get(ledgerKey).value.knownGraphReleases;
  h.advance("2027-01-08T09:41:00Z");
  h.approve();
  assert.equal((await h.run()).status, "no_work");
  assert.equal(h.transport.mock.callCount(), 1);
  h.advance("2027-01-15T09:41:00Z");
  h.approve({ releaseId: nextReleaseId });
  assert.equal((await h.run()).status, "retained");
  assert.equal(h.transport.mock.callCount(), 2);
  h.advance("2027-02-05T09:41:00Z");
  h.approve();
  assert.equal((await h.run()).status, "no_work");
  assert.equal(h.transport.mock.callCount(), 2);
});

test("after reservation a reduced free allowance, expired slot, or disabled gate blocks the provider before transmission", async t => {
  for (const veto of ["quota", "slot", "flag", "key"]) {
    let h;
    h = setup(t, { onReserve: (records, env) => {
      if (veto === "quota") records.get(DISCOVERY_PROVIDER_APPROVAL_OBJECT).value.providers[0].verifiedFreeRemaining = 3;
      if (veto === "slot") h.advance("2026-12-18T10:10:00Z");
      if (veto === "flag") env.WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_ENABLED = "false";
      if (veto === "key") env.CRAWLGRAPH_API_KEY = "rotated-synthetic-credential";
    } });
    assert.equal((await h.run()).status, "unavailable", veto);
    assert.equal(h.transport.mock.callCount(), 0, veto);
    assert.equal(h.state.get(ledgerKey).value.entries[0].state, "not_sent", veto);
    assert.equal(h.state.get(ledgerKey).value.grossReserved, 1, veto);
  }
});
