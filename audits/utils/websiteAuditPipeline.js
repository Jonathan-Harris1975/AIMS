import { readRamsRemediationCompletion } from "./ramsRemediationCompletion.js";
import { getRamsWebsiteDispatchConfig } from "./ramsWebsiteDispatch.js";
import { info, error as logError } from "../../logger.js";
import {
  completeJob,
  failJob,
  flushJobStoreWrites,
  getPublicJobFresh,
  getMostRecentActiveJobFresh,
  queueJob,
  startJob,
  updateJob,
} from "../../services/shared/utils/jobStore.js";
import { sanitizeSessionId } from "../../services/shared/utils/sessionId.js";
import { makeAuditJobType } from "./auditPaths.js";
import { startAuditRun } from "./orchestrator.js";
import { getGithubWorkflowRun } from "./githubDispatch.js";
import {
  auditKeyFromPublicUrl,
  cleanupAuditPrefix,
  getAuditBucketName,
  publishAuditBuffer,
  publishAuditJson,
  publishAuditText,
  readAuditJson,
  readBoundedAuditJson,
} from "./publishAuditArtifacts.js";
import {
  buildWebsiteAuditHtml,
  compactWebsiteAuditInputs,
  evaluateWebsiteAuditStageHealth,
  renderWebsiteAuditPdf,
  runWebsiteAuditCouncil,
} from "./websiteAuditCouncil.js";
import { assertRamsWebsiteDispatchConfigured, dispatchWebsiteAuditToRams } from "./ramsWebsiteDispatch.js";
import { compactWebsiteAuditPolicy, websiteAuditDefaultExclusions } from "./websiteAuditPolicy.js";
import { buildWebsiteDiscoveryEvidence, loadWebsiteDiscoveryImport } from "./websiteDiscoveryEvidence.js";
import { readCommonCrawlPageRank } from "./commonCrawlPageRank.js";
import { loadWebsiteCollectedObservations } from "./websiteDiscoveryCollection.js";
import { loadWebsiteDiscoveryRetainedProviderSamples } from "./websiteDiscoveryProviderLedger.js";
import { buildWebsiteIssue170Coverage, issue170CoverageLedger } from "./websiteIssue170Coverage.js";
import {
  acceptWebsiteSeoRecoverySource, budgetWebsiteSeoRecoveryRequest, claimWebsiteSeoRecoveryDispatch,
  claimWebsiteSeoRecoveryPhase, finishWebsiteSeoRecoveryPhase, loadWebsiteSeoRecoverySnapshot,
  loadVerifiedWebsiteSeoRecoverySource,
  makeWebsiteSeoRecoverySnapshot, prepareWebsiteSeoRecovery, readWebsiteSeoRecovery, updateWebsiteSeoRecovery,
  websiteRecoveryDigest, websiteSeoRecoveryForSuccessor, websiteSeoRecoveryIds, websiteSeoRecoveryProvenance,
  websiteSeoRecoveryReferenceKeys, websiteSeoRecoveryStore,
  websiteSeoRecoveryStageProjection,
  websiteSeoRecoveryStatus,
} from "./websiteSeoRecovery.js";

export const WEBSITE_PIPELINE_AUDIT_TYPE = "website";
export const WEBSITE_PIPELINE_JOB_TYPE = makeAuditJobType(WEBSITE_PIPELINE_AUDIT_TYPE);
const DEFAULT_WEBSITE_URL = "https://jonathan-harris.online";
const WEBSITE_ACTIVE_RUN_REUSE_MS = Number(process.env.WEBSITE_AUDIT_RUN_REUSE_ACTIVE_MS || 6 * 60 * 60 * 1000);
const AUDIT_ARTEFACT_READ_ATTEMPTS = Math.max(1, Number(process.env.AUDIT_ARTEFACT_READ_ATTEMPTS || 3));
const AUDIT_ARTEFACT_READ_TIMEOUT_MS = Math.max(1000, Number(process.env.AUDIT_ARTEFACT_READ_TIMEOUT_MS || 15000));
const AUDIT_ARTEFACT_READY_TIMEOUT_MS = Math.max(5000, Number(process.env.AUDIT_ARTEFACT_READY_TIMEOUT_MS || 120000));
const AUDIT_ARTEFACT_READY_POLL_MS = Math.max(250, Number(process.env.AUDIT_ARTEFACT_READY_POLL_MS || 2000));
const WEBSITE_AUDIT_FINALISATION_STALE_MS = Math.max(60000, Number(process.env.WEBSITE_AUDIT_FINALISATION_STALE_MS || 15 * 60 * 1000));
const WEBSITE_AUDIT_CHILD_RECONCILE_AFTER_MS = Math.max(30000, Number(process.env.WEBSITE_AUDIT_CHILD_RECONCILE_AFTER_MS || 90 * 1000));
const WEBSITE_AUDIT_CHILD_RECONCILE_INTERVAL_MS = Math.max(30000, Number(process.env.WEBSITE_AUDIT_CHILD_RECONCILE_INTERVAL_MS || 60 * 1000));
const finalisationPromises = new Map();

export const WEBSITE_PIPELINE_STAGES = Object.freeze([
  {
    key: "digitalGrowth",
    auditType: "digital-growth",
    workflowId: "digital-growth-audit.yml",
    callbackPath: "/audits/digital-growth/callback",
    prefixLeaf: "digital-growth",
  },
  {
    key: "seoAeoGeo",
    auditType: "seo-aeo-geo",
    workflowId: "seo-aeo-geo-forensic.yml",
    callbackPath: "/audits/seo-aeo-geo/callback",
    prefixLeaf: "seo-aeo-geo",
  },
  {
    key: "mobileUx",
    auditType: "mobile-ux",
    workflowId: "mobile-ux-hard-gate.yml",
    callbackPath: "/audits/mobile-ux/callback",
    prefixLeaf: "mobile-ux",
  },
]);

