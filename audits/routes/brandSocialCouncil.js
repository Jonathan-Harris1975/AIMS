import express from "express";
import { requestDedupe } from "../../services/shared/utils/requestDedupe.js";
import {
  getBrandSocialCouncilStatus,
  runBrandSocialCouncilReport,
} from "../utils/brandSocialCouncil.js";
import { getAsyncAuditRouteJobFresh, startAsyncAuditRouteJob } from "../utils/asyncAuditRouteJobs.js";
import { readBoundedAuditJson } from "../utils/publishAuditArtifacts.js";
import { brandMonthBounds, lastClosedBrandMonth, readBrandIntelligence } from "../../services/brand-intelligence/monthlyEvidence.js";

const router = express.Router();
const AUDIT_TYPE = "brand-social-council";
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get("/health", (_req, res) => {
  res.json({
    ...getBrandSocialCouncilStatus(),
    routes: ["GET /audits/brand-social-council/health", "POST /audits/brand-social-council/run"],
    time: new Date().toISOString(),
  });
});

export function createBrandIntelligenceHandler({ read = readBoundedAuditJson, clock = Date.now } = {}) {
  return asyncRoute(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const now = clock();
    const month = req.query.month === undefined ? lastClosedBrandMonth(now) : req.query.month;
    const bounds = brandMonthBounds(month);
    if (!bounds || bounds.end > now) return res.status(400).json({ ok: false, error: "Use a completed UTC month (YYYY-MM)." });
    return res.json(await readBrandIntelligence({ month, now, read }));
  });
}

router.get("/intelligence", createBrandIntelligenceHandler());

router.post("/run", requestDedupe("audits:brand-social-council:run"), asyncRoute(async (req, res) => {
  const job = await startAsyncAuditRouteJob({
    auditType: AUDIT_TYPE,
    payload: req.body || {},
    req,
    runner: runBrandSocialCouncilReport,
    metadata: { route: "audits.brand-social-council.run" },
  });
  return res.status(202).json(job);
}));

router.get("/jobs/:sessionId", asyncRoute(async (req, res) => {
  const job = await getAsyncAuditRouteJobFresh(AUDIT_TYPE, req.params.sessionId, req);
  if (!job) return res.status(404).json({ ok: false, auditType: AUDIT_TYPE, error: "Audit job not found" });
  return res.json(job);
}));

export default router;
