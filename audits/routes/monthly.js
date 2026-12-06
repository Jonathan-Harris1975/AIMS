import express from "express";
import { getRequestIdempotencyKey, requestDedupe } from "../../services/shared/utils/requestDedupe.js";
import { startWebsiteAuditPipeline } from "../utils/websiteAuditPipeline.js";
import { startAsyncAuditRouteJob } from "../utils/asyncAuditRouteJobs.js";
import { runContentMasterAudit } from "../utils/contentMasterPipeline.js";

import { nthWeekdayGuard } from "../utils/monthlyAuditWindow.js";
import { coordinateMonthlyAudit, monthlyAuditTrigger } from "../utils/monthlyAuditRecovery.js";
import { makeMonthlyAuditAdapters } from "../utils/monthlyAuditRecoveryAdapters.js";

const router = express.Router();
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const dedupeManualAims = requestDedupe("audits:monthly:aims");
const dedupeManualWebsite = requestDedupe("audits:monthly:website");

function bypassScheduledDedupe(kind, manual) {
  return (req, res, next) => {
    const key = getRequestIdempotencyKey(req);
    return key?.startsWith(`${kind}-audit-pipeline:Europe/London:`) ? next() : manual(req, res, next);
  };
}

async function respondToScheduled(kind, req, res, recovery = false) {
  const key = getRequestIdempotencyKey(req);
  if (!recovery && !key?.startsWith(`${kind}-audit-pipeline:Europe/London:`)) return false;
  const trigger = monthlyAuditTrigger(kind, { key, auditMonth: req.body?.auditMonth, recovery });
  if (!trigger) {
    res.status(409).json({ ok: false, error: "monthly-audit-window-or-slot-mismatch" });
    return true;
  }
  try {
    const result = await coordinateMonthlyAudit(trigger, makeMonthlyAuditAdapters(kind, req));
    res.status(202).json(result);
  } catch (error) {
    if (error?.code === "MONTHLY_AUDIT_LEDGER_CONTENTION") {
      res.status(409).json({ ok: false, error: "monthly-audit-admission-contention" });
    } else if (error?.code === "INVALID_MONTHLY_AUDIT_LEDGER") {
      res.status(503).json({ ok: false, error: "monthly-audit-ledger-unavailable" });
    } else {
      throw error;
    }
  }
  return true;
}

router.get("/health", (_req,res) => res.json({
  ok: true,
  auditType: "monthly",
  orchestrator: "AIMS",
  endpoints: ["POST /audits/monthly/website", "POST /audits/monthly/aims",
    "POST /audits/monthly/website/recover", "POST /audits/monthly/aims/recover"],
  policy: "Website audit: first Friday. AIMS master content audit: second Friday. RAMS dispatch occurs only after each final audit report is complete.",
}));

router.post("/website", bypassScheduledDedupe("website", dedupeManualWebsite), asyncRoute(async (req,res) => {
  if (await respondToScheduled("website", req, res)) return;
  if (!nthWeekdayGuard(req, res, {
    weekday: "Fri",
    occurrence: 1,
    error: "website-monthly-audit-is-first-friday-only",
    hint: "MAST should call this endpoint on the first Friday of the month.",
  })) return;
  const result = await startWebsiteAuditPipeline({ ...(req.body || {}), auditMonth: undefined, requestedBy: "MAST monthly first-Friday audit" });
  res.status(202).json(result);
}));

router.post("/aims", bypassScheduledDedupe("aims", dedupeManualAims), asyncRoute(async (req,res) => {
  if (await respondToScheduled("aims", req, res)) return;
  if (!nthWeekdayGuard(req, res, {
    weekday: "Fri",
    occurrence: 2,
    error: "aims-monthly-audit-is-second-friday-only",
    hint: "MAST should call this endpoint on the second Friday of the month.",
  })) return;
  const job = await startAsyncAuditRouteJob({
    auditType: "content-master",
    payload: { ...(req.body || {}), auditMonth: undefined },
    req,
    runner: runContentMasterAudit,
    metadata: { route: "audits.monthly.aims", requestedBy: "MAST monthly second-Friday AIMS audit" },
  });
  res.status(202).json(job);
}));

router.post("/website/recover", asyncRoute((req, res) => respondToScheduled("website", req, res, true)));
router.post("/aims/recover", asyncRoute((req, res) => respondToScheduled("aims", req, res, true)));

export default router;
