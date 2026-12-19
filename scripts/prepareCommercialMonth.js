import { constants } from "node:fs";
import { link, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { MONTHLY_COMMERCIAL_MAX_BYTES, MONTHLY_COMMERCIAL_SOURCES, summariseMonthlyCommercial } from "../services/commercial-intelligence/monthly.js";

const FORMAT = "calendar_month_utc";
const MAX_MANIFEST = 4096;

function exactObject(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function requireThat(ok, reason) {
  if (!ok) throw new Error(reason);
}

async function readBoundedJson(path, maxBytes) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    requireThat(stat.isFile() && stat.size <= maxBytes, "input_not_regular_or_too_large");
    const bytes = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    requireThat(total <= maxBytes, "input_too_large");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total)));
  } finally {
    await handle.close();
  }
}

async function writeNewPrivateFile(path, content) {
  const temp = await mkdtemp(join(dirname(path), ".commercial-stage-"));
  try {
    const staged = join(temp, "snapshot.json");
    await writeFile(staged, content, { mode: 0o600, flag: "wx" });
    // Commit a complete file at an unused name, without modifying existing evidence.
    await link(staged, path);
  } finally {
    await rm(temp, { recursive: true });
  }
}

async function prepare(manifestPath, outputPath) {
  let manifest;
  try { manifest = await readBoundedJson(manifestPath, MAX_MANIFEST); }
  catch { throw new Error("manifest_unreadable"); }
  requireThat(exactObject(manifest, ["version", "month", "basis", "asOf", "include"])
    && manifest.version === 1 && manifest.basis === FORMAT && Array.isArray(manifest.include)
    && manifest.include.length <= MONTHLY_COMMERCIAL_SOURCES.length
    && new Set(manifest.include).size === manifest.include.length
    && manifest.include.every(name => MONTHLY_COMMERCIAL_SOURCES.includes(name)), "invalid_manifest");
  const now = new Date();
  const { version, month, basis, asOf } = manifest;
  const snapshot = { version, month, basis, asOf, sources: {} };
  requireThat(summariseMonthlyCommercial(snapshot, { month, now }).status !== "invalid", "invalid_month_or_as_of");
  let remainingBytes = MONTHLY_COMMERCIAL_MAX_BYTES;
  for (const source of manifest.include) {
    let entry;
    const path = join(dirname(manifestPath), `${source}.json`);
    try { entry = await readBoundedJson(path, remainingBytes); }
    catch { throw new Error(`unreadable_source:${source}`); }
    requireThat(exactObject(entry, ["version", "month", "basis", "source", "data"]) && entry.version === version
      && entry.month === month && entry.basis === basis && entry.source === source, `source_scope_mismatch:${source}`);
    remainingBytes -= Buffer.byteLength(JSON.stringify(entry));
    snapshot.sources[source] = entry.data;
  }
  const bytes = Buffer.from(JSON.stringify(snapshot) + "\n");
  requireThat(bytes.length <= MONTHLY_COMMERCIAL_MAX_BYTES, "snapshot_too_large");
  const report = summariseMonthlyCommercial(snapshot, { month, now });
  requireThat(report.status !== "invalid", "invalid_snapshot");
  if (outputPath) {
    requireThat(report.status !== "unavailable", "nothing_to_write");
    requireThat(outputPath !== manifestPath && !MONTHLY_COMMERCIAL_SOURCES
      .some(source => outputPath === join(dirname(manifestPath), `${source}.json`)), "output_is_input");
    try { await writeNewPrivateFile(outputPath, bytes); }
    catch { throw new Error("output_not_created"); }
  }
  // No financial amounts, source identifiers or local paths are printed.
  return { month, status: report.status, coverage: report.coverage, components: report.components, written: Boolean(outputPath) };
}

const args = process.argv.slice(2);
if (args.length !== 1 && (args.length !== 3 || args[1] !== "--out")) {
  console.error("Usage: node scripts/prepareCommercialMonth.js reviewed-manifest.json [--out reviewed-snapshot.json]");
  process.exitCode = 2;
} else {
  try {
    requireThat(args[0] && (!args[2] || args[2] !== "--out"), "invalid_arguments");
    console.log(JSON.stringify(await prepare(resolve(args[0]), args.length === 3 ? resolve(args[2]) : null)));
  } catch (error) {
    const known = new Set(["manifest_unreadable", "invalid_manifest", "invalid_month_or_as_of", "snapshot_too_large",
      "invalid_snapshot", "nothing_to_write", "output_is_input", "output_not_created", "invalid_arguments"]);
    for (const name of MONTHLY_COMMERCIAL_SOURCES) {
      known.add(`unreadable_source:${name}`);
      known.add(`source_scope_mismatch:${name}`);
    }
    console.error(known.has(error.message) ? error.message : "commercial_preflight_failed");
    process.exitCode = 1;
  }
}
