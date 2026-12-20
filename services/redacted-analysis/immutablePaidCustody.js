import { randomUUID } from "node:crypto";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { CAP_NANOS, RESERVATION_NANOS } from "./paidBudget.js";
import { exactKeys } from "./policy.js";

const SLOT_LIMIT = Math.floor(CAP_NANOS / RESERVATION_NANOS);
const SCHEMA = "hive-redacted-paid-event/v1";
const EVIDENCE = "hive-redacted-paid-custody/v1";
const MAX_JSON_BYTES = 1024;
const FRESH_MS = 10000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const ACCOUNT = /^[0-9a-f]{32}$/;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const ETAG = /^"[a-f0-9]{32}"$/i;
const isTime = (value) => Number.isSafeInteger(value) && value > 0;
const fail = () => new Error("unverified immutable paid custody");

function validGrant(grant) {
  return exactKeys(grant, ["account", "bucket", "epoch", "slotCount", "opensAtMs", "closesAtMs"])
    && typeof grant.account === "string" && ACCOUNT.test(grant.account)
    && typeof grant.bucket === "string" && BUCKET.test(grant.bucket)
    && !["metasystem", "meta-system"].includes(grant.bucket)
    && typeof grant.epoch === "string" && UUID.test(grant.epoch)
    && Number.isSafeInteger(grant.slotCount) && grant.slotCount > 0 && grant.slotCount <= SLOT_LIMIT
    && isTime(grant.opensAtMs) && isTime(grant.closesAtMs) && grant.closesAtMs > grant.opensAtMs;
}

function validRecord(value, grant, kind, slot, now) {
  return exactKeys(value, ["schema", "kind", "epoch", "slot", "amountNanos", "nonce", "atMs"])
    && value.schema === SCHEMA && value.kind === kind && value.epoch === grant.epoch && value.slot === slot
    && value.amountNanos === RESERVATION_NANOS && typeof value.nonce === "string" && UUID.test(value.nonce)
    && isTime(value.atMs) && value.atMs >= grant.opensAtMs && value.atMs <= now
    && (kind === "settlement" || value.atMs < grant.closesAtMs);
}

async function readObject(sendOnce, Bucket, Key, signal) {
  try {
    const response = await sendOnce(new GetObjectCommand({ Bucket, Key }), { abortSignal: signal });
    if (response?.$metadata?.httpStatusCode !== 200 || !ETAG.test(response.ETag || "")
      || response.ContentType !== "application/json" || !Number.isSafeInteger(response.ContentLength)
      || response.ContentLength < 2 || response.ContentLength > MAX_JSON_BYTES
      || !response.Body?.[Symbol.asyncIterator]) {
      response?.Body?.destroy?.();
      throw fail();
    }
    let bytes = 0;
    const chunks = [];
    for await (const chunk of response.Body) {
      if (signal?.aborted || !ArrayBuffer.isView(chunk)) throw fail();
      bytes += chunk.byteLength;
      if (bytes > MAX_JSON_BYTES) throw fail();
      chunks.push(Buffer.from(chunk));
    }
    if (bytes !== response.ContentLength) throw fail();
    const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const body = JSON.parse(json);
    if (JSON.stringify(body) !== json) throw fail();
    return { body, eTag: response.ETag };
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 404 && error.name === "NoSuchKey") return null;
    throw fail();
  }
}

/**
 * Unmounted, write-once data-plane candidate. sendOnce must be a dedicated
 * bucket-scoped R2 S3 transport, retries and redirect following disabled. This
 * module never constructs a client, reads keys, or writes the control plane.
 * readVerifiedEvidence must independently verify signed, live account/bucket
 * custody and manual exclusive grant issuance; no implementation is wired.
 */
