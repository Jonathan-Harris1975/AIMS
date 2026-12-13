import { pathToFileURL } from "node:url";
import { readAuditJson } from "../audits/utils/publishAuditArtifacts.js";
import { websiteRecoveryDigest, websiteSeoRecoveryIds } from "../audits/utils/websiteSeoRecovery.js";

// Run only inside the exact verified AIMS Koyeb deployment. This script cannot
// select an external origin, a callback, a workflow ref, a model or a budget.
export async function recoverWebsiteSeo({ action, sessionId, originalReportDigest, expectedSha, runtimeSha,
  apiKey, port = 3000, request = fetch, read = readAuditJson } = {}) {
  if (!["none", "inspect", "start"].includes(action)) throw new Error("Unsupported SEO recovery action");
  if (action === "none") return { ok: true, outcome: "not-requested" };
  const ids = websiteSeoRecoveryIds(sessionId);
  if (!/^[a-f0-9]{64}$/.test(originalReportDigest || "") || !/^[a-f0-9]{40}$/.test(expectedSha || "") || runtimeSha !== expectedSha) {
    throw new Error("The original report digest and exact deployed revision must be verified before recovery");
  }
  if (!apiKey || !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) throw new Error("AIMS loopback authentication is unavailable");
  const origin = `http://127.0.0.1:${Number(port)}`, headers = { Authorization: `Bearer ${apiKey}` };
  const get = async path => request(origin + path, { headers, redirect: "error", signal: AbortSignal.timeout(20000) });
  const rootPath = `/audits/website/jobs/${encodeURIComponent(sessionId)}`;
  const originalResponse = await get(rootPath);
  if (!originalResponse.ok) throw new Error(`Original Website job unavailable: HTTP ${originalResponse.status}`);
  const parent = (await originalResponse.json()).job;
  if (parent?.sessionId !== sessionId || parent.status !== "failed" || parent.linkedRecovery || parent.ramsDispatch?.runId ||
      parent.websiteUrl !== "https://jonathan-harris.online" || !parent.finalReportKeys?.json) throw new Error("The real original Website failure was not verified");
  const report = await read({ key: parent.finalReportKeys.json });
  if (report.sessionId !== sessionId || report.reportStatus !== "incomplete" || websiteRecoveryDigest(report) !== originalReportDigest) {
    throw new Error("Original failed report digest mismatch");
  }
  const inspect = async () => {
    const response = await get(rootPath + "/seo-recovery");
    if (response.status === 404) return { ok: true, admitted: false, outcome: "not-admitted" };
    if (!response.ok) throw new Error(`SEO recovery inspection failed: HTTP ${response.status}`);
    const value = await response.json();
    if (value.originalSessionId !== sessionId || value.sessionId !== ids.sessionId) throw new Error("Recovery inspection identity mismatch");
    return { ok: true, admitted: true, originalSessionId: sessionId, sessionId: value.sessionId,
      outcome: value.outcome, deadline: value.deadline, sourceDispatchStatus: value.dispatch?.status,
      sourceStatus: value.source?.status, analysisStatus: value.analysis?.status, finalisationStatus: value.finalisation?.status,
      budget: value.budget ? { modelCalls: value.budget.modelCalls, paidCalls: value.budget.paidCalls,
        requestedOutputTokens: value.budget.requestedOutputTokens, inputCharacters: value.budget.inputCharacters } : null };
  };
  const before = await inspect();
  if (action === "inspect" || (before.admitted && before.sourceDispatchStatus !== "unclaimed")) return before;
  let response;
  try {
    response = await request(origin + rootPath + "/seo-recovery", { method: "POST", redirect: "error",
      headers: { ...headers, "Content-Type": "application/json", "X-Idempotency-Key": `website-seo-recovery:${sessionId}` },
      body: JSON.stringify({ reason: "exact-analysis-inputs-unavailable", originalReportDigest }), signal: AbortSignal.timeout(120000) });
    if (!response.ok) return { ...(await inspect().catch(() => ({ inspectionUnavailable: true }))),
      ok: false, outcome: "start-not-acknowledged-inspect-only", httpStatus: response.status, originalSessionId: sessionId };
    const value = await response.json();
    if (response.status !== 202 || !value.accepted || value.originalSessionId !== sessionId || value.sessionId !== ids.sessionId) {
      throw new Error("SEO recovery acknowledgement identity mismatch");
    }
    return { ok: true, outcome: "accepted-not-yet-complete", originalSessionId: sessionId, sessionId: value.sessionId,
      sourceDispatchStatus: value.sourceDispatchStatus, deadline: value.recoveryDeadline };
  } catch {
    // A lost response can hide a successful durable claim. Read only from here;
    // neither this invocation nor a repeated 'start' blindly dispatches again.
    return { ...(await inspect().catch(() => ({ inspectionUnavailable: true }))), ok: false,
      outcome: "start-uncertain-inspect-only", originalSessionId: sessionId };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await import("../config/loadEnv.js");
  if (process.argv.length !== 6) throw new Error("Usage: recoverWebsiteSeo.js none|inspect|start ORIGINAL_SESSION ORIGINAL_REPORT_DIGEST EXPECTED_SHA");
  const result = await recoverWebsiteSeo({ action: process.argv[2], sessionId: process.argv[3], originalReportDigest: process.argv[4],
    expectedSha: process.argv[5], runtimeSha: process.env.KOYEB_GIT_SHA,
    apiKey: process.env.AIMS_API_KEY || process.env.AI_SUITE_API_KEY, port: process.env.PORT || 3000 });
  console.log(JSON.stringify({ event: "website-seo-linked-recovery", observedAt: new Date().toISOString(), ...result }));
  if (!result.ok) process.exitCode = 1;
}
