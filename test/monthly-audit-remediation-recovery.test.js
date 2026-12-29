import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.APP_STATE_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'audit-recovery-'));
const store=await import('../services/shared/utils/jobStore.js');
const content=await import('../audits/utils/asyncAuditRouteJobs.js');
const website=await import('../audits/utils/websiteAuditPipeline.js');
const dispatch=await import('../audits/utils/ramsContentDispatch.js');
const originalFetch=globalThis.fetch;
const originalEnv={...process.env};
test.afterEach(()=>{globalThis.fetch=originalFetch;
  for(const key of Object.keys(process.env))if(!(key in originalEnv))delete process.env[key];
  Object.assign(process.env,originalEnv);
});

test('a 202 payload cannot overwrite the locally controlled pending status',async()=>{
  Object.assign(process.env,{CONTENT_AUDIT_TRIGGER_RAMS:'true',RAMS_API_KEY:'test-key',RAMS_BASE_URL:'http://rams.static-helaina.internal:8000',RAMS_PRIVATE_MESH:'true'});
  globalThis.fetch=async()=>new Response(JSON.stringify({status:'accepted',ok:true,runId:'run-1'}),{status:202});
  const result=await dispatch.dispatchContentAuditToRams({sessionId:'source-1',auditJsonKey:'audits/content-master/2026-11/source-1/content-audit.json'});
  assert.equal(result.status,'awaiting-remediation');
  assert.equal(result.pipeline,'content');
  assert.equal(result.auditJsonKey,'audits/content-master/2026-11/source-1/content-audit.json');
});

test('unresolved audit parents survive TTL while ordinary completed jobs expire',(t)=>{
  const start=Date.now();
  store.beginJob('audit:website','retained-source',{phase:'awaiting-remediation',evidenceRetentionRequired:true});
  store.completeJob('ordinary','expired-source');
  t.mock.method(Date,'now',()=>start+3*86400000);
  assert.ok(store.getJob('audit:website','retained-source'));
  assert.equal(store.getJob('ordinary','expired-source'),null);
});

test('website retry retains evidence while remediation is pending and child callbacks cannot restart reports',async()=>{
  Object.assign(process.env,{RAMS_BASE_URL:'http://rams.static-helaina.internal:8000',RAMS_PRIVATE_MESH:'true'});
  const sessionId='website-pending-retry';
  store.beginJob(website.WEBSITE_PIPELINE_JOB_TYPE,sessionId,{
    phase:'awaiting-remediation',sourceStageHealth:{ok:true},synthesisState:'Complete',
    finalReportJsonUrl:'https://audits.test/website-audit.json',
    finalReportKeys:{json:'audits/website/2026-11/source-1/website-audit.json'},
    ramsDispatch:{ok:true,status:'awaiting-remediation',runId:'run-1'},evidenceRetentionRequired:true,
  });
  globalThis.fetch=async()=>new Response('{}',{status:202});
  const retry=await website.retryWebsiteAuditRamsDispatch(sessionId);
  assert.equal(retry.status,'running');
  assert.equal(retry.phase,'awaiting-remediation');
  assert.equal(retry.evidenceRetentionRequired,true);
  const resumed=await website.resumeWebsiteAuditPipelineFromChild({auditType:'mobile-ux',result:{job:{pipelineSessionId:sessionId}}});
  assert.equal(resumed.ignored,true);
  assert.equal(store.getJob(website.WEBSITE_PIPELINE_JOB_TYPE,sessionId).phase,'awaiting-remediation');
});

test('permanent completion probe errors fail content parent and cannot resurrect it',async()=>{
  Object.assign(process.env,{RAMS_API_KEY:'test-key',RAMS_BASE_URL:'http://rams.static-helaina.internal:8000',RAMS_PRIVATE_MESH:'true'});
  const type=content.asyncAuditJobType('content-master');
  store.beginJob(type,'content-probe-failure',{phase:'awaiting-remediation',
    result:{ok:true,remediationPending:true,ramsDispatch:{runId:'run-1'}}});
  globalThis.fetch=async()=>new Response('{}',{status:401});
  const failed=await content.getAsyncAuditRouteJobFresh('content-master','content-probe-failure');
  assert.equal(failed.status,'failed');
  assert.equal(failed.result.remediationPending,false);
  globalThis.fetch=async()=>{throw new Error('failed jobs must not poll again');};
  assert.equal((await content.getAsyncAuditRouteJobFresh('content-master','content-probe-failure')).status,'failed');
});

test('failed stage admission restores the previously committed stage before any child handoff',async()=>{
  const previous={status:'running',currentStage:'digital-growth',phase:'digital-growth',stages:{digitalGrowth:{status:'completed'}}};
  let restored;
  await assert.rejects(website.__websiteAuditPipelineTestHooks.advanceParentForStage('stage-admission-test',{
    currentStage:'seo-aeo-geo',stages:{seoAeoGeo:{status:'queued'}}
  },previous,{
    persist:async()=>{throw new Error('R2 interrupted');},
    restore:(_type,id,metadata)=>{assert.equal(id,'stage-admission-test');restored=metadata;},
    flush:async()=>{},
  }),/R2 interrupted/);
  assert.equal(restored.currentStage,'digital-growth');
  assert.equal(restored.stages.digitalGrowth.status,'completed');
  assert.equal(restored.stageAdmissionError,'R2 interrupted');
});


