import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";
import { startPaidRuntimeLaunch } from "../services/redacted-analysis/paidRuntimeLaunch.js";

const current = Date.UTC(2026, 11, 20);
const id = "bcd1ac99-6a7b-4bd4-b75c-bb7ae4e88888";
const sha = "a".repeat(40);
const keys = generateKeyPairSync("ed25519");
const staged = {
  ENABLED: "true", REGION: "fra", ORG_ID: id, SERVICE_ID: id, AIMS_SHA: sha, HIVE_SHA: "b".repeat(40),
  AIMS_DEPLOYMENT: id, HIVE_DEPLOYMENT: id, BIND_IPV4: "10.4.0.1",
  HIVE_PEER_IPV4: "10.4.0.2", AUTHORITY_IPV4: "10.4.0.3", AUTHORITY_TOKEN: "fixture-authority-only-not-a-secret-abc",
  AUTHORITY_PUBLIC_KEY: keys.publicKey.export({ format: "pem", type: "spki" }),
  RELAY_TOKEN: "fixture-relay-only-not-a-secret-abc", PROVIDER_KEY: "fixture-provider-only-not-a-secret",
  WORKSPACE_ID: id, BUDGET_GUARDRAIL_ID: id,
  PROVIDER_KEY_SHA256: createHash("sha256").update("fixture-provider-only-not-a-secret").digest("hex"),
  R2_ACCOUNT: "a".repeat(32), R2_ACCESS_KEY_ID: "c".repeat(32), R2_SECRET_ACCESS_KEY: "d".repeat(64),
  GRANT_EPOCH: id, GRANT_SLOTS: "1", GRANT_OPEN_MS: String(current - 1000), GRANT_CLOSE_MS: String(current + 30000),
};
const env = { NODE_ENV: "production", KOYEB_SERVICE_PRIVATE_DOMAIN: "aims.zeroth-kara.internal",
  KOYEB_PORT_18768_PROTOCOL: "tcp", KOYEB_REGION: "fra", KOYEB_ORGANIZATION_ID: id, KOYEB_SERVICE_ID: id, KOYEB_GIT_SHA: sha,
  KOYEB_REGIONAL_DEPLOYMENT_ID: id,
  ...Object.fromEntries(Object.entries(staged).map(([key, value]) => ["AIMS_REDACTED_PAID_" + key, value])) };
const interfaces = () => ({ eth0: [{ family: "IPv4", internal: false, address: "10.4.0.1" }] });

test("off, wrong deployment, shared probe, public binding and token reuse never open a port or read evidence", () => {
  for (const overrides of [{ AIMS_REDACTED_PAID_ENABLED: "false" }, { NODE_ENV: "test" }, { KOYEB_REGION: "eu" },
    { KOYEB_GIT_SHA: "e".repeat(40) }, { KOYEB_REGIONAL_DEPLOYMENT_ID: undefined },
    { KOYEB_REGIONAL_DEPLOYMENT_ID: "bcd1ac99-6a7b-4bd4-b75c-bb7ae4e88889" }, { KOYEB_PORT_18768_PROTOCOL: "http" }, { AIMS_REDACTED_MESH_PROBE_ENABLED: "true" },
    { AIMS_REDACTED_PAID_BIND_IPV4: "0.0.0.0" }, { AIMS_REDACTED_PAID_HIVE_PEER_IPV4: "192.0.2.1" },
    { AIMS_REDACTED_PAID_AUTHORITY_IPV4: "10.4.0.1" }, { AIMS_REDACTED_PAID_AUTHORITY_TOKEN: staged.RELAY_TOKEN },
    { OPENROUTER_API_KEY: staged.PROVIDER_KEY }, { AIMS_REDACTED_PAID_BUDGET_GUARDRAIL_ID: "" }, { AIMS_REDACTED_PAID_AUTHORITY_PUBLIC_KEY: "absent" }]) {
    assert.equal(startPaidRuntimeLaunch({ env: { ...env, ...overrides }, publicPort: 3000, interfaces,
      requestOnce: () => assert.fail("authority must not be contacted"), now: () => current }), null);
  }
});

