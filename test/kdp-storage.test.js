import test from "node:test";
import assert from "node:assert/strict";
import { downloadKdpObjectToTempFile, persistKdpMetadata } from "../services/kdp/storage.js";

test("KDP manuscript references are restricted to the catalogue's private PDF prefix", async () => {
  await assert.rejects(
    downloadKdpObjectToTempFile("covers/cover.pdf", { expectedPrefix: "Manuscripts pdf format/" }),
    (error) => error.code === "invalid_kdp_content_key",
  );
  await assert.rejects(
    downloadKdpObjectToTempFile("../private/secret.pdf", { expectedPrefix: "Manuscripts pdf format/" }),
    /unsafe path traversal segment/,
  );
});

test("last-known-good KDP metadata is not overwritten by partial, legacy or single-title caches", async () => {
  const entries = new Map();
  const save = (key, value) => entries.set(key, structuredClone(value));
  const good = { cacheVersion: 3, syncedAt: "2026-12-03T00:00:00Z",
    books: [{ titleId: "A123456789012", format: "kindle" }],
    stats: { complete: true, pagesScanned: 1, discoveredRefs: 1, syncedCount: 1, skippedCount: 0 } };
  await persistKdpMetadata(good, save);
  assert.deepEqual(entries.get("metadata/latest.json"), good);
  for (const partial of [
    { ...good, stats: undefined },
    { ...good, cacheVersion: 2 },
    { ...good, stats: { ...good.stats, skippedCount: 1 } },
    { ...good, books: [] },
  ]) {
    assert.equal(await persistKdpMetadata(partial, save), null);
    assert.deepEqual(entries.get("metadata/latest.json"), good);
  }
});
