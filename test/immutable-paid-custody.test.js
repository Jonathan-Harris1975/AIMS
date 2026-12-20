import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { makeImmutablePaidCustody } from "../services/redacted-analysis/immutablePaidCustody.js";
import { makePaidRedactedProcessor, PAID_ENDPOINT, PAID_MODE, PAID_MODEL } from "../services/redacted-analysis/paidProcessor.js";
import { SCHEMA } from "../services/redacted-analysis/policy.js";

const start = Date.parse("2026-12-19T23:57:00Z");
const grant = { account: "1".repeat(32), bucket: "isolated-offline-fixture", epoch: "837130ac-0de9-4f3f-9be2-fde2b9deec3e",
  slotCount: 2, opensAtMs: start - 10, closesAtMs: start + 90_000 };
const prefix = `hive-paid-zdr/v1/${grant.epoch}/`;
const authority = { ledgerEpoch: grant.epoch };
const eTag = '"' + "f".repeat(32) + '"';
const proof = {
  schema: "hive-redacted-paid-custody/v1", ...grant, prefix, checkedAtMs: start,
  dedicatedPrivateStandardBucket: true, independentSignedLiveReadback: true, indefiniteExactPrefixLock: true,
  applicationAndRestoreCannotWriteLock: true, readbackAndAdminIdentitiesAreSeparate: true, noOtherDataWriters: true,
  exclusiveManualGrantNoOverlap: true, verifiedStorageHeadroomAndOperationCeiling: true, trustedClock: true,
};

function error(status, name) {
  return Object.assign(new Error("fixture"), { name, $metadata: { httpStatusCode: status } });
}

function createFixture({ source = new Map(), clock = { value: start }, patched, sendFault } = {}) {
  const calls = [];
  const sendOnce = async (command) => {
    calls.push(command);
    const p = command.input;
    assert.equal(p.Bucket, grant.bucket);
    assert.ok(p.Key.startsWith(prefix));
    const fault = sendFault?.(command, source, clock);
    if (fault) throw fault;
    if (command instanceof GetObjectCommand) {
      if (!source.has(p.Key)) throw error(404, "NoSuchKey");
      const body = Buffer.from(source.get(p.Key));
      return {
        $metadata: { httpStatusCode: 200 }, ETag: eTag, ContentType: "application/json", ContentLength: body.length,
        Body: Readable.from([body]),
      };
    }
    assert.ok(command instanceof PutObjectCommand);
    assert.equal(p.IfNoneMatch, "*");
    assert.equal(p.IfMatch, undefined);
    assert.equal(p.StorageClass, "STANDARD");
    assert.equal(p.ContentType, "application/json");
    if (source.has(p.Key)) throw error(409, "ObjectLockedByBucketPolicy");
    source.set(p.Key, p.Body.toString("utf8"));
    return { $metadata: { httpStatusCode: 200 }, ETag: eTag };
  };
  const instance = () => makeImmutablePaidCustody({
    grant, sendOnce, now: () => clock.value, readVerifiedEvidence: async (request) => {
      assert.deepEqual(Object.keys(request), ["grant", "prefix", "signal"]);
      assert.equal(request.prefix, prefix);
      return { ...proof, checkedAtMs: clock.value, ...patched };
    },
  });
  return { custody: instance(), instance, calls, source, clock };
}

