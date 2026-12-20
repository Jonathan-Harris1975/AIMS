import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { makePaidPrivateOrigin, PAID_ANALYSE } from "../services/redacted-analysis/paidPrivateOrigin.js";
import { PAID_ENDPOINT, PAID_MODE, PAID_MODEL } from "../services/redacted-analysis/paidProcessor.js";
import { SCHEMA } from "../services/redacted-analysis/policy.js";

const TOKEN = "synthetic-scoped-paid-relay-fixture-only";
const KEY = "synthetic-provider-integration-fixture-only";
const HOST = "aims.zeroth-kara.internal:18768";
const EPOCH = "616d9445-1a46-4e1e-aa1d-70cc9c0f3c2d";
const NOW = Date.UTC(2026, 11, 20);
const GRANT = { account: "a".repeat(32), bucket: "fixture-private-custody", epoch: EPOCH,
  slotCount: 1, opensAtMs: NOW - 1000, closesAtMs: NOW + 60000 };
const INPUT = { schema: SCHEMA, mode: PAID_MODE, acknowledged: true, text: "The fictional museum opens at nine." };
const DENY = (reason) => ({ schema: SCHEMA, ok: false, reason });
const ENDPOINT = {
  provider_name: "Amazon Bedrock", name: `Amazon Bedrock | ${PAID_MODEL}`, model_id: PAID_MODEL,
  tag: PAID_ENDPOINT, status: 0, supports_implicit_caching: false, service_tier: null,
  context_length: 131072, max_prompt_tokens: null, max_completion_tokens: 117964,
  supported_parameters: ["max_tokens", "reasoning"], native_tools: {},
  pricing: { prompt: "0.00000018", completion: "0.0000007", discount: 0 },
};

async function fixture(t, options = {}) {
  const calls = [];
  const objects = new Map();
  const server = makePaidPrivateOrigin({
    now: () => NOW, enabled: true, paidScopedToken: TOKEN, dedicatedOpenRouterKey: KEY,
    verifyPrivateIngress: async (args) => {
      assert.deepEqual(Object.keys(args).sort(), ["localAddress", "peerAddress", "signal"]);
      return args.localAddress === "127.0.0.1" && args.peerAddress === "127.0.0.1";
    },
    readReleaseAuthority: async () => {
      calls.push("authority");
      return {
        schema: "redacted-analysis-paid-release/v1", workspace: "hive-redacted-analysis", ledgerEpoch: EPOCH,
        minimumLedgerRevision: 0, checkedAtMs: NOW, soloOperatorAuthorized: true, privateIngress: true,
        paidModeExplicitlyEnabled: true, approvedDedicatedKeyOnly: true, prepaidOnlyNoTopUp: true,
        zdrOnlyNoSafetyRetention: true, sharedProviderOnly: true, loggingAndBroadcastsOff: true,
        onlyExactEndpointNoOverridesOrAddons: true, trustedClockAndLedgerContinuity: true,
      };
    },
    grant: GRANT,
    readVerifiedEvidence: async ({ grant, prefix }) => ({
      ...grant, prefix, schema: "hive-redacted-paid-custody/v1", checkedAtMs: NOW,
      dedicatedPrivateStandardBucket: true, independentSignedLiveReadback: true, indefiniteExactPrefixLock: true,
      applicationAndRestoreCannotWriteLock: true, readbackAndAdminIdentitiesAreSeparate: true, noOtherDataWriters: true,
      exclusiveManualGrantNoOverlap: true, verifiedStorageHeadroomAndOperationCeiling: true, trustedClock: true,
    }),
    sendOnce: async (command) => {
      const { Bucket, Key, Body, IfNoneMatch } = command.input;
      assert.equal(Bucket, GRANT.bucket);
      if (command.constructor.name === "PutObjectCommand") {
        assert.equal(IfNoneMatch, "*");
        assert.equal(objects.has(Key), false);
        const etag = '"' + (objects.size + 1).toString(16).padStart(32, "0") + '"';
        objects.set(Key, { etag, Body });
        calls.push(Key.endsWith("reservation.json") ? "reserve" : "settle");
        return { $metadata: { httpStatusCode: 200 }, ETag: etag };
      }
      assert.equal(command.constructor.name, "GetObjectCommand");
      const object = objects.get(Key);
      if (!object) throw Object.assign(new Error("missing"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
      return { $metadata: { httpStatusCode: 200 }, ETag: object.etag,
        ContentLength: object.Body.length, ContentType: "application/json", Body: Readable.from([object.Body]) };
    },
    transport: async (url, args) => {
      if (args.method === "GET") {
        assert.equal(args.headers.Authorization, undefined);
        const zdr = url.endsWith("/endpoints/zdr");
        calls.push(zdr ? "zdr" : "metadata");
        return Response.json({ data: zdr ? [{ ...ENDPOINT, safety_retention: false }] : { id: PAID_MODEL, endpoints: [ENDPOINT] } });
      }
      assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
      assert.equal(calls.at(-1), "reserve");
      assert.equal(args.headers.Authorization, `Bearer ${KEY}`);
      assert.deepEqual(JSON.parse(args.body).provider.only, [PAID_ENDPOINT]);
      calls.push("model");
      return Response.json({
        model: PAID_MODEL, usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.000032, is_byok: false },
        openrouter_metadata: { strategy: "direct", requested: PAID_MODEL, attempt: 1, is_byok: false,
          endpoints: { total: 1, available: [{ provider: "Amazon Bedrock", model: PAID_MODEL, selected: true }] } },
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "The museum opens at nine." } }],
      });
    },
    ...options,
  });
  assert.equal(server.listening, false);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const submit = ({ method = "POST", path = PAID_ANALYSE, raw = JSON.stringify(INPUT), headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port: server.address().port, method, path, headers: {
        Host: HOST, Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(raw), ...headers,
      } }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(Buffer.concat(chunks)) }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(raw);
    });
  return { submit, calls };
}