function workflowRunIdFromUrl(value) {
  const match = String(value || "").match(/\/actions\/runs\/(\d+)(?:[/?#]|$)/);
  return match ? match[1] : null;
}

function isGithubRunTerminal(run) {
  return String(run?.status || "").toLowerCase() === "completed";
}

async function reconcileCurrentChildStage(parent) {
  const stage = stageDefinition(parent?.currentStage);
  if (!stage) return parent;
  const stageState = parent?.stages?.[stage.key];
  if (!stageState || ["completed", "failed"].includes(String(stageState.status || "").toLowerCase())) return parent;

  const runId = String(stageState.workflowRunId || workflowRunIdFromUrl(stageState.workflowRunUrl) || "").trim();
  if (!runId) return parent;

  const startedAt = Date.parse(stageState.dispatchedAt || stageState.startedAt || parent.updatedAt || "");
  if (!Number.isFinite(startedAt) || Date.now() - startedAt < WEBSITE_AUDIT_CHILD_RECONCILE_AFTER_MS) return parent;

  const lastCheckAt = Date.parse(stageState.lastWorkflowReconcileAt || "");
  if (Number.isFinite(lastCheckAt) && Date.now() - lastCheckAt < WEBSITE_AUDIT_CHILD_RECONCILE_INTERVAL_MS) return parent;

  let run;
  try {
    run = await getGithubWorkflowRun({ runId });
  } catch (err) {
    logError("audit.website.pipeline.child_reconcile_lookup_failed", {
      pipelineSessionId: parent.sessionId,
      auditType: stage.auditType,
      runId,
      message: err?.message || String(err),
    });
    await persistParent(parent.sessionId, {
      stages: {
        ...(parent.stages || {}),
        [stage.key]: {
          ...stageState,
          lastWorkflowReconcileAt: new Date().toISOString(),
          workflowReconcileError: err?.message || String(err),
        },
      },
    });
    return parent;
  }

  const checkedAt = new Date().toISOString();
  if (!isGithubRunTerminal(run)) {
    return persistParent(parent.sessionId, {
      stages: {
        ...(parent.stages || {}),
        [stage.key]: {
          ...stageState,
          workflowRunId: String(run.runId || runId),
          workflowRunUrl: run.workflowRunUrl || stageState.workflowRunUrl || null,
          githubRunStatus: run.status || null,
          githubRunConclusion: run.conclusion || null,
          lastWorkflowReconcileAt: checkedAt,
        },
      },
    });
  }

  const conclusion = String(run.conclusion || "unknown").toLowerCase();
  const error = conclusion === "success"
    ? "GitHub audit workflow completed successfully but AIMS did not receive the required terminal child callback; treating the stage as failed closed to prevent a permanently running monthly audit."
    : `GitHub audit workflow reached terminal conclusion '${conclusion}' without a terminal child callback.`;

  info("audit.website.pipeline.child_reconciled_terminal_run", {
    pipelineSessionId: parent.sessionId,
    auditType: stage.auditType,
    runId,
    conclusion,
  });

  failJob(makeAuditJobType(stage.auditType), stageState.sessionId, new Error(error), {
    pipelineSessionId: parent.sessionId,
    reportPrefix: stageState.reportPrefix,
    workflowRunUrl: run.workflowRunUrl || stageState.workflowRunUrl || null,
    workflowRunId: String(run.runId || runId),
    githubRunStatus: run.status || null,
    githubRunConclusion: conclusion,
    reconciledFromGithub: true,
  });
  await flushJobStoreWrites({ throwOnError: false });

  await resumeWebsiteAuditPipelineFromChild({
    auditType: stage.auditType,
    result: {
      sessionId: stageState.sessionId,
      status: "failed",
      error,
      job: {
        ...stageState,
        sessionId: stageState.sessionId,
        pipelineSessionId: parent.sessionId,
        auditType: stage.auditType,
        status: "failed",
        reportPrefix: stageState.reportPrefix,
        workflowRunUrl: run.workflowRunUrl || stageState.workflowRunUrl || null,
        workflowRunId: String(run.runId || runId),
        githubRunStatus: run.status || null,
        githubRunConclusion: conclusion,
        lastWorkflowReconcileAt: checkedAt,
        finishedAt: run.updatedAt || checkedAt,
        error,
      },
    },
  });

  return getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, parent.sessionId);
}

function safeSegment(value) {
  return String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100) || "website-audit";
}

export function websitePipelineTempPrefix(sessionId) {
  return `audits/_tmp/website/${safeSegment(sessionId)}`;
}

export function websitePipelineFinalKeys(sessionId, date = new Date()) {
  const month = date.toISOString().slice(0, 7);
  const prefix = `audits/website/${month}/${safeSegment(sessionId)}`;
  return {
    prefix,
    pdf: `${prefix}/website-audit.pdf`,
    html: `${prefix}/website-audit.html`,
    json: `${prefix}/website-audit.json`,
  };
}

export function websitePipelineFinalKey(sessionId, date = new Date()) {
  return websitePipelineFinalKeys(sessionId, date).pdf;
}

export function websitePipelineChildSessionId(parentSessionId, auditType) {
  const parent = safeSegment(parentSessionId).slice(0, 80);
  const leaf = safeSegment(auditType).slice(0, 30);
  return sanitizeSessionId(`${parent}-${leaf}`, `AUD-${leaf.toUpperCase()}`);
}

function stageDefinition(auditType) {
  return WEBSITE_PIPELINE_STAGES.find((stage) => stage.auditType === auditType) || null;
}

function stageIndex(auditType) {
  return WEBSITE_PIPELINE_STAGES.findIndex((stage) => stage.auditType === auditType);
}

function parentStageMetadata(parentSessionId, stage, websiteUrl) {
  return {
    sessionId: websitePipelineChildSessionId(parentSessionId, stage.auditType),
    auditType: stage.auditType,
    status: "queued",
    reportPrefix: `${websitePipelineTempPrefix(parentSessionId)}/${stage.prefixLeaf}`,
    websiteUrl,
  };
}

async function persistParent(sessionId, metadata) {
  const job = updateJob(WEBSITE_PIPELINE_JOB_TYPE, sessionId, metadata);
  await flushJobStoreWrites({ throwOnError: true });
  return job;
}

async function advanceParentForStage(parentSessionId, next, previous, {
  persist = persistParent, restore = updateJob, flush = flushJobStoreWrites,
} = {}) {
  try { return await persist(parentSessionId, next); }
  catch (error) {
    // No child dispatch has occurred yet. Restore the last committed stage so
    // its callback or the status reconciler can advance it after R2 recovers.
    restore(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId, {
      ...previous, stageAdmissionError: error.message,
      ...(!previous.currentStage ? {status:"failed",phase:"stage-admission-failed",error} : {}),
    });
    await flush({ throwOnError: false });
    throw error;
  }
}

const stageDispatches = new Map();
function singleStageDispatch(key, run) {
  if (stageDispatches.has(key)) return stageDispatches.get(key);
  const pending = Promise.resolve().then(run).finally(() => stageDispatches.delete(key));
  stageDispatches.set(key, pending);
  return pending;
}

function dispatchStage(parentSessionId, stage, parentJob) {
  return singleStageDispatch(`${parentSessionId}:${stage.auditType}`, () => performStageDispatch(parentSessionId, stage, parentJob));
}

async function performStageDispatch(parentSessionId, stage, parentJob) {
  const websiteUrl = parentJob.websiteUrl || DEFAULT_WEBSITE_URL;
  const child = parentStageMetadata(parentSessionId, stage, websiteUrl);
  const stages = { ...(parentJob.stages || {}), [stage.key]: child };
  await advanceParentForStage(parentSessionId, {
    status: "running",
    phase: stage.auditType,
    currentStage: stage.auditType,
    stageAdmissionError: undefined,
    stages,
    updatedAt: new Date().toISOString(),
  }, parentJob);

  try {
    const result = await startAuditRun({
      auditType: stage.auditType,
      workflowId: stage.workflowId,
      callbackPath: stage.callbackPath,
      body: {
        sessionId: child.sessionId,
        websiteUrl,
        reportPrefix: child.reportPrefix,
        requestedBy: "AIMS website audit pipeline",
        notes: `Temporary child stage of website audit pipeline ${parentSessionId}. AIMS owns sequencing and final retention. Blog and transcript routes are delegated to their \
dedicated R2 audit pipelines; podcast routes remain in scope.`,
        excludePatterns: websiteAuditDefaultExclusions(stage.auditType),
        pipelineSessionId: parentSessionId,
        temporaryArtifacts: true,
        suppressLatest: true,
        runCouncil: false,
        runSeoAeoGeoCouncil: false,
        runMobileUxCouncil: false,
      },
    });
    await persistParent(parentSessionId, {
      stages: {
        ...stages,
        [stage.key]: {
          ...child,
          status: result.status || "queued",
          workflowRunUrl: result.workflowRunUrl || result.dispatch?.workflowRunUrl || null,
          workflowRunId: result.workflowRunId || result.dispatch?.workflowRunId || null,
          dispatchedAt: result.dispatch?.dispatchedAt || new Date().toISOString(),
          callbackUrl: result.callbackUrl || null,
        },
      },
    });
    return result;
  } catch (err) {
    const failedStage = {
      ...child,
      status: "failed",
      error: err?.message || String(err),
      finishedAt: new Date().toISOString(),
    };
    await persistParent(parentSessionId, { stages: { ...stages, [stage.key]: failedStage } });
    logError("audit.website.pipeline.stage_dispatch_failed", {
      pipelineSessionId: parentSessionId,
      auditType: stage.auditType,
      message: failedStage.error,
    });
    return { ok: false, status: "failed", error: failedStage.error, job: failedStage };
  }
}

async function continueAfterDispatchFailure(parentSessionId, failedAuditType) {
  const index = stageIndex(failedAuditType);
  const next = WEBSITE_PIPELINE_STAGES[index + 1];
  const parent = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId);
  if (!parent) return null;
  if (next) {
    const result = await dispatchStage(parentSessionId, next, parent);
    if (!result?.ok && result?.status === "failed") {
      return continueAfterDispatchFailure(parentSessionId, next.auditType);
    }
    return result;
  }
  return scheduleFinalisation(parentSessionId);
}

export async function startWebsiteAuditPipeline(body = {}) {
  if (String(body.sessionId || "").includes("seo-recovery-")) throw new Error("Use the governed SEO-only recovery admission for reserved successor identities");
  // Fail before dispatching expensive audit workflows when the final RAMS handoff
  // cannot possibly succeed. RAMS availability is handled by MAST wake-up, but
  // the URL and shared bearer secret must already be configured in AIMS.
  assertRamsWebsiteDispatchConfigured();
  if (body.auditMonth && !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(body.auditMonth)) throw new Error("Invalid website audit month");
  const forceNewRun = body.forceNewRun === true
    || ["1", "true", "yes", "on"].includes(String(body.forceNewRun || body.force || "").trim().toLowerCase());
  const explicitSessionId = body.sessionId
    ? sanitizeSessionId(body.sessionId, "AUD-WEBSITE")
    : null;

  if (!explicitSessionId && !forceNewRun) {
    const active = await getMostRecentActiveJobFresh(WEBSITE_PIPELINE_JOB_TYPE, {
      maxAgeMs: WEBSITE_ACTIVE_RUN_REUSE_MS,
      excludeLinkedRecovery: true,
    });
    if (active) {
      return {
        ok: active.status !== "failed",
        auditType: WEBSITE_PIPELINE_AUDIT_TYPE,
        sessionId: active.sessionId,
        status: active.status,
        currentStage: active.currentStage || null,
        reusedActiveRun: true,
        message: "A website audit pipeline is already active; returning the existing canonical run.",
        finalReportKey: active.finalReportKey || null,
        finalReportKeys: active.finalReportKeys || null,
        job: active,
      };
    }
  }

  const sessionId = explicitSessionId || sanitizeSessionId(`website-${Date.now()}`, "AUD-WEBSITE");
  const existing = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, sessionId);
  if (existing && ["queued", "running", "completed"].includes(existing.status) && !forceNewRun) {
    return { ok: existing.status !== "failed", auditType: WEBSITE_PIPELINE_AUDIT_TYPE, sessionId, status: existing.status, reused: true, job: existing };
  }

  const websiteUrl = String(body.websiteUrl || DEFAULT_WEBSITE_URL).trim().replace(/\/+$/, "");
  const tempPrefix = websitePipelineTempPrefix(sessionId);
  const finalReportKeys = body.auditMonth
    ? websitePipelineFinalKeys(sessionId, new Date(`${body.auditMonth}-15T12:00:00Z`))
    : websitePipelineFinalKeys(sessionId);
  queueJob(WEBSITE_PIPELINE_JOB_TYPE, sessionId, {
    auditType: WEBSITE_PIPELINE_AUDIT_TYPE,
    auditMonth: body.auditMonth || undefined,
    websiteUrl,
    requestedBy: body.requestedBy || "MAST",
    notes: body.notes || "",
    phase: "queued",
    currentStage: null,
    tempPrefix,
    finalReportKey: finalReportKeys.pdf,
    finalReportKeys,
    retentionPolicy: "conditional-final-set-with-failure-evidence-retention",
    websiteAuditPolicy: compactWebsiteAuditPolicy(),
    stages: {},
  });
  startJob(WEBSITE_PIPELINE_JOB_TYPE, sessionId, {
    auditType: WEBSITE_PIPELINE_AUDIT_TYPE,
    auditMonth: body.auditMonth || undefined,
    websiteUrl,
    requestedBy: body.requestedBy || "MAST",
    notes: body.notes || "",
    phase: "digital-growth",
    currentStage: "digital-growth",
    tempPrefix,
    finalReportKey: finalReportKeys.pdf,
    finalReportKeys,
    retentionPolicy: "conditional-final-set-with-failure-evidence-retention",
    websiteAuditPolicy: compactWebsiteAuditPolicy(),
    stages: {},
  });
  try {
    await flushJobStoreWrites({ throwOnError: true });
  } catch (error) {
    failJob(WEBSITE_PIPELINE_JOB_TYPE, sessionId, error, { phase: "admission-failed", currentStage: null });
    await flushJobStoreWrites({ throwOnError: false });
    throw error;
  }

  const first = WEBSITE_PIPELINE_STAGES[0];
  const result = await dispatchStage(sessionId, first, await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, sessionId));
  if (!result?.ok && result?.status === "failed") {
    await continueAfterDispatchFailure(sessionId, first.auditType);
  }

  const job = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, sessionId);
  info("audit.website.pipeline.started", { sessionId, websiteUrl, finalReportKeys });
  return {
    ok: true,
    auditType: WEBSITE_PIPELINE_AUDIT_TYPE,
    sessionId,
    status: job?.status || "running",
    currentStage: job?.currentStage || first.auditType,
    finalReportKey: finalReportKeys.pdf,
    finalReportKeys,
    job,
  };
}

