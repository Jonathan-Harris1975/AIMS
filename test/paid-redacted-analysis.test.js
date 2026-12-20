import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { RESERVATION_NANOS, CAP_NANOS } from "../services/redacted-analysis/paidBudget.js";
import { HOLD_MS, LEDGER_SCHEMA, makePaidBudget } from "./fixtures/paid-budget-cas-fixture.js";
import { makePaidRedactedProcessor, PAID_ENDPOINT, PAID_MODE, PAID_MODEL } from "../services/redacted-analysis/paidProcessor.js";
import { SCHEMA } from "../services/redacted-analysis/policy.js";

const epoch = "616d9445-1a46-4e1e-aa1d-70cc9c0f3c2d";
const first = Date.parse("2026-12-31T23:59:50Z");
const fixture = { schema: SCHEMA, mode: PAID_MODE, acknowledged: true, text: "The fictional museum now opens at nine." };
const key = "fixture_only_never_a_production_credential";
const rejectedSyntheticText = ["password", "=", "x".repeat(16)].join(" ");
const fields = {
  soloOperatorAuthorized: true, privateIngress: true, paidModeExplicitlyEnabled: true,
  approvedDedicatedKeyOnly: true, prepaidOnlyNoTopUp: true, zdrOnlyNoSafetyRetention: true,
  sharedProviderOnly: true, loggingAndBroadcastsOff: true, onlyExactEndpointNoOverridesOrAddons: true,
  trustedClockAndLedgerContinuity: true,
};
const endpoint = {
  provider_name: "Amazon Bedrock", name: "Amazon Bedrock | openai/gpt-oss-120b", model_id: PAID_MODEL,
  tag: PAID_ENDPOINT, status: 0, supports_implicit_caching: false, service_tier: null,
  context_length: 131072, max_prompt_tokens: null, max_completion_tokens: 117964,
  supported_parameters: ["max_tokens", "reasoning"], native_tools: {},
  pricing: { prompt: "0.00000018", completion: "0.0000007", discount: 0 },
};
const receipt = {
  model: PAID_MODEL,
  usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.000032, is_byok: false },
  openrouter_metadata: { strategy: "direct", requested: PAID_MODEL, attempt: 1, is_byok: false,
    endpoints: { total: 1, available: [{ provider: "Amazon Bedrock", model: PAID_MODEL, selected: true }] } },
  choices: [{ finish_reason: "stop", message: { role: "assistant", content: "The museum opens at nine." } }],
};

function memory() {
  return {
    ledger: { schema: LEDGER_SCHEMA, epoch, revision: 0, updatedAtMs: first, settledAtMs: [], pending: null },
    eTag: () => '"' + String(1).padStart(32, "0") + '"',
    writes: [],
    async read() { return { eTag: this.eTag(), ledger: structuredClone(this.ledger) }; },
    async compareAndSet(version, value) {
      if (version !== this.eTag()) throw new Error("conditional write lost");
      this.ledger = structuredClone(value);
      this.eTag = () => '"' + String(value.revision + 1).padStart(32, "0") + '"';
      this.writes.push(structuredClone(value));
    },
  };
}

function fake({ mutate, proofPatch = {}, upstream, clock, storage, enabled = true } = {}) {
  const store = storage ?? memory();
  const now = () => clock?.value ?? first;
  const calls = [];
  const handler = makePaidRedactedProcessor({
    enabled, dedicatedOpenRouterKey: key, now, custody: makePaidBudget({ store, now }),
    readReleaseAuthority: async (context) => {
      assert.deepEqual(Object.keys(context), ["signal"]);
      return {
        schema: "redacted-analysis-paid-release/v1", workspace: "hive-redacted-analysis", ledgerEpoch: epoch,
        minimumLedgerRevision: 0, checkedAtMs: now(), ...fields, ...proofPatch,
      };
    },
    transport: async (url, options) => {
      calls.push({ url, options });
      if (url === "https://openrouter.ai/api/v1/chat/completions") {
        assert.ok(store.ledger.pending, "worst-case reservation must be durable before submission");
        assert.equal(options.redirect, "error");
        assert.equal(options.headers.Authorization, "Bearer " + key);
        const body = JSON.parse(options.body);
        assert.deepEqual(Object.keys(body), ["model", "stream", "max_tokens", "reasoning", "provider", "messages"]);
        assert.equal(body.model, PAID_MODEL);
        assert.equal(body.stream, false);
        assert.equal(body.max_tokens, 256);
        assert.deepEqual(body.reasoning, { effort: "low", exclude: true });
        assert.deepEqual(body.provider, { only: [PAID_ENDPOINT], order: [PAID_ENDPOINT], allow_fallbacks: false,
          require_parameters: true, data_collection: "deny", zdr: true, max_price: { prompt: 0.18, completion: 0.7, request: 0, image: 0 } });
        assert.deepEqual(body.messages[1], { role: "user", content: fixture.text });
        return upstream ? upstream(options) : Response.json(receipt);
      }
      assert.equal(options.method, "GET");
      assert.equal(options.headers.Authorization, undefined);
      const zdr = url === "https://openrouter.ai/api/v1/endpoints/zdr";
      if (!zdr) assert.equal(url, "https://openrouter.ai/api/v1/models/openai/gpt-oss-120b/endpoints");
      const list = [structuredClone(endpoint), { ...structuredClone(endpoint), tag: "amazon-bedrock" }];
      if (zdr) list.forEach((item) => { item.safety_retention = false; });
      const data = zdr ? list : { id: PAID_MODEL, endpoints: list };
      mutate?.(data, list, zdr);
      return Response.json({ data });
    },
  });
  return { handler, store, calls, posts: () => calls.filter(({ options }) => options.method === "POST").length };
}