async function expect(result, status, data) {
  const response = await result;
  assert.equal(response.status, status);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.data, data);
}

test("exact paid HTTP contract reaches provider fixture only after custody then returns settled safe text", async (t) => {
  const f = await fixture(t);
  await expect(f.submit(), 200, { schema: SCHEMA, ok: true, result: "The museum opens at nine." });
  assert.deepEqual(f.calls, ["authority", "metadata", "zdr", "reserve", "model", "settle"]);
});

test("the free route, probe, query, wrong host and absent or wrong scoped token are concealed", async (t) => {
  const f = await fixture(t);
  for (const attempt of [
    { method: "GET", raw: "" }, { path: "/ops/redacted-analysis/analyse" },
    { path: "/ops/redacted-analysis/mesh-probe" }, { path: PAID_ANALYSE + "?x=1" },
    { headers: { Host: "public.example" } }, { headers: { Authorization: "" } },
    { headers: { Authorization: `Bearer ${KEY}` } },
  ]) await expect(f.submit(attempt), 404, DENY("invalid"));
  assert.deepEqual(f.calls, []);
});

test("unverified ingress, reused token or disabled mode never reads the account, ledger or provider", async (t) => {
  for (const [config, status, reason] of [
    [{ verifyPrivateIngress: async () => false }, 404, "invalid"],
    [{ verifyPrivateIngress: async () => { throw new Error("private verifier unavailable"); } }, 404, "invalid"],
    [{ dedicatedOpenRouterKey: TOKEN }, 404, "invalid"],
    [{ enabled: false }, 503, "disabled"],
  ]) {
    const f = await fixture(t, config);
    await expect(f.submit(), status, DENY(reason));
    assert.deepEqual(f.calls, []);
  }
});

test("rejected JSON, implicit choice, non-text and credential-like content cause no outbound call", async (t) => {
  const f = await fixture(t);
  const raw = (value) => JSON.stringify(value);
  for (const attempt of [
    { raw: '{"mode":"other",' + raw(INPUT).slice(1) }, { raw: raw({ ...INPUT, mode: "free" }) },
    { raw: raw({ ...INPUT, mode: undefined }) }, { raw: raw({ ...INPUT, text: { name: "file" } }) },
    { raw: raw({ ...INPUT, text: "x".repeat(8200) }) },
    { headers: { "Content-Type": "text/plain" } }, { headers: { "Content-Encoding": "gzip" } },
  ]) await expect(f.submit(attempt), 400, DENY("invalid"));
  await expect(f.submit({ raw: raw({ ...INPUT, text: ["password", "=", "x".repeat(16)].join(" ") }) }), 400, DENY("secret_detected"));
  assert.deepEqual(f.calls, []);
});

test("the immutable ledger controls upstream dispatch; no nominal workspace budget fallback", async (t) => {
  const f = await fixture(t);
  await expect(f.submit(), 200, { schema: SCHEMA, ok: true, result: "The museum opens at nine." });
  await expect(f.submit(), 429, DENY("quota_exhausted"));
  assert.deepEqual(f.calls, ["authority", "metadata", "zdr", "reserve", "model", "settle", "authority", "metadata", "zdr"]);
  const noGrant = await fixture(t, { grant: undefined });
  await expect(noGrant.submit(), 503, DENY("unverified"));
  assert.deepEqual(noGrant.calls, []);
});