export async function startWebsiteSeoRecovery(rootSessionId, body = {}, {
  store = websiteSeoRecoveryStore, getJob = id => getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, id),
  read = readAuditJson, loadStage = loadChildStage, startSource = startAuditRun,
  assertReady = assertRamsWebsiteDispatchConfigured,
  saveParent = async (id, metadata) => {
    queueJob(WEBSITE_PIPELINE_JOB_TYPE, id, metadata);
    startJob(WEBSITE_PIPELINE_JOB_TYPE, id, metadata);
    await flushJobStoreWrites({ throwOnError: true });
  }, now = new Date(),
} = {}) {
  if (body.reason !== "exact-analysis-inputs-unavailable" || !/^[a-f0-9]{64}$/.test(body.originalReportDigest || "")) {
    throw Object.assign(new Error("SEO recovery requires the original report digest and exact-input limitation"), { status: 400 });
  }
  const ids = websiteSeoRecoveryIds(rootSessionId);
  let state = await readWebsiteSeoRecovery(rootSessionId, store), snapshot;
  if (!state) {
    const parent = await getJob(rootSessionId);
    if (!parent?.finalReportKeys?.json) throw new Error("Original Website failure report is unavailable");
    const report = await read({ key: parent.finalReportKeys.json });
    const stages = await Promise.all(WEBSITE_PIPELINE_STAGES.filter(stage => stage.key !== "seoAeoGeo")
      .map(async stage => [stage.key, await loadStage(rootSessionId, stage, parent)]));
    const stageReports = Object.fromEntries(stages);
    const health = evaluateWebsiteAuditStageHealth({ ...stageReports, seoAeoGeo: {} });
    if (health.stages.some(stage => stage.key !== "seoAeoGeo" && !stage.completed)) {
      throw new Error("SEO-only recovery cannot replace another incomplete Website source stage");
    }
    const references = await Promise.all(websiteSeoRecoveryReferenceKeys(parent).map(async key =>
      ({ key, digest: websiteRecoveryDigest(await read({ key })) })));
    snapshot = makeWebsiteSeoRecoverySnapshot({ parent, report, stageReports, references,
      expectedReportDigest: body.originalReportDigest, now });
    state = await prepareWebsiteSeoRecovery(snapshot, { store });
  } else {
    if (state.originalReportDigest !== body.originalReportDigest) throw new Error("SEO recovery original report digest changed");
    // Complete a possibly interrupted index write without renewing the claim.
    state = await prepareWebsiteSeoRecovery({ rootSessionId }, { store });
  }
  snapshot = await loadWebsiteSeoRecoverySnapshot(state, { store, read });
  let successor = await getJob(ids.sessionId);
  if (successor && successor.linkedRecovery?.snapshotDigest !== state.snapshotDigest) throw new Error("Linked Website successor identity is already in use");
  if (state.dispatch.status === "unclaimed") assertReady();
  const claim = await claimWebsiteSeoRecoveryDispatch(state, { store });
  if (claim.changed && !successor) {
    const seo = WEBSITE_PIPELINE_STAGES.find(stage => stage.key === "seoAeoGeo");
    await saveParent(ids.sessionId, {
      auditType: "website", websiteUrl: snapshot.websiteUrl, requestedBy: "Governed linked SEO-only recovery",
      notes: snapshot.limitation, phase: "seo-aeo-geo", currentStage: "seo-aeo-geo",
      tempPrefix: websitePipelineTempPrefix(ids.sessionId), finalReportKeys: websitePipelineFinalKeys(ids.sessionId, new Date(state.createdAt)),
      retentionPolicy: "linked-recovery-preserves-original-and-new-source-evidence",
      linkedRecovery: { schemaVersion: state.schemaVersion, rootSessionId, claimKey: state.key, snapshotDigest: state.snapshotDigest },
      stages: { digitalGrowth: snapshot.originalParent.stages.digitalGrowth, mobileUx: snapshot.originalParent.stages.mobileUx,
        seoAeoGeo: parentStageMetadata(ids.sessionId, seo, snapshot.websiteUrl) },
    });
  }
  if (claim.changed) {
    state = claim.state;
    try {
      const dispatched = await startSource({ auditType: "seo-aeo-geo", workflowId: "seo-aeo-geo-forensic.yml", recoveryAdmission: state,
        callbackPath: "/audits/seo-aeo-geo/callback", body: {
          sessionId: ids.seoSessionId, websiteUrl: snapshot.websiteUrl, reportPrefix: ids.seoPrefix,
          workflowRef: state.workflowRef,
          pipelineSessionId: ids.sessionId, temporaryArtifacts: true, suppressLatest: true, requireExactWorkflowSession: true,
          requestedBy: "Governed linked SEO-only recovery", notes: `New observation linked to failed ${rootSessionId}. ${snapshot.limitation}`,
          excludePatterns: websiteAuditDefaultExclusions("seo-aeo-geo"),
        } });
      state = (await updateWebsiteSeoRecovery(state, current => {
        current.dispatch = { ...current.dispatch, status: "dispatched", workflowRunId: dispatched.dispatch?.workflowRunId || null,
          workflowRunUrl: dispatched.dispatch?.workflowRunUrl || null, workflowHeadSha: dispatched.dispatch?.workflowHeadSha || null }; return current;
      }, { store })).state;
    } catch (error) {
      // GitHub may have accepted the original request. Never issue a second
      // source dispatch from a timeout, restart, lease expiry or another POST.
      await updateWebsiteSeoRecovery(state, current => {
        current.dispatch.error = String(error.message || error).slice(0, 1000); return current;
      }, { store });
    }
  } else state = claim.state;
  successor = await getJob(ids.sessionId);
  return { ok: true, accepted: true, reused: !claim.changed, originalSessionId: rootSessionId, sessionId: ids.sessionId,
    status: successor?.status || "running", statusUrl: `/audits/website/jobs/${ids.sessionId}`,
    sourceDispatchStatus: state.dispatch.status, recoveryDeadline: state.deadline, job: successor };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalisePrefix(value) {
  return String(value || "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

function privateAuditReferenceForKey(key) {
  const bucket = String(getAuditBucketName() || "").trim();
  const cleanKey = normalisePrefix(key);
  return bucket && cleanKey ? `r2://${bucket}/${cleanKey}` : "";
}

function uniqueLocations(values = []) {
  const seen = new Set();
  return values.map((value) => String(value || "").trim()).filter((value) => {
    if (!value || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

async function withTimeout(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readAuditJsonLocation(location) {
  const value = String(location || "").trim();
  if (!value) throw new Error("Audit JSON location is empty");
  const key = auditKeyFromPublicUrl(value);
  if (!key) throw new Error(`Audit JSON reference is outside the private audits bucket: ${value}`);
  const errors = [];

  for (let attempt = 1; attempt <= AUDIT_ARTEFACT_READ_ATTEMPTS; attempt += 1) {
    try {
      const data = await withTimeout(
        readAuditJson({ key }),
        AUDIT_ARTEFACT_READ_TIMEOUT_MS,
        `R2 audit JSON read for ${key}`
      );
      return { data, location: privateAuditReferenceForKey(key), transport: "r2-sdk", attempt };
    } catch (err) {
      errors.push(`R2 attempt ${attempt}: ${err?.message || String(err)}`);
    }

    if (attempt < AUDIT_ARTEFACT_READ_ATTEMPTS) await wait(attempt * 500);
  }

  throw new Error(errors.join(" | ") || `Unable to read private audit JSON from ${value}`);
}

async function loadJsonArtefact(label, locations = []) {
  const diagnostics = [];
  for (const location of uniqueLocations(locations)) {
    try {
      const loaded = await readAuditJsonLocation(location);
      return { value: loaded.data, loadedFrom: loaded.location, transport: loaded.transport, attempt: loaded.attempt, errors: diagnostics };
    } catch (err) {
      diagnostics.push(`${location}: ${err?.message || String(err)}`);
    }
  }
  return { value: null, loadedFrom: null, transport: null, attempt: null, errors: diagnostics.length ? diagnostics : [`No ${label} location was available`] };
}

function stageArtefactLocations({ stageState, childJob, reportPrefix, directKey, artefactName }) {
  return uniqueLocations([
    childJob?.[directKey],
    stageState?.[directKey],
    childJob?.artefacts?.[artefactName],
    stageState?.artefacts?.[artefactName],
    `${reportPrefix}/${artefactName}`,
  ]);
}

function compactArtefactLoadDiagnostic(load = {}) {
  return {
    loaded: Boolean(load.loadedFrom),
    loadedFrom: load.loadedFrom || null,
    transport: load.transport || null,
    attempt: load.attempt || null,
    errors: Array.isArray(load.errors) ? load.errors.slice(0, 12) : [],
  };
}

const STAGE_REQUIRED_ARTEFACT_DIAGNOSTIC_KEYS = Object.freeze({
  "digital-growth": ["reportJson", "summary", "evidence"],
  "seo-aeo-geo": ["reportJson", "summary", "coverage"],
  "mobile-ux": ["reportJson", "summary", "coverage", "evidence", "execution", "preflight"],
});

function requiredArtefactReadiness(auditType, artefacts = {}) {
  const required = STAGE_REQUIRED_ARTEFACT_DIAGNOSTIC_KEYS[auditType] || ["reportJson"];
  const missing = required.filter((key) => artefacts?.[key]?.loaded !== true);
  return { required, missing, ready: missing.length === 0 };
}

async function loadChildStageOnce(parentSessionId, stage, parentJob) {
  const stageState = parentJob?.stages?.[stage.key] || {};
  const expectedChildId = stageState.sessionId || websitePipelineChildSessionId(parentSessionId, stage.auditType);
  const expectedReportPrefix = normalisePrefix(
    stageState.reportPrefix || `${websitePipelineTempPrefix(parentSessionId)}/${stage.prefixLeaf}`
  );
  const childJob = await getPublicJobFresh(makeAuditJobType(stage.auditType), expectedChildId);
  const mismatches = [];

  if (childJob?.pipelineSessionId && childJob.pipelineSessionId !== parentSessionId) {
    mismatches.push(`Child job pipelineSessionId ${childJob.pipelineSessionId} does not match ${parentSessionId}`);
  }
  if (childJob?.reportPrefix && normalisePrefix(childJob.reportPrefix) !== expectedReportPrefix) {
    mismatches.push(`Child job reportPrefix ${childJob.reportPrefix} does not match ${expectedReportPrefix}`);
  }

  const trustedChildJob = mismatches.length ? null : childJob;
  const [reportLoad, summaryLoad, coverageLoad, evidenceLoad, executionLoad, preflightLoad, reconciliationLoad] = await Promise.all([
    loadJsonArtefact("report.json", stageArtefactLocations({ stageState, childJob: trustedChildJob, reportPrefix: expectedReportPrefix, directKey: "reportJsonUrl", artefactName: "report.json" })),
    loadJsonArtefact("summary.json", stageArtefactLocations({ stageState, childJob: trustedChildJob, reportPrefix: expectedReportPrefix, directKey: "summaryUrl", artefactName: "summary.json" })),
    loadJsonArtefact("coverage.json", stageArtefactLocations({ stageState, childJob: trustedChildJob, reportPrefix: expectedReportPrefix, directKey: "coverageUrl", artefactName: "coverage.json" })),
    loadJsonArtefact("evidence.json", stageArtefactLocations({ stageState, childJob: trustedChildJob, reportPrefix: expectedReportPrefix, directKey: "evidenceUrl", artefactName: "evidence.json" })),
    loadJsonArtefact("execution.json", stageArtefactLocations({ stageState, childJob: trustedChildJob, reportPrefix: expectedReportPrefix, directKey: "executionUrl",
       artefactName: "execution.json" })),
    loadJsonArtefact("preflight.json", stageArtefactLocations({
      stageState,
      childJob: trustedChildJob,
      reportPrefix: expectedReportPrefix,
      directKey: "preflightUrl",
      artefactName: "preflight.json",
    })),
    loadJsonArtefact("reconciliation.json", uniqueLocations([
      ...stageArtefactLocations({ stageState, childJob: trustedChildJob, reportPrefix: expectedReportPrefix, directKey: "reconciliationUrl", artefactName: "reconciliation.json" }),
      trustedChildJob?.reconciliationUrl,
      stageState?.reconciliationUrl,
      `${expectedReportPrefix}/reconciliation.json`,
    ])),
  ]);

  const report = reportLoad.value && typeof reportLoad.value === "object" ? reportLoad.value : {};
  const summary = summaryLoad.value && typeof summaryLoad.value === "object" ? summaryLoad.value : {};
  const coverage = coverageLoad.value && typeof coverageLoad.value === "object" ? coverageLoad.value : {};
  const evidence = evidenceLoad.value && typeof evidenceLoad.value === "object" ? evidenceLoad.value : {};
  const execution = executionLoad.value && typeof executionLoad.value === "object" ? executionLoad.value : {};
  const preflight = preflightLoad.value && typeof preflightLoad.value === "object" ? preflightLoad.value : {};
  const reconciliation = reconciliationLoad.value && typeof reconciliationLoad.value === "object" ? reconciliationLoad.value : {};
  const completionState = String(
    report.auditCompletionState
      || report.analysisCompletionState
      || report.analysis?.auditCompletionState
      || coverage.auditCompletionState
      || summary.auditCompletionState
      || ""
  ).trim().toLowerCase();
  const status = trustedChildJob?.status
    || stageState.status
    || (completionState === "complete" ? "completed" : "unknown");
  const reportJsonUrl = trustedChildJob?.reportJsonUrl
    || stageState.reportJsonUrl
    || privateAuditReferenceForKey(`${expectedReportPrefix}/report.json`)
    || null;

  const loadDiagnostics = {
    expectedParentSessionId: parentSessionId,
    expectedChildSessionId: expectedChildId,
    expectedReportPrefix,
    childJobFound: Boolean(childJob),
    childJobTrusted: Boolean(trustedChildJob),
    mismatches,
    artefacts: {
      reportJson: compactArtefactLoadDiagnostic(reportLoad),
      summary: compactArtefactLoadDiagnostic(summaryLoad),
      coverage: compactArtefactLoadDiagnostic(coverageLoad),
      evidence: compactArtefactLoadDiagnostic(evidenceLoad),
      execution: compactArtefactLoadDiagnostic(executionLoad),
      preflight: compactArtefactLoadDiagnostic(preflightLoad),
      reconciliation: compactArtefactLoadDiagnostic(reconciliationLoad),
    },
  };
  loadDiagnostics.required = requiredArtefactReadiness(stage.auditType, loadDiagnostics.artefacts);

  return {
    ...report,
    auditType: stage.auditType,
    sessionId: expectedChildId,
    pipelineSessionId: parentSessionId,
    reportPrefix: expectedReportPrefix,
    status,
    auditCompletionState: report.auditCompletionState
      || report.analysisCompletionState
      || report.analysis?.auditCompletionState
      || coverage.auditCompletionState
      || summary.auditCompletionState
      || trustedChildJob?.auditCompletionState
      || stageState.auditCompletionState
      || null,
    summary: report.summary || summary,
    coverage: report.coverage || coverage,
    // Use the independently retained coverage artefact, not the model's report appendix.
    ...(stage.auditType === "seo-aeo-geo" ? { discoverySourceCoverage: coverage } : {}),
    evidence: report.evidence || evidence,
    execution: report.execution || execution,
    preflight: report.preflight || preflight,
    reconciliation: report.reconciliation || reconciliation,
    reportUrl: trustedChildJob?.reportUrl || stageState.reportUrl || privateAuditReferenceForKey(`${expectedReportPrefix}/report.html`) || null,
    reportJsonUrl,
    summaryUrl: trustedChildJob?.summaryUrl || stageState.summaryUrl || privateAuditReferenceForKey(`${expectedReportPrefix}/summary.json`) || null,
    coverageUrl: trustedChildJob?.coverageUrl || stageState.coverageUrl || privateAuditReferenceForKey(`${expectedReportPrefix}/coverage.json`) || null,
    evidenceUrl: trustedChildJob?.evidenceUrl || stageState.evidenceUrl || privateAuditReferenceForKey(`${expectedReportPrefix}/evidence.json`) || null,
    executionUrl: trustedChildJob?.executionUrl || stageState.executionUrl || privateAuditReferenceForKey(`${expectedReportPrefix}/execution.json`) || null,
    preflightUrl: trustedChildJob?.preflightUrl || stageState.preflightUrl || privateAuditReferenceForKey(`${expectedReportPrefix}/preflight.json`) || null,
    reconciliationUrl: trustedChildJob?.reconciliationUrl || stageState.reconciliationUrl || privateAuditReferenceForKey(`${expectedReportPrefix}/reconciliation.json`) || null,
    workflowRunUrl: trustedChildJob?.workflowRunUrl || stageState.workflowRunUrl || null,
    hardGateBlocked: Boolean(
      trustedChildJob?.hardGateBlocked === true
      || report.hardGateBlocked === true
      || summary.hardGateBlocked === true
      || [trustedChildJob?.releaseVerdict, report.releaseVerdict, summary.releaseVerdict]
        .some((value) => String(value || "").trim().toUpperCase() === "BLOCKED")
    ),
    mobileQualityScore: trustedChildJob?.mobileQualityScore ?? report.mobileQualityScore ?? summary.mobileQualityScore ?? null,
    releaseVerdict: trustedChildJob?.releaseVerdict ?? report.releaseVerdict ?? summary.releaseVerdict ?? null,
    screenshotCount: trustedChildJob?.screenshotCount ?? report.screenshotCount ?? summary.screenshotCount ?? null,
    mobileFailureCount: trustedChildJob?.mobileFailureCount ?? report.mobileFailureCount ?? summary.mobileFailureCount ?? null,
    sourceRevisionSha: trustedChildJob?.sourceRevisionSha ?? report.sourceRevisionSha ?? execution.sourceRevisionSha ?? reconciliation.sourceRevisionSha ?? null,
    liveReleaseSha: trustedChildJob?.liveReleaseSha ?? report.liveReleaseSha ?? execution.liveReleaseSha ?? reconciliation.liveReleaseSha ?? null,
    liveReleaseMarkerUrl: trustedChildJob?.liveReleaseMarkerUrl ?? report.liveReleaseMarkerUrl ?? execution.liveReleaseMarkerUrl ?? reconciliation.liveReleaseMarkerUrl ?? null,
    liveSourceParity: trustedChildJob?.liveSourceParity ?? report.liveSourceParity ?? execution.liveSourceParity ?? reconciliation.liveSourceParity ?? "unverified",
    accessibilityEvidence: trustedChildJob?.accessibilityEvidence ?? report.accessibilityEvidence ?? evidence.accessibilityEvidence ?? null,
    visualDesignEvidence: trustedChildJob?.visualDesignEvidence ?? report.visualDesignEvidence ?? evidence.visualDesignEvidence ?? null,
    performanceEvidence: trustedChildJob?.performanceEvidence ?? report.performanceEvidence ?? evidence.performanceEvidence ?? null,
    searchConsoleEvidence: trustedChildJob?.searchConsoleEvidence ?? report.searchConsoleEvidence ?? evidence.searchConsoleEvidence ?? null,
    securityEvidence: trustedChildJob?.securityEvidence ?? report.securityEvidence ?? evidence.securityEvidence ?? null,
    callbackDiagnostics: trustedChildJob?.callbackDiagnostics || stageState.callbackDiagnostics || report.callbackDiagnostics || null,
    artifactLoadDiagnostics: loadDiagnostics,
    reportJsonLoaded: loadDiagnostics.artefacts.reportJson.loaded,
    requiredArtifactSetReady: loadDiagnostics.required.ready,
    jobError: trustedChildJob?.error
      || stageState.error
      || report.error
      || (mismatches.length ? { message: mismatches.join("; ") } : null)
      || (!reportLoad.value ? { message: `Unable to load ${stage.auditType} report.json: ${reportLoad.errors.join(" | ")}` } : null),
  };
}

async function loadChildStage(parentSessionId, stage, parentJob) {
  if (parentJob?.linkedRecovery) {
    const recovery = await websiteSeoRecoveryForSuccessor(parentSessionId);
    if (!recovery || recovery.snapshotDigest !== parentJob.linkedRecovery.snapshotDigest) throw new Error("Linked Website recovery source binding mismatch");
    if (stage.key !== "seoAeoGeo") {
      const snapshot = await loadWebsiteSeoRecoverySnapshot(recovery);
      return { ...snapshot.retainedStages[stage.key], linkedObservation: snapshot.observations[stage.key] };
    }
    // Its immutable genuine callback receipt, not a later mutable child-job
    // status or URL, is authoritative for this successor observation.
    return loadVerifiedWebsiteSeoRecoverySource(recovery, { reference: privateAuditReferenceForKey });
  }
  const startedAt = Date.now();
  let polls = 0;
  let currentParent = parentJob;
  let latest = null;

  while (true) {
    polls += 1;
    latest = await loadChildStageOnce(parentSessionId, stage, currentParent);
    const status = String(latest.status || "unknown").trim().toLowerCase();
    if (status !== "completed" || latest.requiredArtifactSetReady) break;
    if (Date.now() - startedAt >= AUDIT_ARTEFACT_READY_TIMEOUT_MS) break;

    info("audit.website.pipeline.waiting_for_artefacts", {
      pipelineSessionId: parentSessionId,
      auditType: stage.auditType,
      poll: polls,
      missing: latest.artifactLoadDiagnostics?.required?.missing || [],
    });
    await wait(AUDIT_ARTEFACT_READY_POLL_MS);
    currentParent = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId) || currentParent;
  }

  const waitedMs = Date.now() - startedAt;
  return {
    ...latest,
    artifactLoadDiagnostics: {
      ...(latest?.artifactLoadDiagnostics || {}),
      readinessWait: {
        polls,
        waitedMs,
        timeoutMs: AUDIT_ARTEFACT_READY_TIMEOUT_MS,
        pollMs: AUDIT_ARTEFACT_READY_POLL_MS,
        timedOut: Boolean(
          String(latest?.status || "").toLowerCase() === "completed"
          && latest?.requiredArtifactSetReady !== true
          && waitedMs >= AUDIT_ARTEFACT_READY_TIMEOUT_MS
        ),
      },
    },
  };
}

async function strictTemporaryCleanup(tempPrefix, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await cleanupAuditPrefix({ reportPrefix: tempPrefix });
      return { ...result, attempts: attempt };
    } catch (err) {
      lastError = err;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 750));
    }
  }
  throw lastError || new Error(`Temporary audit cleanup failed for ${tempPrefix}`);
}

async function cleanupWebsiteSources(parent) {
  if (parent.linkedRecovery) return { deleted: [], remaining: [], attempts: 0, retained: true };
  return strictTemporaryCleanup(parent.tempPrefix || websitePipelineTempPrefix(parent.sessionId));
}

async function runWebsiteAuditFinalisation(parentSessionId, { recovery } = {}) {
  const parent = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId);
  if (!parent) throw new Error(`Website audit pipeline job not found: ${parentSessionId}`);
  if (parent.status === "completed" && parent.finalReportJsonUrl && parent.ramsDispatch?.ok) return parent;

  const finalisationAttempt = Number(parent.finalisationAttempt || 0) + 1;
  await persistParent(parentSessionId, {
    status: "running",
    phase: "council-and-final-report",
    currentStage: "council-and-final-report",
    finalising: true,
    finalisingAt: new Date().toISOString(),
    finalisationAttempt,
    finalisationLastError: null,
  });

  const generatedAt = new Date().toISOString();
  const finalReportKeys = parent.finalReportKeys || websitePipelineFinalKeys(parentSessionId, new Date(generatedAt));
  let publishedSet = null;
  let cleanupResult = null;
  let sourceStageHealth = null;
  let ramsDispatch = null;
  try {
    const current = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId);
    const [digitalGrowth, seoAeoGeo, mobileUx] = await Promise.all(
      WEBSITE_PIPELINE_STAGES.map((stage) => loadChildStage(parentSessionId, stage, current))
    );
    const stageReports = { digitalGrowth, seoAeoGeo, mobileUx };
    sourceStageHealth = evaluateWebsiteAuditStageHealth(stageReports);
    const origin = current.websiteUrl || DEFAULT_WEBSITE_URL;
    const [advisoryInput, providerSamples, collected] = await Promise.all([
      recovery ? { importState: "linked_recovery_no_new_import" }
        : loadWebsiteDiscoveryImport({ origin, generatedAt, read: readBoundedAuditJson }),
      !recovery && (origin === "https://jonathan-harris.online" || origin === "https://jonathan-harris.online/")
        ? loadWebsiteDiscoveryRetainedProviderSamples(generatedAt) : [],
      !recovery && (origin === "https://jonathan-harris.online" || origin === "https://jonathan-harris.online/")
        ? loadWebsiteCollectedObservations(generatedAt) : [],
    ]);
    const websiteDiscovery = buildWebsiteDiscoveryEvidence({
      origin, generatedAt, sessionId: parentSessionId, stageReports, collected, ...advisoryInput,
    });
    if (websiteDiscovery && providerSamples.length) websiteDiscovery.retainedProviderSamples = providerSamples;
    if (websiteDiscovery && !recovery) websiteDiscovery.commonCrawlPageRank = readCommonCrawlPageRank(generatedAt);
    const linkedRecovery = recovery ? websiteSeoRecoveryProvenance(recovery, await loadWebsiteSeoRecoverySnapshot(recovery)) : null;
    const council = await runWebsiteAuditCouncil(stageReports, recovery ? { linkedRecovery, loadAi: async () => {
      const ai = await import("../../services/shared/utils/ai-service.js");
      return { ...ai, resilientRequest: budgetWebsiteSeoRecoveryRequest(recovery, "finalisation", ai.resilientRequest) };
    } } : {});
    const issue170Coverage = await buildWebsiteIssue170Coverage({ stageReports });
    council.issue170Coverage = issue170Coverage;
    const issue170Summary = {
      required: issue170Coverage.requiredCount, passed: issue170Coverage.passed,
      failed: issue170Coverage.failed, notVerified: issue170Coverage.notVerified,
      acceptanceComplete: issue170Coverage.acceptanceComplete,
    };
    const knownFindingIds = new Set((council.masterIssueLedger || []).map((row) => row?.findingId));
    council.masterIssueLedger = [
      ...(council.masterIssueLedger || []),
      ...issue170CoverageLedger(issue170Coverage).filter((row) => !knownFindingIds.has(row.findingId)),
    ];
    council.definitionOfDone = [
      ...(council.definitionOfDone || []),
      "All issue #170 requirements have independent evidence, including delegated R2 content, and the production release is accepted.",
    ];
    council.targetAssessment = {
      ...(council.targetAssessment || {}),
      overallMeetsTarget: Boolean(council.targetAssessment?.overallMeetsTarget && issue170Coverage.acceptanceComplete),
      issue170Acceptance: {
        complete: issue170Coverage.acceptanceComplete, required: issue170Coverage.requiredCount,
        passed: issue170Coverage.passed, failed: issue170Coverage.failed, notVerified: issue170Coverage.notVerified,
      },
    };
    const completeEvidenceContract = sourceStageHealth.ok && String(council.synthesisState || "").trim().toLowerCase() === "complete" &&
      (!recovery || council.councilVerification?.status === "verified");
    const reportType = completeEvidenceContract ? (recovery ? "linked-website-audit-recovery" : "unified-website-audit") : "controlled-website-audit-failure";
    const retentionPolicy = recovery ? "linked-recovery-preserves-original-and-new-source-evidence" :
      completeEvidenceContract ? "final-pdf-html-json-only-after-rams-acceptance" : "final-report-set-plus-retained-source-evidence";

    const html = buildWebsiteAuditHtml({
      websiteUrl: current.websiteUrl || DEFAULT_WEBSITE_URL,
      sessionId: parentSessionId,
      generatedAt,
      council,
      stageReports,
      linkedRecovery,
      websiteDiscovery,
    });
    const pdfBuffer = await renderWebsiteAuditPdf(html);

    const pdf = await publishAuditBuffer({ key: finalReportKeys.pdf, body: pdfBuffer, contentType: "application/pdf" });
    const htmlReport = await publishAuditText({ key: finalReportKeys.html, text: html, contentType: "text/html; charset=utf-8" });
    const jsonPayload = {
      schemaVersion: "website-audit-report/v2",
      remediationContractVersion: "rams-website/v1",
      auditType: WEBSITE_PIPELINE_AUDIT_TYPE,
      reportType,
      reportStatus: completeEvidenceContract ? "complete" : "incomplete",
      sessionId: parentSessionId,
      websiteUrl: current.websiteUrl || DEFAULT_WEBSITE_URL,
      generatedAt,
      retentionPolicy,
      ...(linkedRecovery ? { linkedRecovery } : {}),
      websiteAuditPolicy: compactWebsiteAuditPolicy(),
      issue170Coverage,
      sourceStageHealth,
      sourceStages: compactWebsiteAuditInputs(stageReports),
      ...(websiteDiscovery ? { websiteDiscovery } : {}),
      sourceArtifactDiagnostics: Object.fromEntries(
        Object.entries(stageReports).map(([key, value]) => [key, value.artifactLoadDiagnostics || null])
      ),
      council,
      reportSet: {
        pdf: { key: pdf.key, url: pdf.url },
        html: { key: htmlReport.key, url: htmlReport.url },
        json: { key: finalReportKeys.json },
      },
      operational: {
        orchestrator: "AIMS",
        temporaryEvidencePrefix: current.tempPrefix || websitePipelineTempPrefix(parentSessionId),
        temporaryEvidenceRetention: recovery ? "retained-linked-recovery-evidence" : completeEvidenceContract
          ? "retained-until-rams-acceptance-then-deleted"
          : "retained-for-diagnosis-and-rerun",
        ramsPipeline: "website",
        ramsDispatchPermitted: completeEvidenceContract,
        remediationRouting: {
          schemaVersion: "audit-remediation-routing/v1",
          repairExecutionPolicy: "external-agent-only",
          singleWriterRequired: true,
          auditOwnsRepair: false,
          primaryRepairAgent: "kilo",
          plannedEngineeringAgent: "cto.new",
          ownershipTransferRequired: true,
          dependencyVersionOwner: "renovate",
          mergeAuthority: "github_native_auto_merge",
          humanDecisionSurface: "hive-ui",
        },
        delegatedAuditFamilies: compactWebsiteAuditPolicy().delegatedAuditFamilies,
      },
    };
    const jsonReport = await publishAuditJson({ key: finalReportKeys.json, payload: jsonPayload });
    publishedSet = { pdf, html: htmlReport, json: jsonReport };
    const retainedArtefacts = [pdf.url, htmlReport.url, jsonReport.url];
    if (recovery) {
      if (websiteRecoveryDigest(await readAuditJson({ key: jsonReport.key })) !== websiteRecoveryDigest(jsonPayload)) {
        throw new Error("Linked Website report JSON readback failed integrity verification");
      }
      await updateWebsiteSeoRecovery(recovery, state => {
        if (state.finalisation.owner !== recovery.finalisation.owner || state.finalisation.status !== "running") throw new Error("Linked finalisation ownership changed");
        state.reportSet = { jsonKey: jsonReport.key, digest: websiteRecoveryDigest(jsonPayload),
          pdfKey: pdf.key, htmlKey: htmlReport.key, complete: completeEvidenceContract, generatedAt }; return state;
      }, { requireLive: true });
      await persistParent(parentSessionId, { finalReportKeys, finalReportPdfUrl: pdf.url, finalReportHtmlUrl: htmlReport.url,
        finalReportJsonUrl: jsonReport.url, sourceStageHealth, synthesisState: council.synthesisState, evidenceRetentionRequired: true });
    }

    if (!completeEvidenceContract) {
      const failedLabels = sourceStageHealth.failures.map((stage) => `${stage.label} (${stage.status})`).join(", ");
      const incompleteError = new Error(`Website audit evidence contract incomplete: ${failedLabels || "council synthesis was incomplete"}`);
      const failed = failJob(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId, incompleteError, {
        auditType: WEBSITE_PIPELINE_AUDIT_TYPE,
        phase: "controlled-audit-failure",
        currentStage: null,
        finalising: false,
        finalReportKey: pdf.key,
        finalReportKeys,
        finalReportUrl: pdf.url,
        finalReportPdfUrl: pdf.url,
        finalReportHtmlUrl: htmlReport.url,
        finalReportJsonUrl: jsonReport.url,
        retainedArtefacts,
        retentionPolicy,
        temporaryCleanup: { ok: false, skipped: true, reason: "Source audit evidence is incomplete and must be retained for diagnosis." },
        cleanupRequired: false,
        evidenceRetentionRequired: true,
        ramsDispatch: { ok: false, skipped: true, reason: "RAMS dispatch is prohibited until all required source audit stages complete." },
        synthesisState: "Incomplete",
        targetAssessment: council.targetAssessment || null,
        issue170Coverage: issue170Summary,
        sourceStageHealth,
        finalisationAttempt,
        stageStatuses: {
          digitalGrowth: digitalGrowth.status,
          seoAeoGeo: seoAeoGeo.status,
          mobileUx: mobileUx.status,
        },
      });
      await flushJobStoreWrites({ throwOnError: false });
      logError("audit.website.pipeline.controlled_failure", {
        pipelineSessionId: parentSessionId,
        finalReportJsonUrl: jsonReport.url,
        retainedTemporaryEvidencePrefix: current.tempPrefix || websitePipelineTempPrefix(parentSessionId),
        failedStages: sourceStageHealth.failures.map((stage) => ({ key: stage.key, status: stage.status, reason: stage.reason, workflowRunUrl: stage.workflowRunUrl })),
      });
      return failed;
    }

    // RAMS must accept the complete machine-readable report before temporary
    // source evidence is removed. This preserves the forensic trail if the
    // handoff fails and makes a retry safe.
    ramsDispatch = await dispatchWebsiteAuditToRams({
      sessionId: parentSessionId,
      auditJsonKey: jsonReport.key,
    });
    if (ramsDispatch.status === "disabled") {
      const disabled = new Error("Website remediation is disabled; audit repair work cannot be certified complete");
      disabled.code = "REMEDIATION_DISABLED";
      throw disabled;
    }
    if (ramsDispatch.status !== "completed") {
      const pending = updateJob(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId, {
        status: "running", phase: "awaiting-remediation", finalising: false, currentStage: null,
        finalReportKeys, finalReportUrl: pdf.url, finalReportPdfUrl: pdf.url,
        finalReportHtmlUrl: htmlReport.url, finalReportJsonUrl: jsonReport.url, retainedArtefacts,
        sourceStageHealth, synthesisState: council.synthesisState, ramsDispatch,
        targetAssessment: council.targetAssessment || null,
        issue170Coverage: issue170Summary,
        evidenceRetentionRequired: true, cleanupRequired: true,
      });
      await flushJobStoreWrites({ throwOnError: false });
      return pending;
    }
    cleanupResult = await cleanupWebsiteSources(current);

    const completed = completeJob(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId, {
      auditType: WEBSITE_PIPELINE_AUDIT_TYPE,
      phase: "completed",
      currentStage: null,
      finalising: false,
      finalReportKey: pdf.key,
      finalReportKeys,
      finalReportUrl: pdf.url,
      finalReportPdfUrl: pdf.url,
      finalReportHtmlUrl: htmlReport.url,
      finalReportJsonUrl: jsonReport.url,
      retainedArtefacts,
      retentionPolicy,
      temporaryCleanup: { ok: true, deletedCount: cleanupResult.deleted.length, attempts: cleanupResult.attempts, remainingCount: cleanupResult.remaining?.length || 0 },
      cleanupRequired: false,
      evidenceRetentionRequired: Boolean(recovery),
      ramsDispatch,
      synthesisState: council.synthesisState,
      targetAssessment: council.targetAssessment || null,
      issue170Coverage: issue170Summary,
      sourceStageHealth,
      finalisationAttempt,
      stageStatuses: {
        digitalGrowth: digitalGrowth.status,
        seoAeoGeo: seoAeoGeo.status,
        mobileUx: mobileUx.status,
      },
    });
    await flushJobStoreWrites({ throwOnError: false });
    info("audit.website.pipeline.completed", {
      pipelineSessionId: parentSessionId,
      finalReportPdfUrl: pdf.url,
      finalReportHtmlUrl: htmlReport.url,
      finalReportJsonUrl: jsonReport.url,
      deletedTemporaryObjects: cleanupResult.deleted.length,
      ramsRunId: ramsDispatch.runId || null,
      synthesisState: council.synthesisState,
    });
    return completed;
  } catch (err) {
    // Remove only an incomplete final report set. Temporary child evidence is
    // never deleted on report, RAMS or cleanup failure.
    if (!publishedSet && !recovery) {
      try { await cleanupAuditPrefix({ reportPrefix: finalReportKeys.prefix }); } catch {}
    }
    const retainedArtefacts = publishedSet
      ? [publishedSet.pdf?.url, publishedSet.html?.url, publishedSet.json?.url].filter(Boolean)
      : [];
    const failed = failJob(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId, err, {
      auditType: WEBSITE_PIPELINE_AUDIT_TYPE,
      phase: err.code === "REMEDIATION_DISABLED" ? "remediation-disabled"
        : publishedSet ? (ramsDispatch?.ok ? "temporary-cleanup-failed" : "rams-dispatch-failed") : "final-report-set-failed",
      currentStage: null,
      finalising: false,
      finalReportKey: publishedSet?.pdf?.key || finalReportKeys.pdf,
      finalReportKeys,
      finalReportUrl: publishedSet?.pdf?.url || null,
      finalReportPdfUrl: publishedSet?.pdf?.url || null,
      finalReportHtmlUrl: publishedSet?.html?.url || null,
      finalReportJsonUrl: publishedSet?.json?.url || null,
      retainedArtefacts,
      cleanupRequired: ramsDispatch?.status === "completed" && !cleanupResult,
      evidenceRetentionRequired: true,
      sourceStageHealth,
      finalisationAttempt,
      finalisationLastError: err?.message || String(err),
      ramsDispatch: ramsDispatch || { ok: false, error: err?.message || String(err) },
      temporaryCleanup: cleanupResult
        ? { ok: true, deletedCount: cleanupResult.deleted.length, attempts: cleanupResult.attempts, remainingCount: cleanupResult.remaining?.length || 0 }
        : { ok: false, skipped: true, reason: "Temporary evidence retained after pipeline failure." },
    });
    await flushJobStoreWrites({ throwOnError: false });
    logError("audit.website.pipeline.failed", {
      pipelineSessionId: parentSessionId,
      retainedArtefacts,
      temporaryEvidenceRetained: true,
      message: err?.message || String(err),
    });
    return failed;
  }
}

export function finaliseWebsiteAuditPipeline(parentSessionId) {
  const key = String(parentSessionId || "").trim();
  const active = finalisationPromises.get(key);
  if (active) return active;

  const finalisation = (async () => {
    const parent = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, key);
    if (!parent?.linkedRecovery) return runWebsiteAuditFinalisation(key);
    const recovery = await websiteSeoRecoveryForSuccessor(key);
    const claim = await claimWebsiteSeoRecoveryPhase(recovery, "finalisation", recovery.source.reportDigest);
    if (!claim.changed) return parent;
    try {
      const result = await runWebsiteAuditFinalisation(key, { recovery: claim.state });
      await finishWebsiteSeoRecoveryPhase(claim.state, "finalisation", { result,
        ...(result?.status === "failed" ? { error: result.error?.message || "Linked Website finalisation did not complete" } : {}) });
      return result;
    } catch (error) {
      await finishWebsiteSeoRecoveryPhase(claim.state, "finalisation", { error }).catch(() => {});
      throw error;
    }
  })().finally(() => {
    if (finalisationPromises.get(key) === finalisation) finalisationPromises.delete(key);
  });
  finalisationPromises.set(key, finalisation);
  return finalisation;
}