test("default off, explicit paid choice, solo operator proof and safety restrictions run before storage or model I/O", async () => {
  assert.equal((await makePaidRedactedProcessor().analyse(fixture)).reason, "disabled");
  const disabled = fake({ enabled: false });
  assert.equal((await disabled.handler.analyse(fixture)).reason, "disabled");
  assert.equal(disabled.calls.length, 0);
  const f = fake();
  for (const bad of [{ ...fixture, mode: "free" }, { ...fixture, acknowledged: false },
    { ...fixture, provider: "extra" }, { ...fixture, text: "README https://invalid.example" },
    { ...fixture, text: "é".repeat(2049) }]) {
    assert.equal((await f.handler.analyse(bad)).reason, "invalid");
  }
  assert.equal((await f.handler.analyse({ ...fixture, text: rejectedSyntheticText })).reason, "secret_detected");
  assert.equal(f.calls.length, 0);
  for (const proofPatch of [...Object.keys(fields).map((name) => ({ [name]: false })),
    { workspace: "default" }, { checkedAtMs: first - 15001 }, { checkedAtMs: first + 1 }]) {
    const f = fake({ proofPatch });
    assert.equal((await f.handler.analyse(fixture)).reason, "unverified");
    assert.equal(f.calls.length, 0);
  }
});

test("price, endpoint, profile or public/ZDR evidence drift cannot reserve or send", async () => {
  for (const mutate of [
    (_data, [one]) => { one.pricing.prompt = "0.000000181"; },
    (_data, [one]) => { one.pricing.completion = "0.000000701"; },
    (_data, [one]) => { one.pricing.request = "0"; },
    (_data, [one]) => { one.pricing.discount = 0.1; },
    (_data, [one]) => { one.supports_implicit_caching = true; },
    (_data, [one]) => { one.context_length += 1; },
    (_data, [one]) => { one.max_completion_tokens += 1; },
    (_data, [one]) => { one.service_tier = "priority"; },
    (_data, [one]) => { one.native_tools.search = true; },
    (_data, [one], zdr) => { if (zdr) delete one.safety_retention; },
    (_data, [one], zdr) => { if (zdr) one.safety_retention = true; },
    (_data, list) => { list.push({ ...list[0], tag: PAID_ENDPOINT + "/future" }); },
    (data, _list, zdr) => { if (!zdr) data.id = "another/model"; },
  ]) {
    const f = fake({ mutate });
    assert.equal((await f.handler.analyse(fixture)).reason, "unverified");
    assert.equal(f.posts(), 0);
    assert.equal(f.store.writes.length, 0);
  }
});

test("calendar boundary and 32 days after settlement: full reservations, amount exact, no receipt refunds", async () => {
  const clock = { value: first };
  const f = fake({ clock });
  assert.equal(RESERVATION_NANOS, 106_167_760);
  assert.equal(Math.floor(CAP_NANOS / RESERVATION_NANOS), 9);
  for (let i = 0; i < 9; i += 1) assert.equal((await f.handler.analyse(fixture)).ok, true);
  clock.value = Date.parse("2027-01-01T00:00:01Z");
  assert.equal((await f.handler.analyse(fixture)).reason, "quota_exhausted");
  clock.value = first + HOLD_MS - 1;
  assert.equal((await f.handler.analyse(fixture)).reason, "quota_exhausted");
  assert.equal(f.posts(), 9);
  clock.value += 1;
  assert.equal((await f.handler.analyse(fixture)).ok, true);
  assert.equal(f.store.ledger.settledAtMs.length, 1);
  assert.equal(f.posts(), 10);
  assert.equal(f.store.writes.length, 20);
  const serializedLedger = JSON.stringify(f.store.writes);
  for (const content of [fixture.text, key, receipt.choices[0].message.content, PAID_MODEL]) {
    assert.equal(serializedLedger.includes(content), false);
  }
});

