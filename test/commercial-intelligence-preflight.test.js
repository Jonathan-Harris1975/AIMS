import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readCommercialMonthly } from "../services/commercial-intelligence/readMonthly.js";

const entryPoint = fileURLToPath(new URL("../scripts/prepareCommercialMonth.js", import.meta.url));
const basis = "calendar_month_utc";
const month = "2025-11";
const asOf = "2025-12-18T10:00:00Z";
const manifest = (...include) => ({ version: 1, month, basis, asOf, include });
const pack = (source, data, overrides = {}) => ({ version: 1, month, basis, source, data, ...overrides });
const row = { id: "earned-ref", ref: "synthetic-review-ref", date: "2025-11-09", currency: "GBP", amountMinor: 31937 };
const coverage = (rows = []) => ({ state: "complete", refs: ["synthetic-source-only"], rows });
const write = (path, value) => writeFile(path, JSON.stringify(value));
const invoke = (path, ...args) => spawnSync(process.execPath, [entryPoint, path, ...args], { encoding: "utf8", timeout: 5000 });

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "commercial-import-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, inFile: join(dir, "manifest.json"), outFile: join(dir, "reviewed.json") };
}

test("real preflight omits amounts by default and creates an exact private snapshot only when requested", async t => {
  const { dir, inFile, outFile } = await fixture(t);
  await write(inFile, manifest("kdpEarned", "affiliateActions"));
  await write(join(dir, "kdpEarned.json"), pack("kdpEarned", coverage([row])));
  await write(join(dir, "affiliateActions.json"), pack("affiliateActions", coverage([])));
  const validation = invoke(inFile);
  assert.equal(validation.status, 0, validation.stderr);
  assert.doesNotMatch(validation.stdout, /31937|earned-ref|synthetic-source-only/);
  const preflight = JSON.parse(validation.stdout);
  assert.equal(preflight.written, false);
  assert.equal(preflight.status, "partial");
  assert.equal(preflight.components.kdpEarned, "complete");
  assert.equal(preflight.components.kdpPaid, "unavailable");
  await assert.rejects(stat(outFile), { code: "ENOENT" });

  const staged = invoke(inFile, "--out", outFile);
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal((await stat(outFile)).mode & 0o777, 0o600);
  const retained = await readFile(outFile);
  const report = await readCommercialMonthly({
    month,
    read: (key) => {
      assert.equal(key, "reports/commercial-intelligence/2025-11.json");
      return retained;
    },
  });
  assert.equal(report.earnings.kdpRoyaltyMinor, 31937);
  assert.equal(report.earnings.affiliateLockedMinor, 0);
  assert.equal(report.economics.surplusMinor, null);
  const retry = invoke(inFile, "--out", outFile);
  assert.equal(retry.status, 1);
  assert.equal(retry.stderr.trim(), "output_not_created");
  assert.deepEqual(await readFile(outFile), retained);
});

test("refuses cross-month, mislabelled, oversized and malformed evidence without an output", async t => {
  const { dir, inFile, outFile } = await fixture(t);
  const path = join(dir, "kdpEarned.json");
  await write(inFile, manifest("kdpEarned"));

  for (const bad of [
    pack("kdpEarned", coverage([row]), { month: "2025-10" }),
    pack("kdpPaid", coverage([row])),
  ]) {
    await write(path, bad);
    assert.equal(invoke(inFile, "--out", outFile).stderr.trim(), "source_scope_mismatch:kdpEarned");
  }
  await write(path, pack("kdpEarned", coverage([{ ...row, customerName: "Do not print this" }])));
  assert.equal(invoke(inFile, "--out", outFile).stderr.trim(), "invalid_snapshot");
  await writeFile(path, Buffer.alloc(512 * 1024 + 1));
  assert.equal(invoke(inFile, "--out", outFile).stderr.trim(), "unreadable_source:kdpEarned");
  await assert.rejects(stat(outFile), { code: "ENOENT" });
});

test("refuses path traversal, repeated lanes, source symlinks and source replacement", async t => {
  const { dir, inFile, outFile } = await fixture(t);
  await write(inFile, manifest("../kdpEarned"));
  assert.equal(invoke(inFile).stderr.trim(), "invalid_manifest");
  await write(inFile, manifest("kdpEarned", "kdpEarned"));
  assert.equal(invoke(inFile).stderr.trim(), "invalid_manifest");
  await write(inFile, manifest("kdpEarned"));
  const target = join(dir, "actual.json");
  const source = join(dir, "kdpEarned.json");
  await write(target, pack("kdpEarned", coverage([row])));
  await symlink(target, source);
  assert.equal(invoke(inFile, "--out", outFile).stderr.trim(), "unreadable_source:kdpEarned");
  await rm(source);
  await write(source, pack("kdpEarned", coverage([row])));
  await chmod(source, 0o600);
  assert.equal(invoke(inFile, "--out", source).stderr.trim(), "output_is_input");
  await assert.rejects(stat(outFile), { code: "ENOENT" });
});

test("an empty unavailable month can be examined but is not staged", async t => {
  const { inFile, outFile } = await fixture(t);
  await write(inFile, manifest());
  assert.equal(JSON.parse(invoke(inFile).stdout).status, "unavailable");
  assert.equal(invoke(inFile, "--out", outFile).stderr.trim(), "nothing_to_write");
  await assert.rejects(stat(outFile), { code: "ENOENT" });
});
