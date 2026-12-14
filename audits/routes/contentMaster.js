import express from "express";
import { requestDedupe } from "../../services/shared/utils/requestDedupe.js";
import { getAsyncAuditRouteJobFresh, startAsyncAuditRouteJob } from "../utils/asyncAuditRouteJobs.js";
import { getContentMasterAuditStatus, runContentMasterAudit, retryContentAuditFinalisation } from "../utils/contentMasterPipeline.js";
const router=express.Router(); const AUDIT_TYPE="content-master"; const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
router.get("/health",(_req,res)=>res.json({...getContentMasterAuditStatus(),routes:["GET /audits/content-master/health","POST /audits/content-master/run",
  "GET /audits/content-master/jobs/:sessionId", "POST /audits/content-master/jobs/:sessionId/finalise"],time:new Date().toISOString()}));
router.post("/run",requestDedupe("audits:content-master:run"),asyncRoute(async(req,res)=>{
  const job=await startAsyncAuditRouteJob({auditType:AUDIT_TYPE,payload:{...(req.body||{}),auditMonth:undefined},
  req,runner:runContentMasterAudit,metadata:{route:"audits.content-master.run"}});return res.status(202).json(job);}));
router.get("/jobs/:sessionId",asyncRoute(async(req,res)=>{const job=await getAsyncAuditRouteJobFresh(AUDIT_TYPE,req.params.sessionId,req);if(!job)return res.status(404).json({
  ok:false,auditType:AUDIT_TYPE,error:"Audit job not found"});return res.json(job);}));
router.post("/jobs/:sessionId/finalise", requestDedupe("audits:content-master:finalise"), asyncRoute(async(req,res)=>{
  const result = await retryContentAuditFinalisation(req.params.sessionId, req.body?.auditMonth);
  return res.status(result.started ? 202 : 200).json(result);
}));
export default router;