test("no default adapter, bare prefixed bucket, proof or foreign epoch can access custody", async () => {
  assert.equal(makeImmutablePaidCustody(), null);
  assert.equal(makeImmutablePaidCustody({ grant: { ...grant, slotCount: 10 }, sendOnce() {}, readVerifiedEvidence() {} }), null);
  assert.equal(makeImmutablePaidCustody({ grant: { ...grant, bucket: "metasystem" }, sendOnce() {}, readVerifiedEvidence() {} }), null);
  for (const patched of [
    { indefiniteExactPrefixLock: false }, { independentSignedLiveReadback: false },
    { readbackAndAdminIdentitiesAreSeparate: false }, { noOtherDataWriters: false }, { exclusiveManualGrantNoOverlap: false },
    { applicationAndRestoreCannotWriteLock: false }, { verifiedStorageHeadroomAndOperationCeiling: false },
    { dedicatedPrivateStandardBucket: false }, { checkedAtMs: start - 10_000 }, { account: "2".repeat(32) },
    { bucket: "other-bucket" }, { opensAtMs: start }, { slotCount: 1 }, { prefix: "parent-path-only/" },
  ]) {
    const f = createFixture({ patched });
    assert.equal((await f.custody.reserve(authority)).status, "unverified");
    assert.equal(f.calls.length, 0);
  }
  const f = createFixture();
  assert.equal((await f.custody.reserve({ ledgerEpoch: "not-from-operator" })).status, "unverified");
  assert.equal(f.calls.length, 0);
});

test("finite immutable slots cannot be refunded, reset, forged or reused after restart", async () => {
  const f = createFixture();
  const first = await f.custody.reserve(authority);
  assert.equal(first.status, "reserved");
  const other = f.instance();
  await assert.rejects(other.settle(authority, first), /unverified/);
  await assert.rejects(f.custody.settle(authority, { ...first }), /unverified/);
  assert.equal((await other.reserve(authority)).status, "unverified");
  await f.custody.settle(authority, first);
  await assert.rejects(f.custody.settle(authority, first), /unverified/);
  const second = await other.reserve(authority);
  assert.equal(second.status, "reserved");
  await other.settle(authority, second);
  assert.equal((await f.instance().reserve(authority)).status, "quota_exhausted");
  f.clock.value = grant.closesAtMs + 32 * 86_400_000;
  assert.equal((await f.instance().reserve(authority)).status, "unverified");
  assert.deepEqual([...f.source.keys()], [
    prefix + "01/reservation.json", prefix + "01/settlement.json",
    prefix + "02/reservation.json", prefix + "02/settlement.json",
  ]);
  for (const body of f.source.values()) assert.deepEqual(Object.keys(JSON.parse(body)),
    ["schema", "kind", "epoch", "slot", "amountNanos", "nonce", "atMs"]);
});

test("two concurrent reserve attempts have one acknowledged winner; never recover a 409 or 412 by GET", async () => {
  const f = createFixture();
  const outcomes = await Promise.allSettled([f.custody.reserve(authority), f.instance().reserve(authority)]);
  assert.equal(outcomes.filter((r) => r.status === "fulfilled" && r.value.status === "reserved").length, 1);
  assert.equal(f.source.size, 1);
  for (const status of [409, 412]) {
    const g = createFixture({
      sendFault: (command) => command instanceof PutObjectCommand ? error(status, "FixtureConflict") : undefined,
    });
    await assert.rejects(g.custody.reserve(authority));
    assert.equal(g.calls.at(-1).constructor, PutObjectCommand);
    assert.equal(g.calls.filter((c) => c instanceof PutObjectCommand).length, 1);
  }
});

test("lost ACK, wrong readback, missing bucket and orphaned restored state close the grant", async () => {
  const ack = createFixture({ sendFault(command, source) {
    if (!(command instanceof PutObjectCommand) || source.has(command.input.Key)) return;
    source.set(command.input.Key, command.input.Body.toString("utf8"));
    return error(503, "LostAcknowledgement");
  } });
  await assert.rejects(ack.custody.reserve(authority));
  assert.equal(ack.calls.at(-1).constructor, PutObjectCommand);
  assert.equal((await ack.instance().reserve(authority)).status, "unverified");
  assert.equal(ack.source.size, 1);
  const badReadback = createFixture({ sendFault(command, source) {
    if (command instanceof GetObjectCommand && source.has(command.input.Key)) source.set(command.input.Key, "{}");
  } });
  await assert.rejects(badReadback.custody.reserve(authority), /unverified/);
  const noBucket = createFixture({ sendFault: () => error(404, "NoSuchBucket") });
  await assert.rejects(noBucket.custody.reserve(authority), /unverified/);
  assert.equal(noBucket.calls.filter((c) => c instanceof PutObjectCommand).length, 0);
  const g = createFixture();
  const pass = await g.custody.reserve(authority);
  await g.custody.settle(authority, pass);
  g.source.delete(prefix + "01/reservation.json");
  await assert.rejects(g.instance().reserve(authority), /unverified/);
});

