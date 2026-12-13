import express from "express";
import { requestDedupe } from "../../services/shared/utils/requestDedupe.js";
import { validateBody, auditRunBodySchema } from "../../services/shared/utils/requestSchemas.js";
import { getWebsiteAuditReadiness } from "../utils/websiteAuditReadiness.js";
import {
  getWebsiteAuditPipelineJobFresh,
  retryWebsiteAuditFinalisation,
  retryWebsiteAuditRamsDispatch,
  startWebsiteAuditPipeline,
  startWebsiteSeoRecovery,
} from "../utils/websiteAuditPipeline.js";
import { readWebsiteSeoRecovery, websiteSeoRecoveryStatus } from "../utils/websiteSeoRecovery.js";

const router = express.Router();
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get("/health", (_req, res) => {
  const readiness = getWebsiteAuditReadiness();
  res.status(readiness.ready ? 200 : 503).json({
    ok: readiness.ready,
    auditType: "website",
    orchestration: "AIMS",
    stages: ["digital-growth", "seo-aeo-geo", "mobile-ux", "expert-council", "final-report-set", "rams-website", "temporary-cleanup"],
    retentionPolicy: "final-pdf-html-json-only-after-rams-acceptance; retain-source-evidence-on-failure",
    readiness,
    time: new Date().toISOString(),
  });
});

router.post("/run", requestDedupe("audits:website:run"), asyncRoute(async (req, res) => {
  const readiness = getWebsiteAuditReadiness();
  if (!readiness.ready) {
    return res.status(503).json({ ok: false, error: "website-audit-not-ready", readiness });
  }
  const parsed = validateBody(auditRunBodySchema, req.body);
  if (!parsed.ok) return res.status(400).json({ ok: false, error: parsed.error });
  const result = await startWebsiteAuditPipeline(parsed.data);
  return res.status(202).json(result);
}));


router.post("/jobs/:sessionId/rams/retry", requestDedupe("audits:website:rams:retry"), asyncRoute(async (req, res) => {
  const job = await retryWebsiteAuditRamsDispatch(req.params.sessionId);
  return res.status(202).json({ ok: true, auditType: "website", job });
}));

router.post("/jobs/:sessionId/finalise/retry", requestDedupe("audits:website:finalise:retry"), asyncRoute(async (req, res) => {
  const result = await retryWebsiteAuditFinalisation(req.params.sessionId);
  return res.status(202).json({ ok: true, auditType: "website", ...result });
}));

function requireSourceRecoveryOwner(req, res, next) {
  if (req.aimsAuth?.strategy !== "suite-bearer") return res.status(403).json({ ok: false, error: "seo-source-recovery-requires-suite-bearer" });
  next();
}

router.post("/jobs/:sessionId/seo-recovery", requireSourceRecoveryOwner, asyncRoute(async (req, res) => {
  const readiness = getWebsiteAuditReadiness();
  if (!readiness.ready) return res.status(503).json({ ok: false, error: "website-audit-not-ready", readiness });
  if (Object.keys(req.body || {}).some(key => !["reason", "originalReportDigest"].includes(key))) {
    return res.status(400).json({ ok: false, error: "unsupported-seo-recovery-parameter" });
  }
  return res.status(202).json(await startWebsiteSeoRecovery(req.params.sessionId, req.body));
}));

router.get("/jobs/:sessionId/seo-recovery", requireSourceRecoveryOwner, asyncRoute(async (req, res) => {
  const state = await readWebsiteSeoRecovery(req.params.sessionId);
  if (!state) return res.status(404).json({ ok: false, error: "seo-recovery-not-admitted" });
  return res.json({ ok: true, originalSessionId: state.rootSessionId, sessionId: state.sessionId, createdAt: state.createdAt,
    ...websiteSeoRecoveryStatus(state),
    deadline: state.deadline, dispatch: state.dispatch, source: state.source,
    analysis: { status: state.analysis.status, digest: state.analysis.digest, error: state.analysis.error },
    finalisation: { status: state.finalisation.status, error: state.finalisation.error }, budget: state.budget });
}));

router.get("/jobs/:sessionId", asyncRoute(async (req, res) => {
  const job = await getWebsiteAuditPipelineJobFresh(req.params.sessionId);
  if (!job) return res.status(404).json({ ok: false, error: "Website audit pipeline job not found" });
  return res.json({ ok: job.status !== "failed", auditType: "website", job });
}));

export default router;