test("private authority request is fixed, does not follow redirects and invalid evidence prevents listening", async () => {
  for (const statusCode of [200, 302]) {
    const outcomes = [];
    let calls = 0;
    const launch = startPaidRuntimeLaunch({ env, publicPort: 3000, interfaces, now: () => current, report: (x) => outcomes.push(x),
      requestOnce(options, reply) {
        calls++;
        assert.equal(options.hostname, "10.4.0.3");
        assert.equal(options.port, 18769);
        assert.equal(options.path, "/ops/redacted-analysis/paid/lease");
        assert.equal(options.agent, false);
        assert.equal(options.headers.Authorization, "Bearer " + staged.AUTHORITY_TOKEN);
        const emitter = new EventEmitter();
        emitter.end = (body) => {
          const args = JSON.parse(body);
          assert.deepEqual(Object.keys(args), ["purpose", "challenge", "binding", "grant"]);
          assert.equal(args.purpose, "release");
          assert.ok(!body.includes(staged.PROVIDER_KEY) && !body.includes(staged.RELAY_TOKEN));
          const raw = Buffer.from(JSON.stringify({ schema: "hive-paid-online-attestation/v1", ...args,
            evidence: { checkedAtMs: current, paidModeExplicitlyEnabled: false } }));
          const responseBody = Buffer.from(JSON.stringify({ payload: raw.toString("base64url"),
            signature: sign(null, raw, keys.privateKey).toString("base64url") }));
          const response = Readable.from([responseBody], { objectMode: false });
          response.statusCode = statusCode;
          response.headers = { "content-type": "application/json", "content-length": String(responseBody.length) };
          response.headersDistinct = { "content-type": ["application/json"] };
          reply(response);
        };
        return emitter;
      },
    });
    assert.equal(await launch.ready, false);
    await launch.stop();
    assert.deepEqual(outcomes, ["authority_unavailable"]);
    assert.equal(calls, 1);
  }
});

test("a signed launch proof cannot replace the dedicated key preflight", async () => {
  const outcomes = [];
  let providerReads = 0;
  const launch = startPaidRuntimeLaunch({
    env, publicPort: 3000, interfaces, now: () => current, report: (x) => outcomes.push(x),
    transport: async (url, options) => {
      providerReads++;
      assert.equal(url, "https://openrouter.ai/api/v1/key");
      assert.equal(options.method, "GET");
      assert.equal(options.headers.Authorization, "Bearer " + staged.PROVIDER_KEY);
      return Response.json({ data: {} }); // Missing identity, budget and privacy evidence.
    },
    requestOnce(_options, reply) {
      const emitter = new EventEmitter();
      emitter.end = (body) => {
        const args = JSON.parse(body);
        const evidence = { schema: "redacted-analysis-paid-release/v1", workspace: "hive-redacted-analysis",
          ledgerEpoch: id, minimumLedgerRevision: 0, checkedAtMs: current,
          soloOperatorAuthorized: true, privateIngress: true, paidModeExplicitlyEnabled: true,
          approvedDedicatedKeyOnly: true, prepaidOnlyNoTopUp: true, zdrOnlyNoSafetyRetention: true,
          sharedProviderOnly: true, loggingAndBroadcastsOff: true, onlyExactEndpointNoOverridesOrAddons: true,
          trustedClockAndLedgerContinuity: true };
        const raw = Buffer.from(JSON.stringify({ schema: "hive-paid-online-attestation/v1", ...args, evidence }));
        const responseBody = Buffer.from(JSON.stringify({ payload: raw.toString("base64url"),
          signature: sign(null, raw, keys.privateKey).toString("base64url") }));
        const response = Readable.from([responseBody], { objectMode: false });
        response.statusCode = 200;
        response.headers = { "content-type": "application/json", "content-length": String(responseBody.length) };
        response.headersDistinct = { "content-type": ["application/json"] };
        reply(response);
      };
      return emitter;
    },
  });
  assert.ok(launch);
  assert.equal(await launch.ready, false);
  await launch.stop();
  assert.deepEqual(outcomes, ["authority_unavailable"]);
  assert.equal(providerReads, 1);
});
