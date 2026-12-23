import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { preflightConfig } from "./fixtures/inference-key-fixture.js";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { makePaidAuthorityVerifier, makePaidR2Transport, makeVerifiedPaidRuntimeOrigin } from "../services/redacted-analysis/paidRuntimeDependencies.js";

const starting = Date.UTC(2026, 11, 20);
const grant = { account: "a".repeat(32), bucket: "hive-paid-zdr-custody",
  epoch: "bcd1ac99-6a7b-4bd4-b75c-bb7ae4e88888", slotCount: 1,
  opensAtMs: starting - 60_000, closesAtMs: starting + 60_000 };
const prefix = `hive-paid-zdr/v1/${grant.epoch}/`;
const runtime = {
  aimsRelease: "a".repeat(40), hiveRelease: "b".repeat(40),
  aimsDeployment: "bcd1ac99-6a7b-4bd4-b75c-bb7ae4e88889",
  hiveDeployment: "bcd1ac99-6a7b-4bd4-b75c-bb7ae4e88887",
};
const workspace = "bcd1ac99-6a7b-4bd4-b75c-bb7ae4e88886";
const trusted = generateKeyPairSync("ed25519");
const foreign = generateKeyPairSync("ed25519");

function fixture(options = {}) {
  const calls = [];
  let clock = starting;
  let clockAtResponse = starting;
  let last;
  const callbacks = makePaidAuthorityVerifier({
    grant, runtime, expectedWorkspaceId: workspace, dedicatedOpenRouterKey: "demo-not-a-production-token",
    r2AccessKeyId: "c".repeat(32), authorityPublicKey: trusted.publicKey.export({ format: "pem", type: "spki" }),
    now: () => clock,
    readSigned: async ({ purpose, challenge, binding, grant: readGrant, signal }) => {
      assert.equal(signal?.aborted, false);
      const payload = { schema: "hive-paid-online-attestation/v1", purpose, challenge,
        binding, grant: readGrant, evidence: { checkedAtMs: starting } };
      calls.push(payload);
      const raw = options.payload?.(structuredClone(payload)) ?? payload;
      const bytes = Buffer.from(JSON.stringify(raw));
      const signature = sign(null, bytes, options.signer ?? trusted.privateKey).toString("base64url");
      clock = clockAtResponse;
      if (options.replay && last) return last;
      last = { payload: bytes.toString("base64url"), signature };
      return last;
    },
    ...options.config,
  });
  return { callbacks, calls, latency: (ms) => { clockAtResponse = starting + ms; } };
}
const signal = () => new AbortController().signal;

test("release and custody responses are independently bound to a new challenge, exact account, grant and deployments", async () => {
  const { callbacks, calls } = fixture();
  const first = await callbacks.readReleaseAuthority({ signal: signal() });
  const second = await callbacks.readVerifiedEvidence({ grant, prefix, signal: signal() });
  assert.ok(Object.isFrozen(first) && Object.isFrozen(second));
  assert.deepEqual(first, { checkedAtMs: starting });
  assert.deepEqual(second, first);
  assert.notEqual(calls[0].challenge, calls[1].challenge);
  assert.deepEqual(calls.map(({ purpose }) => purpose), ["release", "custody"]);
  assert.equal(calls[0].binding.workspaceId, workspace);
  assert.ok(!JSON.stringify(calls).includes("demo-not-a-production-token"));
});

test("foreign, stale, replayed, wrong-grant, wrong-deployment release evidence fails closed", async () => {
  for (const options of [
    { signer: foreign.privateKey },
    { payload: (p) => ({ ...p, purpose: "custody" }) },
    { payload: (p) => ({ ...p, binding: { ...p.binding, aimsDeployment: workspace } }) },
    { payload: (p) => ({ ...p, grant: { ...p.grant, slotCount: 2 } }) },
    { payload: (p) => ({ ...p, evidence: { checkedAtMs: starting - 1 } }) },
    { payload: (p) => ({ ...p, evidence: { checkedAtMs: starting + 500 } }) },
  ]) await assert.rejects(fixture(options).callbacks.readReleaseAuthority({ signal: signal() }), /evidence unavailable/);
  const replay = fixture({ replay: true });
  await replay.callbacks.readReleaseAuthority({ signal: signal() });
  await assert.rejects(replay.callbacks.readReleaseAuthority({ signal: signal() }), /evidence unavailable/);
  const slow = fixture();
  slow.latency(10000);
  await assert.rejects(slow.callbacks.readReleaseAuthority({ signal: signal() }), /evidence unavailable/);
  assert.throws(() => fixture().callbacks.readVerifiedEvidence({ grant, prefix: "other/", signal: signal() }), /evidence unavailable/);
});

test("the data-plane adapter rejects other buckets, paths, commands, mutable writes and missing abort guards locally", () => {
  const credentials = { accessKeyId: "1".repeat(32), secretAccessKey: "2".repeat(64) };
  assert.equal(makePaidR2Transport({ grant: { ...grant, bucket: "metasystem" }, ...credentials }), null);
  assert.equal(makePaidR2Transport({ grant: { ...grant, closesAtMs: Date.UTC(2027, 0, 2) }, ...credentials }), null);
  const storage = makePaidR2Transport({ grant, ...credentials });
  assert.ok(storage);
  const path = prefix + "01/reservation.json";
  for (const command of [
    new DeleteObjectCommand({ Bucket: grant.bucket, Key: path }),
    new GetObjectCommand({ Bucket: "metasystem", Key: path }),
    new GetObjectCommand({ Bucket: grant.bucket, Key: prefix + "02/reservation.json" }),
    new GetObjectCommand({ Bucket: grant.bucket, Key: path, VersionId: "older" }),
    new PutObjectCommand({ Bucket: grant.bucket, Key: path, Body: Buffer.from("{}") }),
  ]) assert.throws(() => storage.sendOnce(command, { abortSignal: signal() }), /evidence unavailable/);
  assert.throws(() => storage.sendOnce(new GetObjectCommand({ Bucket: grant.bucket, Key: path })), /evidence unavailable/);
  storage.close();
});


test("composed production runtime cannot start without all of its independent boundaries", () => {
  const config = { enabled: true, grant, runtime, expectedWorkspaceId: workspace,
    dedicatedOpenRouterKey: "demo-not-a-production-token",
    keyPreflight: preflightConfig("demo-not-a-production-token", "paid", workspace), paidScopedToken: "operator-scope-test-fixture-only-fake",
    accessKeyId: "1".repeat(32), secretAccessKey: "2".repeat(64),
    authorityPublicKey: trusted.publicKey.export({ format: "pem", type: "spki" }),
    readSigned: async () => assert.fail("startup cannot read attestation or dispatch"),
    verifyPrivateIngress: async () => assert.fail("unmounted startup cannot verify ingress"),
  };
  for (const overrides of [{ enabled: false }, { keyPreflight: undefined }, { readSigned: undefined }, { verifyPrivateIngress: undefined },
    { secretAccessKey: config.paidScopedToken }, { paidScopedToken: config.secretAccessKey }]) {
    assert.equal(makeVerifiedPaidRuntimeOrigin({ ...config, ...overrides }), null);
  }
  const server = makeVerifiedPaidRuntimeOrigin(config);
  assert.ok(server);
  assert.equal(server.address(), null);
  server.close();
});
