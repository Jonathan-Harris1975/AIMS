import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { exactKeys } from "./policy.js";
import { CAP_NANOS, RESERVATION_NANOS } from "./paidBudget.js";
import { makePaidPrivateOrigin } from "./paidPrivateOrigin.js";
import { validPreflightConfig, verifyInferenceKeyPreflight } from "./inferenceKeyPreflight.js";

const ATTESTATION = "hive-paid-online-attestation/v1";
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
const ACCOUNT = /^[0-9a-f]{32}$/;
const BUCKET = "hive-paid-zdr-custody";
const LEASE_MS = 10_000;
const base64url = /^[a-zA-Z0-9_-]+$/;
const denied = () => new Error("paid runtime evidence unavailable");

function validGrant(grant) {
  if (!exactKeys(grant, ["account", "bucket", "epoch", "slotCount", "opensAtMs", "closesAtMs"])
    || typeof grant.account !== "string" || !ACCOUNT.test(grant.account) || grant.bucket !== BUCKET
    || typeof grant.epoch !== "string" || !UUID.test(grant.epoch)
    || !Number.isSafeInteger(grant.slotCount) || grant.slotCount < 1
    || grant.slotCount > Math.floor(CAP_NANOS / RESERVATION_NANOS)
    || !Number.isSafeInteger(grant.opensAtMs) || !Number.isSafeInteger(grant.closesAtMs)
    || grant.opensAtMs < 1 || grant.closesAtMs <= grant.opensAtMs) return false;
  const opening = new Date(grant.opensAtMs);
  const nextUtcMonth = Date.UTC(opening.getUTCFullYear(), opening.getUTCMonth() + 1);
  return Number.isSafeInteger(nextUtcMonth) && grant.closesAtMs <= nextUtcMonth;
}

function matches(object, expected) {
  return exactKeys(object, Object.keys(expected)) && Object.entries(expected).every(([key, value]) => object[key] === value);
}

function decode(value, max) {
  if (typeof value !== "string" || value.length > Math.ceil(max * 4 / 3) || !base64url.test(value)) throw denied();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length > max || bytes.toString("base64url") !== value) throw denied();
  return bytes;
}

/**
 * Only the independent readback service may sign. This adapter has its public
 * key only. Its typed request carries a per-call challenge and release metadata,
 * never a provider/transport secret or any operator prompt/result.
 */
export function makePaidAuthorityVerifier({ grant: candidate, runtime, expectedWorkspaceId,
  dedicatedOpenRouterKey, r2AccessKeyId, authorityPublicKey, readSigned, now = Date.now } = {}) {
  if (!validGrant(candidate) || typeof readSigned !== "function"
    || !exactKeys(runtime, ["aimsRelease", "hiveRelease", "aimsDeployment", "hiveDeployment"])
    || ![runtime.aimsRelease, runtime.hiveRelease].every((value) => typeof value === "string" && SHA.test(value))
    || ![runtime.aimsDeployment, runtime.hiveDeployment, expectedWorkspaceId].every((value) => typeof value === "string" && UUID.test(value))
    || typeof dedicatedOpenRouterKey !== "string" || !/^[A-Za-z0-9_-]{20,256}$/.test(dedicatedOpenRouterKey)
    || typeof r2AccessKeyId !== "string" || !ACCOUNT.test(r2AccessKeyId)) return null;
  let key;
  try { key = createPublicKey(authorityPublicKey); } catch { return null; }
  if (key.asymmetricKeyType !== "ed25519") return null;
  const grant = Object.freeze({ ...candidate });
  const binding = Object.freeze({ ...runtime, workspaceId: expectedWorkspaceId, r2AccessKeyId,
    inferenceKeySha256: createHash("sha256").update(dedicatedOpenRouterKey, "ascii").digest("hex") });

  async function readEvidence(purpose, signal) {
    const current = now();
    if (signal?.aborted || !Number.isSafeInteger(current) || current < grant.opensAtMs || current >= grant.closesAtMs) throw denied();
    const challenge = randomBytes(32).toString("base64url");
    const envelope = await readSigned({ purpose, challenge, binding, grant, signal });
    if (!exactKeys(envelope, ["payload", "signature"])) throw denied();
    const bytes = decode(envelope.payload, 4096);
    const signature = decode(envelope.signature, 64);
    if (signature.length !== 64 || !verify(null, bytes, key, signature)) throw denied();
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const payload = JSON.parse(json);
    const observed = now();
    if (JSON.stringify(payload) !== json || !exactKeys(payload, ["schema", "purpose", "challenge", "binding", "grant", "evidence"])
      || payload.schema !== ATTESTATION || payload.purpose !== purpose || payload.challenge !== challenge
      || !matches(payload.binding, binding) || !matches(payload.grant, grant)
      || !Number.isSafeInteger(observed) || observed < current || observed >= grant.closesAtMs || signal?.aborted
      || !Number.isSafeInteger(payload.evidence?.checkedAtMs) || payload.evidence.checkedAtMs < current
      || payload.evidence.checkedAtMs > observed || observed - current >= LEASE_MS) throw denied();
    return Object.freeze({ ...payload.evidence });
  }

  return Object.freeze({
    readReleaseAuthority: ({ signal } = {}) => readEvidence("release", signal),
    readVerifiedEvidence: ({ grant: requested, prefix, signal } = {}) => {
      if (!matches(requested, grant) || prefix !== `hive-paid-zdr/v1/${grant.epoch}/`) throw denied();
      return readEvidence("custody", signal);
    },
  });
}

