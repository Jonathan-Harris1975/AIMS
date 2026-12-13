import { getRamsWebsiteDispatchConfig } from "./ramsWebsiteDispatch.js";
import {
  getObjectAsTextWithMetadata, getObjectAsBuffer, uploadPrivateText,
} from "../../services/shared/utils/r2-client.js";
import {
  flushJobStoreWrites, getPublicJobFresh, getPublicJobsByType, refreshJobStoreFromState, updateJob,
} from "../../services/shared/utils/jobStore.js";
import { asyncAuditJobType, getAsyncAuditRouteJobFresh, startAsyncAuditRouteJob } from "./asyncAuditRouteJobs.js";
import { runContentMasterAudit, retryContentAuditFinalisation } from "./contentMasterPipeline.js";
import { CONTENT_FINALISATION_POLICY, contentEvidenceDigest, contentFinalisationKeys, contentFinalisationStore, loadContentSourceSnapshot } from "./contentMasterCheckpoint.js";
import { isVerifiedMonthlyCompletion, londonAuditDate } from "./monthlyAuditRecovery.js";
import { headAuditArtifact, listMonthlyAuditReportKeys, readAuditJson } from "./publishAuditArtifacts.js";
import { dispatchContentAuditToRams, getRamsContentDispatchConfig } from "./ramsContentDispatch.js";
import {
  getWebsiteAuditPipelineJobFresh, retryWebsiteAuditFinalisation, retryWebsiteAuditRamsDispatch,
  startWebsiteAuditPipeline, WEBSITE_PIPELINE_JOB_TYPE, WEBSITE_PIPELINE_STAGES,
} from "./websiteAuditPipeline.js";

const CONTENT = "content-master";
const missing = e => e?.$metadata?.httpStatusCode === 404 || ["NoSuchKey", "NotFound"].includes(e?.name || e?.code);
const conflict = e => [409, 412].includes(e?.$metadata?.httpStatusCode) ||
  ["PreconditionFailed", "ConditionalRequestConflict"].includes(e?.name || e?.code);
const ledgerKey = (kind, month) => `audits/_monthly-recovery/${kind}/${month}.json`;