export async function retryWebsiteAuditRamsDispatch(parentSessionId) {
  const parent = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId);
  if (!parent) throw new Error(`Website audit pipeline job not found: ${parentSessionId}`);
  const auditJsonKey = parent.finalReportKeys?.json || auditKeyFromPublicUrl(parent.finalReportJsonUrl);
  if (!auditJsonKey) throw new Error("Final website audit JSON is not available for RAMS dispatch");
  if (!parent.sourceStageHealth?.ok || String(parent.synthesisState || "").toLowerCase() !== "complete") {
    throw new Error("RAMS dispatch is prohibited because the website audit source evidence contract is incomplete");
  }
  if (parent.linkedRecovery) {
    const recovery = await websiteSeoRecoveryForSuccessor(parentSessionId);
    if (!recovery?.reportSet?.complete || recovery.reportSet.jsonKey !== auditJsonKey ||
        websiteRecoveryDigest(await readAuditJson({ key: auditJsonKey })) !== recovery.reportSet.digest) {
      throw new Error("Linked Website report is not the durably verified recovery report");
    }
  }

  // A previous dispatch may already have succeeded while temporary cleanup failed.
  // Reuse that accepted handoff rather than sending the same audit to RAMS again.
  const ramsDispatch = parent.ramsDispatch?.ok
    ? parent.ramsDispatch
    : await dispatchWebsiteAuditToRams({ sessionId: parentSessionId, auditJsonKey });
  if (ramsDispatch.status === "disabled") throw new Error("Website remediation dispatch is disabled");
  // Retrying the handoff must use the same verified completion gate as normal polling.
  updateJob(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId, {
    ramsDispatch, status: "running", phase: "awaiting-remediation", finalising: false, currentStage: null,
    error: undefined, finishedAt: undefined, evidenceRetentionRequired: true, cleanupRequired: false,
  });
  await flushJobStoreWrites({ throwOnError: false });
  return getWebsiteAuditPipelineJobFresh(parentSessionId);
}

