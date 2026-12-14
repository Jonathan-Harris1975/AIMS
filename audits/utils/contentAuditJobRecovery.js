import { getAuditBucketName, readAuditJson } from './publishAuditArtifacts.js';

// Repair bookkeeping from saved evidence without rerunning sources or models.
export async function recoverContentAuditJob(sessionId, read = readAuditJson) {
  const month = /^content-master-monthly-(\d{4}-(?:0[1-9]|1[0-2]))-[12]$/.exec(sessionId)?.[1];
  let latest;
  try { latest = await read({key:'audits/content-master/latest.json'}); }
  catch(error) {
    if(error?.$metadata?.httpStatusCode===404 || ['NoSuchKey','NotFound'].includes(error?.name || error?.code)) latest = {};
    else throw error;
  }
  if(latest.sessionId!==sessionId) { if (!month) return null; latest = {}; }
  const prefix=`audits/content-master/`;
  const reportPrefix=month ? `${prefix}${month}/${sessionId}` : String(latest.reportPrefix||'');
  if(!reportPrefix.startsWith(prefix) || !/^audits\/content-master\/\d{4}-\d{2}\/[A-Za-z0-9._-]+$/.test(reportPrefix) ||
      reportPrefix.split('/').at(-1)!==sessionId) throw new Error('Saved content audit report identity is invalid');
  const key=`${reportPrefix}/content-audit.json`;
  let report;
  try { report=await read({key}); }
  catch (error) { if(error?.$metadata?.httpStatusCode===404 || ['NoSuchKey','NotFound'].includes(error?.name || error?.code)) return null; throw error; }
  if(report.schemaVersion!=='content-audit-report/v2' || report.sessionId!==sessionId) throw new Error('Saved content audit report identity mismatch');
  const complete=report.council?.synthesisState==='Complete' && report.sourceRefresh?.freshnessLocked===true;
  let dispatch=latest.ramsDispatch;
  if (report.sourceCheckpoint) {
    if (report.sourceCheckpoint.key !== `${reportPrefix}/source-snapshot.json`) throw new Error('Saved Content checkpoint key mismatch');
    const state = await read({key:`${reportPrefix}/finalisation-state.json`});
    if (state.sessionId !== sessionId || state.snapshotDigest !== report.sourceCheckpoint.digest) throw new Error('Saved Content checkpoint identity mismatch');
    dispatch = state.handoff || dispatch;
  }
  const dispatched=complete && dispatch?.ok===true && dispatch.pipeline==='content' && dispatch.auditJsonKey===key &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(dispatch.runId||'');
  return {status:dispatched?'running':'failed',phase:dispatched?'awaiting-remediation':'remediation-blocked',evidenceRetentionRequired:true,
    error:dispatched?undefined:{message:'Saved content audit lacks complete synthesis or an exact durable RAMS handoff'},
    result:{ok:dispatched,remediationPending:dispatched,synthesisState:report.council?.synthesisState,sourceRefresh:report.sourceRefresh,
      reportJsonUrl:latest.reportJsonUrl || (getAuditBucketName() ? `r2://${getAuditBucketName()}/${key}` : undefined),
      reportUrl:report.reportSet?.pdf?.url || latest.reportUrl,reportHtmlUrl:report.reportSet?.html?.url || latest.reportHtmlUrl,reportPrefix,
      ramsDispatch:dispatch,recoveredFromReport:true},
  };
}