/** Dedicated Runtime R2 client. No ambient credentials, custom endpoint, fallback or SDK retry. */
export function makePaidR2Transport({ grant: candidate, accessKeyId, secretAccessKey } = {}) {
  if (!validGrant(candidate) || typeof accessKeyId !== "string" || !ACCOUNT.test(accessKeyId)
    || typeof secretAccessKey !== "string" || !/^[a-f0-9]{64}$/.test(secretAccessKey)) return null;
  const grant = Object.freeze({ ...candidate });
  const prefix = `hive-paid-zdr/v1/${grant.epoch}/`;
  const permitted = new Set(Array.from({ length: grant.slotCount }, (_, index) => {
    const slot = String(index + 1).padStart(2, "0");
    return [`${prefix}${slot}/reservation.json`, `${prefix}${slot}/settlement.json`];
  }).flat());
  const client = new S3Client({
    endpoint: `https://${grant.account}.r2.cloudflarestorage.com`, region: "auto", forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey }, maxAttempts: 1, followRegionRedirects: false,
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  });
  return Object.freeze({
    sendOnce(command, { abortSignal } = {}) {
      const input = command?.input;
      if (!abortSignal || abortSignal.aborted || !input || input.Bucket !== grant.bucket || !permitted.has(input.Key)) throw denied();
      if (command instanceof GetObjectCommand && exactKeys(input, ["Bucket", "Key"])) {
        return client.send(new GetObjectCommand({ Bucket: input.Bucket, Key: input.Key }), { abortSignal });
      }
      if (command instanceof PutObjectCommand && exactKeys(input, ["Bucket", "Key", "IfNoneMatch", "StorageClass", "ContentType", "CacheControl", "Body"])
        && input.IfNoneMatch === "*" && input.StorageClass === "STANDARD" && input.ContentType === "application/json"
        && input.CacheControl === "no-store" && Buffer.isBuffer(input.Body) && input.Body.length >= 2 && input.Body.length <= 1024) {
        return client.send(new PutObjectCommand({ ...input, Body: Buffer.from(input.Body) }), { abortSignal });
      }
      throw denied();
    },
    close() { client.destroy(); },
  });
}


/**
 * Compose the production dependency shape without opening a socket. The
 * supervisor must separately attest the listener interface and start/stop it.
 * It must never supply the authority's private key or its management keys.
 */
export function makeVerifiedPaidRuntimeOrigin({ enabled = false, grant, runtime, expectedWorkspaceId,
  dedicatedOpenRouterKey, paidScopedToken, accessKeyId, secretAccessKey,
  authorityPublicKey, readSigned, verifyPrivateIngress, keyPreflight, transport = globalThis.fetch, now = Date.now } = {}) {
  if (enabled !== true || typeof verifyPrivateIngress !== "function"
    || keyPreflight?.mode !== "paid" || keyPreflight.workspaceId !== expectedWorkspaceId
    || !validPreflightConfig(keyPreflight, dedicatedOpenRouterKey)
    || typeof paidScopedToken !== "string" || !/^[A-Za-z0-9_-]{32,256}$/.test(paidScopedToken)
    || paidScopedToken === dedicatedOpenRouterKey || paidScopedToken === secretAccessKey
    || paidScopedToken === accessKeyId || dedicatedOpenRouterKey === secretAccessKey
    || dedicatedOpenRouterKey === accessKeyId) return null;
  const authority = makePaidAuthorityVerifier({
    grant, runtime, expectedWorkspaceId, dedicatedOpenRouterKey, r2AccessKeyId: accessKeyId,
    authorityPublicKey, readSigned, now,
  });
  if (!authority) return null;
  const storage = makePaidR2Transport({ grant, accessKeyId, secretAccessKey });
  if (!storage) return null;
  const readReleaseAuthority = async ({ signal } = {}) => {
    const [proof, preflight] = await Promise.all([
      authority.readReleaseAuthority({ signal }),
      verifyInferenceKeyPreflight({ config: keyPreflight, key: dedicatedOpenRouterKey, transport, signal, now }),
    ]);
    if (!preflight.passed) throw denied();
    return proof;
  };
  const server = makePaidPrivateOrigin({ enabled: true, paidScopedToken, verifyPrivateIngress,
    dedicatedOpenRouterKey, grant, sendOnce: storage.sendOnce, ...authority, readReleaseAuthority, transport, now });
  server.once("close", () => storage.close());
  return server;
}