function scheduleFinalisation(parentSessionId, { reason = "source-stages-finished" } = {}) {
  return persistParent(parentSessionId, {
    status: "running",
    phase: "council-queued",
    currentStage: "council-queued",
    finalising: true,
    finalisingAt: new Date().toISOString(),
    finalisationQueuedReason: reason,
  }).then((job) => {
    setImmediate(() => {
      finaliseWebsiteAuditPipeline(parentSessionId).catch((err) => {
        logError("audit.website.pipeline.finalise_unhandled", { pipelineSessionId: parentSessionId, message: err?.message || String(err) });
      });
    });
    return { ok: true, scheduled: true, job };
  });
}

export async function retryWebsiteAuditFinalisation(parentSessionId) {
  const parent = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId);
  if (!parent) throw new Error(`Website audit pipeline job not found: ${parentSessionId}`);
  if (parent.linkedRecovery) {
    const recovery = await websiteSeoRecoveryForSuccessor(parentSessionId);
    if (recovery.finalisation.status !== "pending") return { ok: true, scheduled: false, recoveryHeld: "original-finalisation-allowance-consumed", job: parent };
    if (recovery.source.status !== "completed") throw new Error("Linked SEO source has not completed through its genuine callback");
  }
  if (parent.ramsDispatch?.runId && parent.finalReportJsonUrl) {
    return { ok: true, scheduled: false, alreadyDispatched: true, job: await getWebsiteAuditPipelineJobFresh(parentSessionId) };
  }
  if (parent.status === "completed" && parent.finalReportJsonUrl && parent.ramsDispatch?.ok) {
    return { ok: true, scheduled: false, alreadyCompleted: true, job: parent };
  }
  if (!parent.tempPrefix && !parent.stages) {
    throw new Error("Website audit finalisation cannot be retried because source-stage metadata is unavailable");
  }
  return scheduleFinalisation(parentSessionId, { reason: "manual-finalisation-retry" });
}

