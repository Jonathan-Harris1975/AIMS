import test from 'node:test';
import assert from 'node:assert/strict';
import { readRamsRemediationCompletion } from '../audits/utils/ramsRemediationCompletion.js';
import { isVerifiedMonthlyCompletion } from '../audits/utils/monthlyAuditRecovery.js';
const config = { baseUrl: 'https://rams.test', apiKey: 'key', timeoutMs: 100 };
const read = body => readRamsRemediationCompletion({pipeline:'content',runId:'run-1',config,
  fetchImpl:async()=>new Response(JSON.stringify(body),{status:200})});
const state = {pipeline:'content',runId:'run-1',status:'completed',manualReview:[],batches:[]};
test('only verified repairs can close an actionable audit',async()=>{
  assert.equal((await read(state)).status,'completed');
  assert.match((await read({...state,batches:[{status:'verified',mergeSha:'a'.repeat(40)}]})).error,/lacks verified/);
  assert.match((await read({...state,manualReview:[{id:'unresolved'}]})).error,/lacks verified/);
  assert.equal((await read({...state,batches:[{status:'verified',mergeSha:'a'.repeat(40),
    verification:{regressionTestPath:'test/repair.test.js',productionCheck:'Deployment'}}]})).status,'completed');
});
test('source identity and status must match the exact run',async()=>{
  assert.match((await read({...state,runId:'other'})).error,/identity mismatch/);
  assert.match((await read({...state,status:'accepted'})).error,/status is invalid/);
});
test('temporary status failures leave the durable job pending',async()=>{
  for (const fetchImpl of [async()=>{throw new TypeError('network');},async()=>new Response('',{status:503})]) {
    const result=await readRamsRemediationCompletion({pipeline:'content',runId:'run-1',config,fetchImpl});
    assert.equal(result.status,'pending');
    assert.ok(result.probeError);
  }
});

test('malformed ledgers produce attention instead of pretending to be network failures',async()=>{
  for (const value of [null,{...state,batches:[null]}]) {
    const result=await read(value);
    assert.equal(result.status,'attention_required');
    assert.ok(result.error);
    assert.equal(result.probeError,undefined);
  }
});

test('verified replacement resolves only its mapped batch while preserving the unmerged original PR and mandatory holds', async () => {
  const original = { number: 11, headSha: 'a'.repeat(40) };
  const verification = { regressionTestPath: 'tests/test_original_finding.py', productionCheck: 'Deployment', deployedSha: 'd'.repeat(40) };
  const receipt = { schemaVersion: 'audit-remediation-replacement/v1', repository: 'owner/repository', pipeline: 'content', runId: 'run-1',
    batchId: 'batch-1', planKey: 'original-plan', planDigest: '1'.repeat(64), providerReservationDigest: '2'.repeat(64),
    originalPullRequest: { ...original, state: 'closed', merged: false },
    replacementPullRequest: { number: 12, headSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40) },
    sourceFindingIds: ['original-finding'], scopeBasis: 'original_plan', deployedSha: 'd'.repeat(40), verification };
  const batch = { id: 'batch-1', planKey: 'original-plan', status: 'verified', pullRequest: original, sourceSha: original.headSha,
    mergeSha: 'c'.repeat(40), resolutionBasis: 'verified_replacement', replacementReceipt: receipt, verification };
  const body = { ...state, repository: 'owner/repository', batches: [batch] };
  const accepted = await read(body);
  assert.equal(accepted.status, 'completed');
  assert.deepEqual(accepted.batches[0].pullRequest, original);
  assert.equal(accepted.batches[0].replacementReceipt.originalPullRequest.merged, false);
  const auditJsonKey = 'audits/content-master/2026-12/original/content-audit.json';
  const job = { status: 'completed', result: { synthesisState: 'Complete', sourceRefresh: { freshnessLocked: true },
    reportUrl: 'r2://audits/original.pdf', reportHtmlUrl: 'r2://audits/original.html', reportJsonUrl: `r2://audits/${auditJsonKey}`,
    ramsDispatch: { status: 'completed', runId: 'run-1', auditJsonKey, completion: { ...body, auditJsonKey } } } };
  assert.equal(isVerifiedMonthlyCompletion('aims', job), true);
  for (const changed of [ { ...receipt, runId: 'other' }, { ...receipt, repository: 'other/repository' },
    { ...receipt, originalPullRequest: { ...original, state: 'closed', merged: true } },
    { ...receipt, replacementPullRequest: { ...receipt.replacementPullRequest, mergeSha: 'e'.repeat(40) } },
    { ...receipt, deployedSha: null }, { ...receipt, providerReservationDigest: '' } ]) {
    assert.equal((await read({ ...body, batches: [{ ...batch, replacementReceipt: changed }] })).status, 'attention_required');
    const invalid = structuredClone(job);
    invalid.result.ramsDispatch.completion.batches[0].replacementReceipt = changed;
    assert.equal(isVerifiedMonthlyCompletion('aims', invalid), false);
  }
  assert.equal((await read({ ...body, manualReview: [{ id: 'still-required' }] })).status, 'attention_required');
});