export const monthlyAuditLedger = {
  async read(kind, month) {
    try {
      const item = await getObjectAsTextWithMetadata("audits", ledgerKey(kind, month));
      if (!item.eTag) throw new Error("Monthly audit ledger has no ETag");
      return { state: JSON.parse(item.text), etag: item.eTag };
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  },
  async compareAndSet(kind, month, etag, state) {
    try {
      await uploadPrivateText("audits", ledgerKey(kind, month), JSON.stringify(state), "application/json",
        etag ? { ifMatch: etag } : { ifNoneMatch: "*" });
      return true;
    } catch (error) {
      if (conflict(error)) return false;
      throw error;
    }
  },
};

export async function readCompleteMonthlyReport(kind, sessionId, month, {
  read = readAuditJson, head = headAuditArtifact,
  readArtifact = key => getObjectAsBuffer("audits", key, { maxBytes: 32 * 1024 * 1024 }),
} = {}) {
  const family = kind === "website" ? "website" : CONTENT;
  const base = kind === "website" ? "website-audit" : "content-audit";
  const prefix = `audits/${family}/${month}/${sessionId}`;
  let keys = Object.fromEntries(["pdf", "html", "json"].map(ext => [ext, `${prefix}/${base}.${ext}`]));
  let report;
  try { report = await read({ key: keys.json }); } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  if (report?.sessionId !== sessionId || report.schemaVersion !== `${base}-report/v2`) {
    throw new Error("Saved monthly audit report identity mismatch");
  }
  if (kind === "website" && report.linkedRecovery) return null;
  const sourceComplete = kind === "website"
    ? report.websiteUrl === "https://jonathan-harris.online" && report.reportStatus === "complete" && report.sourceStageHealth?.ok === true &&
      report.council?.synthesisMode === "ai-council" && report.operational?.ramsDispatchPermitted === true
    : report.sourceRefresh?.freshnessLocked === true;
  if (!sourceComplete || String(report.council?.synthesisState).toLowerCase() !== "complete") return null;
  if (kind !== "website" && report.sourceCheckpoint) {
    if (report.council.councilVerification?.status !== "verified" ||
        report.sourceCheckpoint.key !== `${prefix}/source-snapshot.json`) throw new Error("Saved Content checkpoint verification mismatch");
    const expectedPrefix = report.finalisation?.recovered === true ? `${prefix}/finalisation-1` : prefix;
    keys = { pdf: `${expectedPrefix}/${base}.pdf`, html: `${expectedPrefix}/${base}.html`, json: keys.json };
  }
  if (Object.entries(keys).some(([type, key]) => report.reportSet?.[type]?.key !== key)) {
    throw new Error("Saved monthly audit report set key mismatch");
  }
  const [pdf, html, json] = await Promise.all(Object.values(keys).map(head));
  if ([pdf, html, json].some(item => !item || !(item.bytes > 0) || !item.url)) {
    throw new Error("Saved monthly audit report set is empty");
  }
  if (kind !== "website" && report.sourceCheckpoint) {
    const [pdfBody, htmlBody] = await Promise.all([readArtifact(keys.pdf), readArtifact(keys.html)]);
    if (contentEvidenceDigest([...pdfBody]) !== report.reportSet.pdf.digest ||
        contentEvidenceDigest(htmlBody.toString("utf8")) !== report.reportSet.html.digest) throw new Error("Saved Content report set digest mismatch");
  }
  return { report, prefix, keys, pdf, html, json };
}

export async function inspectContentFinalisation(sessionId, month, { store = contentFinalisationStore,
  read = readAuditJson, load = loadContentSourceSnapshot } = {}) {
  const keys = contentFinalisationKeys(sessionId, month);
  const snapshot = await store.read(keys.snapshot);
  if (!snapshot) {
    let report;
    try { report = await read({ key: `${keys.prefix}/content-audit.json` }); }
    catch (error) { if (missing(error)) return null; throw error; }
    return report?.sourceRefresh?.freshnessLocked ? "hold-content-exact-input-snapshot-unavailable" : null;
  }
  try { await load(sessionId, month, { store, read }); }
  catch { return "hold-content-source-integrity-freshness-or-policy"; }
  const state = (await store.read(keys.state))?.value;
  if (!state) return "resume-content-finalisation";
  if (state.snapshotDigest !== snapshot.value.digest || !Array.isArray(state.attempts)) return "hold-content-checkpoint-incompatible";
  if ((state.attempts || []).filter(attempt => attempt.kind === "recovery").length >= CONTENT_FINALISATION_POLICY.maxRecoveryAttempts) {
    return "hold-content-finalisation-allowance-exhausted";
  }
  return "resume-content-finalisation";
}

function inMonth(job, month) {
  if (job.auditMonth) return job.auditMonth === month;
  const date = new Date(job.createdAt || job.startedAt);
  return Number.isFinite(date.getTime()) && londonAuditDate(date).month === month;
}

function dispatchMatches(dispatch, kind, key) {
  return dispatch?.ok === true && dispatch.pipeline === kind && dispatch.auditJsonKey === key &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(dispatch.runId || "");
}

function isStaleExecution(job) {
  const updated = Date.parse(job?.updatedAt);
  return Number.isFinite(updated) && Date.now() - updated >= 30 * 60 * 1000;
}

export function makeMonthlyAuditAdapters(kind, req) {
  const website = kind === "website";
  const type = website ? WEBSITE_PIPELINE_JOB_TYPE : asyncAuditJobType(CONTENT);
  const rawJob = sessionId => getPublicJobFresh(type, sessionId);
  return {
    store: monthlyAuditLedger,
    async findLegacy(month) {
      await refreshJobStoreFromState();
      const candidates = getPublicJobsByType(type).filter(job => !job.linkedRecovery && inMonth(job, month) &&
        (!website || job.websiteUrl === "https://jonathan-harris.online"));
      // Never displace an existing active session or verified delivery.
      candidates.sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
      const qualified = candidates.find(job => ["running", "queued"].includes(job.status)) ||
        candidates.find(job => isVerifiedMonthlyCompletion(kind, job));
      if (qualified) return qualified;
      for (const sessionId of await listMonthlyAuditReportKeys(website ? "website" : CONTENT, month)) {
        // A retained complete report must be resumed even if its old job was
        // pruned before this feature deployed. Never re-spend on its sources.
        // A read error is ambiguous, not evidence that no report exists.
        if (await readCompleteMonthlyReport(kind, sessionId, month)) return { sessionId };
      }
      return candidates[0] || null;
    },
    async getJob(sessionId, { recovery } = {}) {
      const raw = await rawJob(sessionId);
      if (raw && ["queued", "running"].includes(raw.status)) {
        // A stale finaliser with a published, complete report should resume
        // the handoff, not queue Council synthesis again from the GET path.
        if (recovery && website && raw.finalising) return raw;
        return website ? getWebsiteAuditPipelineJobFresh(sessionId) : getAsyncAuditRouteJobFresh(CONTENT, sessionId, req);
      }
      return raw;
    },
    start(sessionId, month) {
      return website
        ? startWebsiteAuditPipeline({ sessionId, auditMonth: month, requestedBy: "MAST monthly website audit" })
        : startAsyncAuditRouteJob({ auditType: CONTENT, payload: { sessionId, auditMonth: month },
          reuseExistingSession: true, runner: runContentMasterAudit, req,
          metadata: { route: "audits.monthly.aims", auditMonth: month, evidenceRetentionRequired: true } });
    },
    recoverPublished: {
      async inspect(sessionId, month, job) {
        if (job && !["failed", "completed"].includes(job.status) && (job.phase === "awaiting-remediation" ||
          job.result?.remediationPending || !isStaleExecution(job))) return null;
        const saved = await readCompleteMonthlyReport(kind, sessionId, month);
        const dispatch = website ? job?.ramsDispatch : job?.result?.ramsDispatch;
        const disabled = job?.phase === "remediation-disabled" || dispatch?.status === "disabled";
        if (saved) {
          const config = website ? getRamsWebsiteDispatchConfig() : getRamsContentDispatchConfig();
          return dispatch?.runId || config.enabled ? "resume-remediation" : "hold-remediation-disabled";
        }
        if (disabled) return "hold-retained-report-unverified";
        if (!website) return inspectContentFinalisation(sessionId, month);
        const sourceComplete = job?.sourceStageHealth?.ok || (job?.finalising &&
          WEBSITE_PIPELINE_STAGES.every(stage => job.stages?.[stage.key]?.status === "completed"));
        if (website && sourceComplete && !dispatch?.runId && Number(job.finalisationAttempt || 0) < 2) {
          return "resume-finalisation";
        }
        return null;
      },
      async run(operation, sessionId, month, job) {
        if (operation === "resume-finalisation") return (await retryWebsiteAuditFinalisation(sessionId)).job;
        if (operation === "resume-content-finalisation") return (await retryContentAuditFinalisation(sessionId, month)).job;
        const saved = await readCompleteMonthlyReport(kind, sessionId, month);
        if (!saved) throw new Error("No complete retained report is available for monthly recovery");
        if (website) {
          const rawDispatch = job?.ramsDispatch?.status === "disabled" ? null : job?.ramsDispatch;
          const legacyKeyMatches = job?.finalReportKeys?.json === saved.keys.json &&
            job?.finalReportJsonUrl === saved.json.url;
          const dispatch = legacyKeyMatches && rawDispatch?.runId ? {
            ...rawDispatch, pipeline: rawDispatch.pipeline ?? "website", auditJsonKey: rawDispatch.auditJsonKey ?? saved.keys.json,
          } : rawDispatch;
          if (dispatch?.runId && !dispatchMatches(dispatch, "website", saved.keys.json)) {
            throw new Error("Retained website RAMS handoff identity mismatch");
          }
          updateJob(type, sessionId, { auditMonth: month, finalReportKeys: saved.keys,
            finalReportKey: saved.keys.pdf, finalReportUrl: saved.pdf.url, finalReportPdfUrl: saved.pdf.url,
            finalReportHtmlUrl: saved.html.url, finalReportJsonUrl: saved.json.url, synthesisState: "Complete",
            sourceStageHealth: saved.report.sourceStageHealth, ramsDispatch: dispatch, evidenceRetentionRequired: true });
          await flushJobStoreWrites({ throwOnError: true });
          return retryWebsiteAuditRamsDispatch(sessionId);
        }
        let dispatch = job?.result?.ramsDispatch;
        if (dispatch?.runId && !dispatchMatches(dispatch, "content", saved.keys.json)) {
          throw new Error("Retained Content Master RAMS handoff identity mismatch");
        }
        if (!dispatch?.runId) dispatch = await dispatchContentAuditToRams({ sessionId, auditJsonKey: saved.keys.json });
        if (dispatch.status === "disabled") throw new Error("Content Master RAMS handoff is disabled");
        const result = { ...(job?.result || {}), ok: true, remediationPending: true,
          synthesisState: "Complete", sourceRefresh: saved.report.sourceRefresh, reportPrefix: saved.prefix,
          reportPdfUrl: saved.pdf.url, reportUrl: saved.pdf.url, reportHtmlUrl: saved.html.url, reportJsonUrl: saved.json.url,
          ramsDispatch: dispatch, error: null };
        updateJob(type, sessionId, { auditMonth: month, status: "running", phase: "awaiting-remediation",
          result, error: undefined, finishedAt: undefined, evidenceRetentionRequired: true });
        await flushJobStoreWrites({ throwOnError: true });
        return getAsyncAuditRouteJobFresh(CONTENT, sessionId, req);
      },
    },
  };
}