test("concurrent separate processors, shared durable ledger: only compare-and-set winner can submit", async () => {
  const storage = memory();
  let permit;
  const job = new Promise((resolve) => { permit = resolve; });
  let entered;
  const pending = new Promise((resolve) => { entered = resolve; });
  const firstProcess = fake({ storage, upstream: async () => { entered(); await job; return Response.json(receipt); } });
  const secondProcess = fake({ storage });
  const firstAttempt = firstProcess.handler.analyse(fixture);
  await pending;
  assert.equal((await secondProcess.handler.analyse(fixture)).reason, "unverified");
  assert.equal(secondProcess.posts(), 0);
  permit();
  assert.equal((await firstAttempt).ok, true);
  assert.equal(firstProcess.posts(), 1);
  const executions = await Promise.all([firstProcess.handler.analyse(fixture), secondProcess.handler.analyse(fixture)]);
  assert.equal(executions.filter((value) => value.ok).length, 1);
  assert.equal(firstProcess.posts() + secondProcess.posts(), 2);
});

test("missing, corrupt, wildcard, stale or unconfirmed commit fail closed", async () => {
  for (const breakStore of [
    (store) => { store.ledger = null; },
    (store) => { store.eTag = () => "*"; },
    (store) => { store.ledger.epoch = "26b90f3d-8665-4f41-aa16-18718c85a5e3"; },
    (store) => { store.ledger.updatedAtMs += 1; },
    (store) => { store.ledger.unknown = true; },
    (store) => { store.compareAndSet = async () => {}; },
    (store) => { store.compareAndSet = async () => { throw new Error("unconfirmed CAS"); }; },
  ]) {
    const storage = memory();
    breakStore(storage);
    const f = fake({ storage });
    assert.equal((await f.handler.analyse(fixture)).reason, "unverified");
    assert.equal(f.posts(), 0);
  }
  const stale = fake({ proofPatch: { minimumLedgerRevision: 1 } });
  assert.equal((await stale.handler.analyse(fixture)).reason, "unverified");
  assert.equal(stale.posts(), 0);
});

test("provider error, missing receipt, wrong route, excess usage or uncertain settlement hard-lock across restart", async () => {
  for (const upstream of [
    () => { throw new Error("network uncertainty"); },
    () => Response.json({}, { status: 402 }),
    () => Response.json({}),
    () => Response.json({ ...receipt, usage: { ...receipt.usage, cost: 0.106167761 } }),
    () => Response.json({ ...receipt, usage: { ...receipt.usage, completion_tokens: 257 } }),
    () => Response.json({ ...receipt, usage: { ...receipt.usage, is_byok: true } }),
    () => Response.json({ ...receipt, openrouter_metadata: { ...receipt.openrouter_metadata, attempt: 2 } }),
  ]) {
    const f = fake({ upstream });
    assert.equal((await f.handler.analyse(fixture)).reason, "processor_unavailable");
    assert.equal(f.posts(), 1);
    assert.ok(f.store.ledger.pending);
    const afterRestart = fake({ storage: f.store, clock: { value: first + 2 * HOLD_MS } });
    assert.equal((await afterRestart.handler.analyse(fixture)).reason, "unverified");
    assert.equal(afterRestart.posts(), 0);
  }
});

test("verified settlement is charged even if content is withheld and clocks cannot be used to bypass quota", async () => {
  const clock = { value: first };
  const f = fake({ clock, upstream: async () => {
    clock.value += 1000;
    return Response.json({ ...receipt, choices: [{ finish_reason: "stop", message: {
      role: "assistant", content: rejectedSyntheticText,
    } }] });
  } });
  assert.equal((await f.handler.analyse(fixture)).reason, "processor_unavailable");
  assert.equal(f.store.ledger.pending, null);
  assert.deepEqual(f.store.ledger.settledAtMs, [first + 1000]);
  clock.value = first;
  assert.equal((await f.handler.analyse(fixture)).reason, "unverified");
  assert.equal(f.posts(), 1);
});

let http;
let url;
const surface = fake();
before(async () => {
  // Synthetic loopback adapter exercises the owner request/response shape and
  // real Node HTTP framing without mounting the production UI or service.
  http = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/ops/redacted-analysis/paid/analyse" || req.headers.authorization !== "Bearer fixture") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const result = await surface.handler.analyse(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(result));
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${http.address().port}/ops/redacted-analysis/paid/analyse`;
});
after(async () => { if (http) await new Promise((resolve) => http.close(resolve)); });

test("synthetic HTTP operator entry: anonymous denied, explicit paid request returns bounded no-store result", async () => {
  assert.equal((await fetch(url, { method: "POST", body: JSON.stringify(fixture) })).status, 404);
  assert.equal(surface.posts(), 0);
  const response = await fetch(url, {
    method: "POST", headers: { Authorization: "Bearer fixture", "Content-Type": "application/json" }, body: JSON.stringify(fixture),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { schema: SCHEMA, ok: true, result: "The museum opens at nine." });
  assert.equal(surface.posts(), 1);
});