test("evidence expiry while awaiting confirmation cannot yield a paid dispatch capability", async () => {
  const f = createFixture({ sendFault(command, _source, clock) {
    if (command instanceof PutObjectCommand) clock.value += 10_001;
  } });
  await assert.rejects(f.custody.reserve(authority), /unverified/);
  assert.equal((await f.instance().reserve(authority)).status, "unverified");
});

test("paid operator core uses proved immutable custody without a shared-storage fallback", async () => {
  const f = createFixture();
  let posts = 0;
  const text = "Fictional synthetic stage matinee.";
  const input = { schema: SCHEMA, mode: PAID_MODE, acknowledged: true, text };
  const endpoint = { provider_name: "Amazon Bedrock", model_id: PAID_MODEL, name: "Amazon Bedrock | openai/gpt-oss-120b",
    tag: PAID_ENDPOINT, status: 0, service_tier: null, supports_implicit_caching: false,
    safety_retention: false, context_length: 131072, max_prompt_tokens: null, max_completion_tokens: 117964,
    native_tools: {}, supported_parameters: ["max_tokens", "reasoning"], pricing: { prompt: "0.00000018", completion: "0.0000007", discount: 0 } };
  const dependencies = {
    enabled: true, dedicatedOpenRouterKey: "fictional_key_for_offline_tests", now: () => start,
    readReleaseAuthority: async () => ({
      schema: "redacted-analysis-paid-release/v1", workspace: "hive-redacted-analysis", ledgerEpoch: grant.epoch,
      minimumLedgerRevision: 0, checkedAtMs: start, soloOperatorAuthorized: true, privateIngress: true,
      paidModeExplicitlyEnabled: true, approvedDedicatedKeyOnly: true, prepaidOnlyNoTopUp: true, zdrOnlyNoSafetyRetention: true,
      sharedProviderOnly: true, loggingAndBroadcastsOff: true, onlyExactEndpointNoOverridesOrAddons: true, trustedClockAndLedgerContinuity: true,
    }),
    transport: async (url, options) => {
      if (options.method === "GET") return Response.json({
        data: url.endsWith("/endpoints/zdr") ? [endpoint] : { id: PAID_MODEL, endpoints: [endpoint] },
      });
      const slot = posts + 1;
      assert.ok(f.source.has(prefix + `0${slot}/reservation.json`));
      assert.ok(!f.source.has(prefix + `0${slot}/settlement.json`));
      posts += 1;
      if (posts === 2) throw new Error("outcome ambiguous");
      return Response.json({
        model: PAID_MODEL, usage: { is_byok: false, cost: 0.000012, prompt_tokens: 50, completion_tokens: 5 },
        openrouter_metadata: { strategy: "direct", requested: PAID_MODEL, attempt: 1, is_byok: false,
          endpoints: { total: 1, available: [{ selected: true, model: PAID_MODEL, provider: "Amazon Bedrock" }] } },
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Matinee." } }],
      });
    },
  };
  assert.equal((await makePaidRedactedProcessor(dependencies).analyse(input)).reason, "unverified");
  assert.equal(posts, 0);
  const candidate = makePaidRedactedProcessor({ ...dependencies, custody: f.custody });
  assert.equal((await candidate.analyse(input)).result, "Matinee.");
  assert.equal((await candidate.analyse(input)).reason, "processor_unavailable");
  const restarted = makePaidRedactedProcessor({ ...dependencies, custody: f.instance() });
  assert.equal((await restarted.analyse(input)).reason, "unverified");
  assert.equal(posts, 2);
  assert.ok(![...f.source.values()].some((entry) => entry.includes(text) || entry.includes("Matinee")));
});