test('concurrent recovery polls share one stage-dispatch handoff',async()=>{
  const run=website.__websiteAuditPipelineTestHooks.singleStageDispatch;
  let calls=0,release;
  const wait=new Promise(resolve=>{release=resolve;});
  const first=run('recovery-single-writer',async()=>{calls++;await wait;return 'accepted';});
  const second=run('recovery-single-writer',()=>{throw new Error('duplicate dispatch');});
  release();
  assert.deepEqual(await Promise.all([first,second]),['accepted','accepted']);
  assert.equal(calls,1);
});

test('scheduled Content Master retries return the same pollable running or failed job without rerunning work', async () => {
  const sessionId = 'content-master-mast-2026-12-11';
  const type = content.asyncAuditJobType('content-master');
  let runs = 0, release, enter;
  const finished = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { enter = resolve; });
  const request = {
    auditType: 'content-master', payload: { sessionId }, reuseExistingSession: true,
    runner: async () => { runs++; enter(); await finished; return { ok: false, error: 'synthetic source failure' }; },
  };
  const first = await content.startAsyncAuditRouteJob(request);
  assert.equal(first.started, true);
  await entered;
  const duplicate = await content.startAsyncAuditRouteJob(request);
  assert.equal(duplicate.duplicateJob, true);
  assert.equal(duplicate.sessionId, sessionId);
  assert.equal(duplicate.statusUrl, '/audits/content-master/jobs/' + sessionId);
  assert.equal(duplicate.status, 'running');
  release();
  for (let i = 0; i < 10 && store.getPublicJob(type, sessionId)?.status !== 'failed'; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const failed = await content.startAsyncAuditRouteJob(request);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.sessionId, sessionId);
  assert.equal(failed.started, false);
  assert.equal(runs, 1);
});

test('retained monthly recovery requires exact complete evidence and nonempty PDF, HTML and JSON', async () => {
  const { readCompleteMonthlyReport } = await import('../audits/utils/monthlyAuditRecoveryAdapters.js');
  for (const [kind, family, name] of [['website','website','website-audit'],['aims','content-master','content-audit']]) {
    const session = 'audit-exact-session';
    const prefix = `audits/${family}/2026-12/${session}/${name}`;
    const exact = {
      sessionId: session, websiteUrl: 'https://jonathan-harris.online', schemaVersion: `${name}-report/v2`, reportStatus: 'complete',
      reportSet: Object.fromEntries(['pdf','html','json'].map(ext => [ext,{key:`${prefix}.${ext}`}])),
      council: { synthesisState: 'Complete', synthesisMode: 'ai-council' },
      sourceStageHealth: { ok: true }, sourceRefresh: { freshnessLocked: true }, operational: { ramsDispatchPermitted: true },
    };
    const found = await readCompleteMonthlyReport(kind,session,'2026-12',{
      read: async ({key}) => { assert.equal(key,`${prefix}.json`); return exact; },
      head: async key => ({url:`r2://audit-tests/${key}`, bytes: 42}),
    });
    assert.deepEqual(found.keys,Object.fromEntries(['pdf','html','json'].map(ext => [ext,`${prefix}.${ext}`])));
    assert.equal(await readCompleteMonthlyReport(kind,session,'2026-12',{
      read: async () => ({...exact,council:{synthesisState:'Incomplete'}}),
      head: async () => { throw new Error('Fallback reports must not reach handoff'); },
    }), null);
    await assert.rejects(readCompleteMonthlyReport(kind,session,'2026-12',{
      read: async () => ({...exact,sessionId:'other-session'}),
    }), /identity mismatch/);
    await assert.rejects(readCompleteMonthlyReport(kind,session,'2026-12',{
      read: async () => exact,head: async () => ({bytes:0,url:'r2://audit-tests/empty'}),
    }), /report set is empty/);
  }
});

test("monthly recovery observes a stale Website Council job without status-triggered synthesis", async t => {
  const { makeMonthlyAuditAdapters } = await import('../audits/utils/monthlyAuditRecoveryAdapters.js');
  const sessionId = 'AUD-WEBSITE-stale-managed';
  const now = Date.now();
  t.mock.method(Date, 'now', () => now - 31 * 60 * 1000);
  store.beginJob(website.WEBSITE_PIPELINE_JOB_TYPE,sessionId,{
    auditMonth:'2026-12',phase:'council-and-final-report',finalising:true,finalisationAttempt:1,
    finalisingAt:new Date(now - 31 * 60 * 1000).toISOString(),
    stages:{digitalGrowth:{status:'completed'},seoAeoGeo:{status:'completed'},mobileUx:{status:'completed'}},
  });
  t.mock.restoreAll();
  const job = await makeMonthlyAuditAdapters('website',null).getJob(sessionId,{recovery:true});
  assert.equal(job.phase,'council-and-final-report');
  assert.equal(job.finalisationAttempt,1);
  const polled = await website.getWebsiteAuditPipelineJobFresh(sessionId);
  assert.equal(polled.phase,'council-and-final-report','normal poll must not bypass the month recovery ledger either');
});