export async function resumeWebsiteAuditPipelineFromChild({ auditType, result }) {
  const pipelineSessionId = result?.job?.pipelineSessionId;
  if (!pipelineSessionId) return null;
  const stage = stageDefinition(auditType);
  if (!stage) return null;
  const parent = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, pipelineSessionId);
  if (!parent) {
    logError("audit.website.pipeline.parent_missing", { pipelineSessionId, auditType, childSessionId: result?.sessionId });
    return null;
  }
  if (parent.status === "completed" || parent.ramsDispatch?.runId || parent.phase === "awaiting-remediation" ||
      parent.phase === "remediation-blocked" || parent.phase === "council-and-final-report" || parent.phase === "council-queued" || parent.finalising) {
    return { ok: true, ignored: true, reason: "pipeline already finalising or completed", job: parent };
  }

  const callbackStageIndex = stageIndex(auditType);
  const currentStageIndex = stageIndex(parent.currentStage);
  if (currentStageIndex >= 0 && callbackStageIndex !== currentStageIndex) {
    return {
      ok: true,
      ignored: true,
      reason: callbackStageIndex < currentStageIndex ? "stale child callback" : "out-of-order child callback",
      pipelineSessionId,
      expectedStage: parent.currentStage,
      receivedStage: auditType,
      job: parent,
    };
  }

  const expectedStage = parent.stages?.[stage.key] || parentStageMetadata(pipelineSessionId, stage, parent.websiteUrl || DEFAULT_WEBSITE_URL);
  const receivedSessionId = String(result?.sessionId || result?.job?.sessionId || "").trim();
  const receivedReportPrefix = normalisePrefix(result?.job?.reportPrefix || "");
  const expectedReportPrefix = normalisePrefix(expectedStage.reportPrefix);
  if (expectedStage.sessionId && receivedSessionId !== expectedStage.sessionId) {
    throw new Error(
      `Website audit child session mismatch for ${auditType}: expected ${expectedStage.sessionId}, received ${receivedSessionId || "<empty>"}`
    );
  }
  if (expectedReportPrefix && receivedReportPrefix && receivedReportPrefix !== expectedReportPrefix) {
    throw new Error(
      `Website audit child reportPrefix mismatch for ${auditType}: expected ${expectedReportPrefix}, received ${receivedReportPrefix}`
    );
  }
  if (result?.job?.pipelineSessionId && result.job.pipelineSessionId !== pipelineSessionId) {
    throw new Error(
      `Website audit child pipelineSessionId mismatch for ${auditType}: expected ${pipelineSessionId}, received ${result.job.pipelineSessionId}`
    );
  }

  const childStage = {
    ...expectedStage,
    sessionId: receivedSessionId || expectedStage.sessionId,
    auditType,
    status: result.status || result.job?.status || "unknown",
    auditCompletionState: result.job?.auditCompletionState || expectedStage.auditCompletionState || null,
    reportPrefix: receivedReportPrefix || expectedReportPrefix,
    reportUrl: result.job?.reportUrl || expectedStage.reportUrl || null,
    reportJsonUrl: result.job?.reportJsonUrl || expectedStage.reportJsonUrl || null,
    summaryUrl: result.job?.summaryUrl || expectedStage.summaryUrl || null,
    coverageUrl: result.job?.coverageUrl || expectedStage.coverageUrl || null,
    evidenceUrl: result.job?.evidenceUrl || expectedStage.evidenceUrl || null,
    executionUrl: result.job?.executionUrl || expectedStage.executionUrl || null,
    preflightUrl: result.job?.preflightUrl || expectedStage.preflightUrl || null,
    reconciliationUrl: result.job?.reconciliationUrl || expectedStage.reconciliationUrl || null,
    screenshotManifestUrl: result.job?.screenshotManifestUrl || expectedStage.screenshotManifestUrl || null,
    focusedPageAppendixUrl: result.job?.focusedPageAppendixUrl || expectedStage.focusedPageAppendixUrl || null,
    repositoryIssueAppendixUrl: result.job?.repositoryIssueAppendixUrl || expectedStage.repositoryIssueAppendixUrl || null,
    mandatoryMobileScorecardUrl: result.job?.mandatoryMobileScorecardUrl || expectedStage.mandatoryMobileScorecardUrl || null,
    responsiveFixAppendixUrl: result.job?.responsiveFixAppendixUrl || expectedStage.responsiveFixAppendixUrl || null,
    artefacts: result.job?.artefacts || expectedStage.artefacts || {},
    callbackDiagnostics: result.job?.callbackDiagnostics || expectedStage.callbackDiagnostics || null,
    publicJsonValidation: result.job?.publicJsonValidation || expectedStage.publicJsonValidation || null,
    finishedAt: result.job?.finishedAt || new Date().toISOString(),
    error: result.job?.error || result.error || null,
  };
  if (parent.linkedRecovery) {
    if (auditType !== "seo-aeo-geo") throw new Error("A linked SEO recovery cannot replace another source stage");
    const recovery = await websiteSeoRecoveryForSuccessor(pipelineSessionId);
    const runId = workflowRunIdFromUrl(result.job?.workflowRunUrl);
    const workflow = await getGithubWorkflowRun({ runId });
    const [report, summary, coverage] = result.status === "completed"
      ? await Promise.all(["report", "summary", "coverage"].map(name => readAuditJson({ key: `${recovery.seoPrefix}/${name}.json` }))) : [];
    const receipt = await acceptWebsiteSeoRecoverySource(recovery, { result, report, summary, coverage, workflow });
    await persistParent(pipelineSessionId, { stages: { ...parent.stages, seoAeoGeo: websiteSeoRecoveryStageProjection(receipt.state) } });
    if (result.status === "failed") {
      const failed = failJob(WEBSITE_PIPELINE_JOB_TYPE, pipelineSessionId, new Error("Linked SEO source failed; original failure and source evidence remain retained"),
        { phase: "linked-source-failed", currentStage: null, evidenceRetentionRequired: true });
      await flushJobStoreWrites({ throwOnError: true });
      return { ok: false, job: failed };
    }
    if (receipt.state.finalisation.status !== "pending") return { ok: true, ignored: true, reason: "original finalisation already claimed", job: parent };
    return scheduleFinalisation(pipelineSessionId, { reason: "genuine-linked-seo-source-completed" });
  }
  await persistParent(pipelineSessionId, { stages: { ...(parent.stages || {}), [stage.key]: childStage } });

  const childStatus = String(childStage.status || "").toLowerCase();
  if (!["completed", "failed"].includes(childStatus)) {
    return {
      ok: true,
      ignored: true,
      reason: "non-terminal child callback",
      pipelineSessionId,
      receivedStage: auditType,
      childStatus,
    };
  }

  const index = stageIndex(auditType);
  const next = WEBSITE_PIPELINE_STAGES[index + 1];
  if (next) {
    const freshParent = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, pipelineSessionId);
    const dispatched = await dispatchStage(pipelineSessionId, next, freshParent);
    if (!dispatched?.ok && dispatched?.status === "failed") {
      await continueAfterDispatchFailure(pipelineSessionId, next.auditType);
    }
    return { ok: true, pipelineSessionId, nextStage: next.auditType, dispatch: dispatched };
  }

  return scheduleFinalisation(pipelineSessionId);
}

