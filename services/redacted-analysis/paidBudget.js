import { randomUUID } from "node:crypto";
import { getObjectAsBufferWithMetadata, putPrivateJson } from "../shared/utils/r2-client.js";
import { exactKeys } from "./policy.js";

// Public endpoint limits, not estimates from input length or assumptions about
// provider prompt templates, native tokenization, or hidden reasoning tokens.
export const MAX_PAID_PROMPT_TOKENS = 131072;
export const MAX_PAID_COMPLETION_TOKENS = 117964;
export const MAX_PROMPT_NANOS = 180;
export const MAX_COMPLETION_NANOS = 700;
export const RESERVATION_NANOS = MAX_PAID_PROMPT_TOKENS * MAX_PROMPT_NANOS
  + MAX_PAID_COMPLETION_TOKENS * MAX_COMPLETION_NANOS;
export const CAP_NANOS = 1_000_000_000;
export const HOLD_MS = 32 * 86_400_000;
export const LEDGER_SCHEMA = "hive-redacted-paid-budget/v1";
export const LEDGER_KEY = "hive/redacted-analysis/paid-budget/v1.json";
const MAX_SLOTS = Math.floor(CAP_NANOS / RESERVATION_NANOS);
const TOKEN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ETAG = /^"[0-9a-f]{32}"$/i;
const isTime = (value) => Number.isSafeInteger(value) && value > 0 && value < 8_640_000_000_000_000;

function validLedger(value, authority, now) {
  return isTime(now) && exactKeys(value, ["schema", "epoch", "revision", "updatedAtMs", "settledAtMs", "pending"])
    && value.schema === LEDGER_SCHEMA && typeof value.epoch === "string" && TOKEN.test(value.epoch) && value.epoch === authority.ledgerEpoch
    && Number.isSafeInteger(value.revision) && value.revision >= authority.minimumLedgerRevision
    && value.revision < Number.MAX_SAFE_INTEGER && isTime(value.updatedAtMs) && value.updatedAtMs <= now
    && Array.isArray(value.settledAtMs) && value.settledAtMs.length + Number(value.pending !== null) <= MAX_SLOTS
    && value.revision >= 2 * value.settledAtMs.length + Number(value.pending !== null)
    && value.settledAtMs.every((timestamp, index, values) => isTime(timestamp) && timestamp <= value.updatedAtMs
      && (index === 0 || timestamp >= values[index - 1]))
    && (value.pending === null || exactKeys(value.pending, ["id", "reservedAtMs"])
      && typeof value.pending.id === "string" && TOKEN.test(value.pending.id) && value.pending.reservedAtMs === value.updatedAtMs);
}

// An existing private strong-consistency bucket, with one known object and
// unconditional writes deliberately unavailable to this module. No startup
// creation, migration, default-empty on 404, cache, alternate key or local path.
export const paidBudgetR2 = Object.freeze({
  async read() {
    const { buffer, eTag } = await getObjectAsBufferWithMetadata("metaSystem", LEDGER_KEY, { maxBytes: 4096 });
    return { ledger: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)), eTag };
  },
  async compareAndSet(expectedETag, ledger) {
    if (!ETAG.test(expectedETag || "")) throw new Error("invalid paid ledger version");
    await putPrivateJson("metaSystem", LEDGER_KEY, ledger, { ifMatch: expectedETag });
  },
});

export function makePaidBudget({ store = paidBudgetR2, now = Date.now } = {}) {
  async function read(authority) {
    const snapshot = await store.read();
    if (!ETAG.test(snapshot?.eTag || "") || !validLedger(snapshot.ledger, authority, now())) {
      throw new Error("unverified paid ledger");
    }
    return snapshot;
  }

  return {
    async reserve(authority, { signal } = {}) {
      const { ledger, eTag } = await read(authority);
      const timestamp = now();
      if (signal?.aborted || !isTime(timestamp) || timestamp < ledger.updatedAtMs) {
        throw new Error("unverified paid clock");
      }
      if (ledger.pending !== null) return { status: "unverified" };
      const settledAtMs = ledger.settledAtMs.filter((settled) => timestamp - settled < HOLD_MS);
      if ((settledAtMs.length + 1) * RESERVATION_NANOS > CAP_NANOS) return { status: "quota_exhausted" };
      const pending = { id: randomUUID(), reservedAtMs: timestamp };
      const next = { ...ledger, revision: ledger.revision + 1, updatedAtMs: timestamp, settledAtMs, pending };
      await store.compareAndSet(eTag, next);
      // Only a successful CAS plus fresh authoritative read authorizes a paid
      // request. A lost response, 412, timeout or restart is not authorization.
      if (signal?.aborted) throw new Error("unverified paid reservation");
      const committed = await read(authority);
      if (committed.ledger.revision !== next.revision || committed.ledger.pending?.id !== pending.id
        || committed.ledger.pending.reservedAtMs !== pending.reservedAtMs
        || committed.ledger.settledAtMs.length !== settledAtMs.length
        || !committed.ledger.settledAtMs.every((value, index) => value === settledAtMs[index])) {
        throw new Error("unverified paid reservation");
      }
      return { status: "reserved", id: pending.id, reservedAtMs: timestamp, revision: next.revision };
    },

    async settle(authority, reservation, { signal } = {}) {
      const { ledger, eTag } = await read(authority);
      const timestamp = now();
      if (signal?.aborted || !isTime(timestamp) || timestamp < ledger.updatedAtMs
        || ledger.revision !== reservation.revision || ledger.pending?.id !== reservation.id
        || ledger.pending.reservedAtMs !== reservation.reservedAtMs) throw new Error("unverified paid settlement");
      // Always retain the entire worst-case debit. No refund or expiry for an
      // uncertain outcome. An exact, terminal receipt alone can release the lock.
      await store.compareAndSet(eTag, {
        ...ledger, revision: ledger.revision + 1, updatedAtMs: timestamp,
        settledAtMs: [...ledger.settledAtMs, timestamp], pending: null,
      });
    },
  };
}
