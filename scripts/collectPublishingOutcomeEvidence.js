import { pathToFileURL } from "node:url";
import { publishingPeriod } from "../services/social/publishingOutcomes.js";
import { publicationTimestampMs } from "../services/social/publishingSlo.js";

const countFields = ["expected", "scheduled", "due", "onTime", "late", "missingOrUnverified", "duplicate", "notDue", "notRequired", "unsuccessful"];
const timestamp = value => Number.isFinite(publicationTimestampMs(value)) ? value : null;
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const ratio = value => value === null || typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
const oneOf = (value, allowed, fallback) => allowed.includes(value) ? value : fallback;

function publicEvidence(report, period) {
  if (report?.schemaVersion !== "social-publishing-outcomes/v1" || report.period?.fromDate !== period.fromDate ||
      report.period?.toDate !== period.toDate || !timestamp(report.observedAt) || !Array.isArray(report.operationWindows) ||
      report.operationWindows.length > 92 || !Array.isArray(report.limitations)) throw new Error("Publishing evidence identity is unavailable");
  const slo = report.publishingSlo;
  if (!slo || countFields.some(key => integer(slo[key]) === null) || typeof slo.denominatorComplete !== "boolean" ||
      !Array.isArray(slo.unavailableSlots)) throw new Error("Publishing counts are unavailable");
  const sourceEvidence = Object.fromEntries(["mast", "operations", "jobs", "zernio"].map(name => {
    const source = report.sourceEvidence?.[name];
    return [name, { observedAt: timestamp(source?.observedAt), evidenceAt: timestamp(source?.evidenceAt), ageMs: integer(source?.ageMs),
      status: oneOf(source?.status, ["available", "age-unverified", "unavailable"], "unavailable") }];
  }));
  const operationWindows = { total: report.operationWindows.length };
  for (const status of ["completed", "completed-with-failures", "failed", "running", "accepted", "queued", "unverified"]) operationWindows[status] = 0;
  for (const window of report.operationWindows) {
    const status = Object.hasOwn(operationWindows, window.status) && window.status !== "total" ? window.status : "unverified";
    operationWindows[status]++;
  }
  return { schemaVersion: report.schemaVersion, period, observedAt: timestamp(report.observedAt),
    projectionKey: `state/social-publishing-outcomes/${period.fromDate}_${period.toDate}.json`,
    publishingSlo: { ...Object.fromEntries(countFields.map(key => [key, slo[key]])),
      status: oneOf(slo.status, ["observed", "unavailable"], "unavailable"), denominatorComplete: slo.denominatorComplete,
      unavailableSlotCount: slo.unavailableSlots.length, unsuccessfulRate: ratio(slo.unsuccessfulRate),
      assessedSubsetUnsuccessfulRate: ratio(slo.assessedSubsetUnsuccessfulRate), target: ratio(slo.target),
      meetsObservedTarget: typeof slo.meetsObservedTarget === "boolean" ? slo.meetsObservedTarget : null },
    sourceEvidence, operationWindows, limitationCount: report.limitations.length,
    evidence: { observedAt: timestamp(report.evidence?.observedAt), ageMs: integer(report.evidence?.ageMs),
      status: oneOf(report.evidence?.status, ["current", "stale", "unavailable"], "unavailable") },
    providerObservation: { observedAt: timestamp(report.providerObservation?.observedAt),
      calls: integer(report.providerObservation?.calls), maxCalls: integer(report.providerObservation?.maxCalls),
      elapsedMs: integer(report.providerObservation?.elapsedMs), maxElapsedMs: integer(report.providerObservation?.maxElapsedMs) } };
}

// The existing reporting route owns its provider-read allowance and private R2
// snapshot. This wrapper cannot render, publish, schedule or recover any slot.
export async function collectPublishingOutcomeEvidence({ action, fromDate, toDate, expectedSha, runtimeSha,
  apiKey, port = 3000, request = fetch } = {}) {
  if (!["none", "inspect", "refresh"].includes(action)) throw new Error("Unsupported publishing evidence action");
  if (action === "none") return { ok: true, outcome: "not-requested" };
  if (!fromDate || !toDate) throw new Error("An explicit reporting interval is required");
  const period = publishingPeriod({ fromDate, toDate });
  if (!/^[a-f0-9]{40}$/.test(expectedSha || "") || runtimeSha !== expectedSha || !apiKey ||
      !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) throw new Error("Verified AIMS loopback runtime is required");
  const origin = `http://127.0.0.1:${Number(port)}`, headers = { Authorization: `Bearer ${apiKey}` };
  const inspect = async () => {
    const response = await request(`${origin}/ops/publishing-outcomes?${new URLSearchParams(period)}`, {
      headers, redirect: "error", signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Publishing inspection unavailable: HTTP ${response.status}`);
    return publicEvidence(await response.json(), period);
  };
  if (action === "inspect") return { ok: true, outcome: "inspected", evidence: await inspect() };
  try {
    const response = await request(origin + "/ops/publishing-outcomes/refresh", { method: "POST", redirect: "error",
      headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(period), signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error("Publishing refresh was not acknowledged");
    const result = await response.json();
    if (typeof result.started !== "boolean") throw new Error("Publishing refresh acknowledgement is incompatible");
    const evidence = result.report ? publicEvidence(result.report, period) : await inspect();
    const prefix = `state/social-publishing-outcomes/${fromDate}_${toDate}/`;
    if (result.started && (typeof result.evidenceKey !== "string" || !result.evidenceKey.startsWith(prefix) ||
        !/^[0-9TZ.-]+-[a-f0-9-]{36}\.json$/.test(result.evidenceKey.slice(prefix.length)))) throw new Error("Publishing archive identity is unavailable");
    return { ok: true, outcome: result.started ? "refreshed" : oneOf(result.reason,
      ["bounded-refresh-cooldown", "refresh-already-claimed"], "refresh-not-started"),
    newSnapshotRetained: result.started, ...(result.started ? { archiveKey: result.evidenceKey } : {}), evidence };
  } catch {
    // A response may be lost after persistence. Reconcile read-only; never send
    // another POST, change dates, bypass cooldown or publish missing content.
    return { ok: false, outcome: "refresh-uncertain-inspect-only",
      evidence: await inspect().catch(() => null), period };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await import("../config/loadEnv.js");
  if (process.argv.length !== 6) throw new Error("Usage: collectPublishingOutcomeEvidence.js none|inspect|refresh FROM_DATE TO_DATE EXPECTED_SHA");
  const result = await collectPublishingOutcomeEvidence({ action: process.argv[2], fromDate: process.argv[3], toDate: process.argv[4],
    expectedSha: process.argv[5], runtimeSha: process.env.KOYEB_GIT_SHA,
    apiKey: process.env.AIMS_API_KEY || process.env.AI_SUITE_API_KEY, port: process.env.PORT || 3000 });
  console.log(JSON.stringify({ event: "publishing-outcome-evidence", ...result }));
  if (!result.ok) process.exitCode = 1;
}