export async function getWebsiteAuditPipelineJobFresh(sessionId) {
  const pending = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, sessionId);
  if (pending?.phase === "awaiting-remediation") {
    const completion = await readRamsRemediationCompletion({ pipeline: "website", runId: pending.ramsDispatch?.runId,
      config: getRamsWebsiteDispatchConfig() });
    if (completion.status === "completed") {
      const cleanup = await cleanupWebsiteSources(pending);
      const completed = completeJob(WEBSITE_PIPELINE_JOB_TYPE, sessionId, {
        phase: "completed", cleanupRequired: false, evidenceRetentionRequired: Boolean(pending.linkedRecovery),
        temporaryCleanup: { ok: true, deletedCount: cleanup.deleted.length, remainingCount: cleanup.remaining?.length || 0 },
        ramsDispatch: { ...pending.ramsDispatch, status: "completed", completion },
      });
      await flushJobStoreWrites({ throwOnError: false });
      return completed;
    }
    if (completion.status === "attention_required") {
      const failed = failJob(WEBSITE_PIPELINE_JOB_TYPE, sessionId,
        new Error("RAMS website remediation needs attention; work is not complete"),
        { phase: "remediation-blocked", ramsDispatch: { ...pending.ramsDispatch, completion } });
      await flushJobStoreWrites({ throwOnError: false });
      return failed;
    }
    return pending;
  }

  let job = await getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, sessionId);
  if (!job || job.status === "completed" || job.status === "failed") return job;

  if (job.linkedRecovery) {
    const recovery = await websiteSeoRecoveryForSuccessor(sessionId);
    const projection = websiteSeoRecoveryStatus(recovery);
    if (projection.expired && recovery.finalisation.status !== "completed") {
      return { ...job, status: "held", phase: projection.outcome, linkedRecovery: { ...job.linkedRecovery, ...projection } };
    }
    if (recovery.source.status === "pending") {
      const child = await getPublicJobFresh(makeAuditJobType("seo-aeo-geo"), recovery.seoSessionId);
      if (["completed", "failed"].includes(child?.status) && child.callbackDiagnostics?.receivedStatus === child.status) {
        await resumeWebsiteAuditPipelineFromChild({ auditType: "seo-aeo-geo", result: { sessionId: child.sessionId, status: child.status, job: child } });
      }
    } else if (recovery.source.status === "completed" && recovery.finalisation.status === "pending") {
      await persistParent(sessionId, { stages: { ...job.stages, seoAeoGeo: websiteSeoRecoveryStageProjection(recovery) } });
      await scheduleFinalisation(sessionId, { reason: "retained-genuine-linked-source-reconciliation" });
    }
    return getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, sessionId);
  }

  if (job.stageAdmissionError && !job.finalising && job.stages?.[stageDefinition(job.currentStage)?.key]?.status === "completed") {
    const next = WEBSITE_PIPELINE_STAGES[stageIndex(job.currentStage) + 1];
    if (next && !["completed", "failed"].includes(job.stages?.[next.key]?.status)) {
      const dispatched = await dispatchStage(sessionId, next, job);
      if (!dispatched?.ok && dispatched?.status === "failed") await continueAfterDispatchFailure(sessionId, next.auditType);
      return getPublicJobFresh(WEBSITE_PIPELINE_JOB_TYPE, sessionId);
    }
  }

  if (!job.finalising && stageDefinition(job.currentStage)) {
    job = await reconcileCurrentChildStage(job);
    if (!job || job.status === "completed" || job.status === "failed") return job;
  }

  const finalisingAt = Date.parse(job.finalisingAt || job.updatedAt || "");
  const stale = Boolean(job.finalising)
    && Number.isFinite(finalisingAt)
    && Date.now() - finalisingAt >= WEBSITE_AUDIT_FINALISATION_STALE_MS;
  const stageStatuses = WEBSITE_PIPELINE_STAGES.map((stage) => String(job.stages?.[stage.key]?.status || "").toLowerCase());
  const stagesTerminal = stageStatuses.every((status) => ["completed", "failed"].includes(status));

  if (stale && stagesTerminal && !job.auditMonth) {
    const recovered = await scheduleFinalisation(sessionId, { reason: "stale-finalisation-recovery" });
    return recovered.job;
  }
  return job;
}

export const __websiteAuditPipelineTestHooks = {
  safeSegment,
  advanceParentForStage,
  singleStageDispatch,
  stageDefinition,
  stageIndex,
  workflowRunIdFromUrl,
  parentStageMetadata,
  requiredArtefactReadiness,
  loadChildStageOnce,
  loadChildStage,
  strictTemporaryCleanup,
  cleanupWebsiteSources,
  evaluateWebsiteAuditStageHealth,
};

export default {
  startWebsiteAuditPipeline,
  resumeWebsiteAuditPipelineFromChild,
  finaliseWebsiteAuditPipeline,
  getWebsiteAuditPipelineJobFresh,
  websitePipelineTempPrefix,
  websitePipelineFinalKey,
  websitePipelineFinalKeys,
  websitePipelineChildSessionId,
  retryWebsiteAuditRamsDispatch,
  retryWebsiteAuditFinalisation,
};
