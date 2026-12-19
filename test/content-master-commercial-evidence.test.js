import test from "node:test";
import assert from "node:assert/strict";
import { collectContentCommercialEvidence, renderContentCommercialEvidence } from "../audits/utils/contentMasterCommercialEvidence.js";
import { readCommercialMonthly } from "../services/commercial-intelligence/readMonthly.js";

const capturedAt = "2027-01-08T19:30:00.000Z";
const reviewed = {
  version: 1, month: "2026-12", basis: "calendar_month_utc", asOf: "2027-01-08T17:30:00Z",
  sources: { kdpEarned: { state: "complete", refs: ["private-source-ref"], rows: [
    { id: "unique-december-earnings", ref: "private-financial-ref", date: "2026-12-14", currency: "GBP", amountMinor: 987654 },
  ] } },
};

test("monthly commercial appendix reads only the previous closed month and holds back privileged figures", async () => {
  const reads = [];
  const result = await collectContentCommercialEvidence({ capturedAt, read: options => readCommercialMonthly({
    ...options,
    read: async (key, maxBytes) => {
      reads.push([key, maxBytes]);
      return Buffer.from(JSON.stringify(reviewed));
    },
  }) });
  assert.deepEqual(reads, [["reports/commercial-intelligence/2026-12.json", 512 * 1024]]);
  assert.equal(result.month, "2026-12");
  assert.equal(result.status, "partial");
  assert.equal(result.sourceCoverage.kdpEarned, "complete");
  assert.equal(result.sourceCoverage.kdpPaid, "unavailable");
  const html = renderContentCommercialEvidence(result);
  assert.match(html, /2026-12; coverage: partial/);
  assert.match(html, /Earned KDP royalties: complete/);
  assert.doesNotMatch(JSON.stringify(result) + html, /987654|private-source-ref|private-financial-ref|unique-december-earnings/);
});

test("missing, invalid, mismatched, failed and timed out reads do not become measured zero", async () => {
  for (const read of [
    async () => null,
    options => readCommercialMonthly({ ...options, read: async () => Buffer.from("not JSON") }),
    async () => ({ month: "2026-11", status: "complete" }),
    async () => { throw new Error("internal-auth-token"); },
    () => new Promise(() => {}),
  ]) {
    const unavailable = await collectContentCommercialEvidence({ capturedAt, read, timeoutMs: 5 });
    assert.equal(unavailable.month, "2026-12");
    assert.equal(unavailable.status, "unavailable");
    assert.deepEqual(unavailable.sourceCoverage, {});
    assert.match(renderContentCommercialEvidence(unavailable), /This does not mean zero/);
    assert.doesNotMatch(JSON.stringify(unavailable), /internal-auth-token/);
  }
});

test("legacy snapshots do not acquire an appendix at finalisation", () => {
  assert.equal(renderContentCommercialEvidence(undefined), "");
});
