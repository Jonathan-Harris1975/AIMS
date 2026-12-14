import { beginJob, completeJob, failJob, flushJobStoreWrites, getPublicJob, getPublicJobFresh, updateJob } from "../../services/shared/utils/jobStore.js";
import { forensicCheckpointDigest, runSeoAeoGeoAnalysis } from "./seoAeoGeoAnalysis.js";
import { error as logError, info } from "../../logger.js";
import { budgetWebsiteSeoRecoveryRequest, finishWebsiteSeoRecoveryPhase, prepareWebsiteSeoRecoveryAnalysis,
  readWebsiteSeoRecoveryAnalysis, websiteRecoveryDigest } from "./websiteSeoRecovery.js";

const JOB_TYPE = "audit:seo-aeo-geo:analysis";

function sessionFromPayload(payload) {
  return String(payload?.sessionId || "").trim();
}

function resolveAnalysisPayload(job) {
  if (!job) return undefined;
  if (job.analysis && typeof job.analysis === "object") return job.analysis;
  if (job.result?.analysis && typeof job.result.analysis === "object") return job.result.analysis;
  if (job.result && typeof job.result === "object" && !Array.isArray(job.result)) {
    const looksLikeAnalysis = Boolean(job.result.auditCompletionState || job.result.aiAnalysisStatus || job.result.rankedIssueLedger || job.result.issues);
    if (looksLikeAnalysis) return job.result;
  }
  return undefined;
}

function publicShape(job) {
  if (!job) return null;
  const analysis = resolveAnalysisPayload(job);
  return {
    ok: true,
    auditType: "seo-aeo-geo",
    sessionId: job.sessionId,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    attempt: job.attempt,
    analysis,
    hasAnalysis: Boolean(analysis && Object.keys(analysis).length),
    error: job.error,
  };
}

async function executeAnalysisJob(payload, checkpoint, recovery) {
  const sessionId = sessionFromPayload(payload);
  try {
    const analysis = await runSeoAeoGeoAnalysis(payload, {checkpoint, ...(recovery ? { loadAi: async () => {
      const ai = await import("../../services/shared/utils/ai-service.js");
      return { ...ai, resilientRequest: budgetWebsiteSeoRecoveryRequest(recovery.state, "analysis", ai.resilientRequest) };
    } } : {}), onCheckpoint: async analysisCheckpoint => {
      if (recovery) await finishWebsiteSeoRecoveryPhase(recovery.state, "analysis", { checkpoint: analysisCheckpoint });
      updateJob(JOB_TYPE, sessionId, {analysisCheckpoint});
      await flushJobStoreWrites({throwOnError:true});
    }});
    if (recovery) await finishWebsiteSeoRecoveryPhase(recovery.state, "analysis", { result: analysis });
    const completed = completeJob(JOB_TYPE, sessionId, {
      analysis,
      result: { analysis },
      routeCount: payload?.allRoutes?.length ?? 0,
      coverageCount: payload?.coverage?.length ?? 0,
    });
    await flushJobStoreWrites({ throwOnError: false });
    info("audit.seo-aeo-geo.analysis.completed", {
      sessionId,
      issueCount: Array.isArray(analysis?.issues) ? analysis.issues.length : 0,
    });
    return completed;
  } catch (err) {
    if (recovery) await finishWebsiteSeoRecoveryPhase(recovery.state, "analysis", { error: err }).catch(() => {});
    const failed = failJob(JOB_TYPE, sessionId, err, {
      routeCount: payload?.allRoutes?.length ?? 0,
      coverageCount: payload?.coverage?.length ?? 0,
    });
    await flushJobStoreWrites({ throwOnError: false });
    logError("audit.seo-aeo-geo.analysis.failed", {
      sessionId,
      routeCount: payload?.allRoutes?.length ?? 0,
      coverageCount: payload?.coverage?.length ?? 0,
      message: err?.message || String(err),
      status: err?.status,
      code: err?.code,
      attemptedProviders: err?.attemptedProviders,
    });
    return failed;
  }
}

export async function startSeoAeoGeoAnalysisJob(payload) {
  const sessionId = sessionFromPayload(payload);
  if (!sessionId) throw new Error("Cannot start SEO/AEO/GEO analysis job without sessionId");

  const existing = await getPublicJobFresh(JOB_TYPE, sessionId);
  const evidenceDigest = forensicCheckpointDigest(payload);
  const previousDigest = existing?.evidenceDigest || existing?.analysisCheckpoint?.evidenceDigest;
  if (existing && previousDigest && previousDigest !== evidenceDigest) {
    throw Object.assign(new Error("SEO analysis identity already belongs to different evidence; use a new sessionId"), {status:409});
  }
  if (existing?.status === "completed" && resolveAnalysisPayload(existing)) {
    if (!previousDigest) throw Object.assign(new Error("Legacy completed analysis lacks an exact evidence digest; use a new sessionId"), {status:409});
    return publicShape(existing);
  }

  const recovery = await prepareWebsiteSeoRecoveryAnalysis(payload, { forensicDigest: evidenceDigest });
  if (recovery && !recovery.changed) {
    return publicShape({ ...existing, sessionId, status: recovery.state.analysis.status,
      ...(recovery.analysis ? { analysis: recovery.analysis } : {}), error: recovery.state.analysis.error });
  }

  const { started, job } = beginJob(JOB_TYPE, sessionId, {
    evidenceDigest,
    routeCount: payload?.allRoutes?.length ?? 0,
    coverageCount: payload?.coverage?.length ?? 0,
  });
  if (started) {
    Promise.resolve()
      .then(() => executeAnalysisJob(payload, recovery?.state.analysis.checkpoint || existing?.analysisCheckpoint, recovery))
      .catch((err) => {
        logError("audit.seo-aeo-geo.analysis.unhandled", {
          sessionId,
          message: err?.message || String(err),
        });
      });
  }
  return publicShape(job);
}

export function getSeoAeoGeoAnalysisJob(sessionId) {
  return publicShape(getPublicJob(JOB_TYPE, sessionId));
}

export async function getSeoAeoGeoAnalysisJobFresh(sessionId) {
  const job = await getPublicJobFresh(JOB_TYPE, sessionId);
  const recovery = await readWebsiteSeoRecoveryAnalysis(sessionId);
  if (!recovery) return publicShape(job);
  if (recovery.analysis && websiteRecoveryDigest({ payload: recovery.input.payload,
    forensicDigest: forensicCheckpointDigest(recovery.input.payload) }) !== recovery.state.analysis.digest) {
    throw new Error("Retained linked analysis no longer matches the forensic policy/evidence digest");
  }
  const phase = recovery.state.analysis.status;
  const expired = Date.now() >= Date.parse(recovery.state.deadline);
  return publicShape({ sessionId, status: phase === "pending" ? "queued" : phase === "running" && expired ? "held-expired-unknown" : phase,
    analysis: recovery.analysis, error: recovery.state.analysis.error });
}

export async function flushSeoAeoGeoAnalysisJobs(options = {}) {
  return flushJobStoreWrites(options);
}

export default { startSeoAeoGeoAnalysisJob, getSeoAeoGeoAnalysisJob, getSeoAeoGeoAnalysisJobFresh, flushSeoAeoGeoAnalysisJobs };