export function makeImmutablePaidCustody({ grant: rawGrant, sendOnce, readVerifiedEvidence, now = Date.now } = {}) {
  if (!validGrant(rawGrant) || typeof sendOnce !== "function" || typeof readVerifiedEvidence !== "function") return null;
  const grant = Object.freeze({ ...rawGrant });
  const prefix = `hive-paid-zdr/v1/${grant.epoch}/`;
  const authorized = new WeakMap();

  const path = (kind, slot) => `${prefix}${String(slot).padStart(2, "0")}/${kind}.json`;
  const read = (kind, slot, signal) => readObject(sendOnce, grant.bucket, path(kind, slot), signal);

  async function create(record, signal) {
    if (signal?.aborted) throw fail();
    // No 409/412 special re-entry, retry, or “GET to recover a lost ACK”.
    const response = await sendOnce(new PutObjectCommand({
      Bucket: grant.bucket, Key: path(record.kind, record.slot), IfNoneMatch: "*",
      StorageClass: "STANDARD", ContentType: "application/json", CacheControl: "no-store",
      Body: Buffer.from(JSON.stringify(record), "utf8"),
    }), { abortSignal: signal });
    if (response?.$metadata?.httpStatusCode !== 200 || !ETAG.test(response.ETag || "") || signal?.aborted) throw fail();
    const observed = await read(record.kind, record.slot, signal);
    if (observed?.eTag !== response.ETag || JSON.stringify(observed.body) !== JSON.stringify(record) || signal?.aborted) throw fail();
  }

  const flags = [
    "dedicatedPrivateStandardBucket", "independentSignedLiveReadback", "indefiniteExactPrefixLock",
    "applicationAndRestoreCannotWriteLock", "readbackAndAdminIdentitiesAreSeparate",
    "noOtherDataWriters", "exclusiveManualGrantNoOverlap",
    "verifiedStorageHeadroomAndOperationCeiling", "trustedClock",
  ];
  function validate(evidence, timestamp) {
    return exactKeys(evidence, ["schema", "account", "bucket", "epoch", "prefix", "slotCount", "opensAtMs", "closesAtMs", "checkedAtMs", ...flags])
      && evidence.schema === EVIDENCE && evidence.account === grant.account && evidence.bucket === grant.bucket
      && evidence.epoch === grant.epoch && evidence.prefix === prefix && evidence.slotCount === grant.slotCount
      && evidence.opensAtMs === grant.opensAtMs && evidence.closesAtMs === grant.closesAtMs
      && flags.every((field) => evidence[field] === true) && isTime(timestamp) && isTime(evidence.checkedAtMs)
      && evidence.checkedAtMs <= timestamp && timestamp - evidence.checkedAtMs < FRESH_MS
      && timestamp >= grant.opensAtMs && timestamp < grant.closesAtMs;
  }

  return Object.freeze({
    async reserve(authority, { signal } = {}) {
      if (authority?.ledgerEpoch !== grant.epoch || signal?.aborted) return { status: "unverified" };
      const evidence = Object.freeze({ ...await readVerifiedEvidence({ grant, prefix, signal }) });
      if (!validate(evidence, now())) return { status: "unverified" };
      let next = 0;
      let incomplete = false;
      let previousAtMs = grant.opensAtMs;
      for (let slot = 1; slot <= grant.slotCount; slot += 1) {
        const reservation = (await read("reservation", slot, signal))?.body;
        const settlement = (await read("settlement", slot, signal))?.body;
        const current = now();
        if (!reservation) {
          if (settlement) throw fail();
          if (!next) next = slot;
        } else {
          if (next || incomplete || !validRecord(reservation, grant, "reservation", slot, current)
            || reservation.atMs < previousAtMs) throw fail();
          if (!settlement) incomplete = true;
          else if (!validRecord(settlement, grant, "settlement", slot, current)
            || settlement.nonce !== reservation.nonce || settlement.atMs < reservation.atMs) throw fail();
          previousAtMs = settlement?.atMs ?? reservation.atMs;
        }
      }
      if (incomplete) return { status: "unverified" };
      if (!next) return { status: "quota_exhausted" };
      const atMs = now();
      if (!validate(evidence, atMs) || atMs < previousAtMs || signal?.aborted) return { status: "unverified" };
      const record = { schema: SCHEMA, kind: "reservation", epoch: grant.epoch, slot: next,
        amountNanos: RESERVATION_NANOS, nonce: randomUUID(), atMs };
      await create(record, signal);
      if (!validate(evidence, now())) throw fail();
      const pass = Object.freeze({ status: "reserved", reservedAtMs: atMs, validUntilMs: Math.min(grant.closesAtMs, evidence.checkedAtMs + FRESH_MS) });
      authorized.set(pass, record);
      return pass;
    },

    async settle(authority, pass, { signal } = {}) {
      const record = authorized.get(pass);
      if (!record || authority?.ledgerEpoch !== grant.epoch) throw fail();
      authorized.delete(pass);
      const atMs = now();
      if (signal?.aborted || !isTime(atMs) || atMs < record.atMs) throw fail();
      // Only the paid processor calls settle, after a positively verified
      // terminal provider receipt. A restart cannot recreate this capability.
      await create({ ...record, kind: "settlement", atMs }, signal);
    },
  });
}
