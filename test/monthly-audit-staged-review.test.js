import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceChunks, reviewAuditEvidence, synthesiseAuditSections, retainAuditSourceFindings } from '../audits/utils/stagedAuditReview.js';
import { collectMonthlyPublishedContent } from '../audits/utils/monthlyPublishedContent.js';
import { runContentMasterCouncil, CONTENT_MASTER_COUNCIL_MEMBERS, __contentMasterCouncilTestHooks } from '../audits/utils/contentMasterCouncil.js';
import { __ramsContentDispatchTestHooks } from '../audits/utils/ramsContentDispatch.js';
import { startAsyncAuditRouteJob, getAsyncAuditRouteJobFresh } from '../audits/utils/asyncAuditRouteJobs.js';
import aiConfig from '../ai-config.js';

test('bounded chunks preserve every evidence character and run sequentially', async () => {
  const sources = { social: { text: 'a'.repeat(50000), findingId: 'SOC-1' } };
  const chunks = evidenceChunks(sources);
  assert.equal(chunks.map(c => c.evidence).join(''), JSON.stringify(sources.social));
  assert.ok(chunks.every(c => c.evidence.length <= 24000));
  let active = 0;
  const reviews = await reviewAuditEvidence(sources, async (route, options) => {
    assert.equal(++active, 1);
    assert.equal(route, 'auditEvidenceReview');
    assert.equal(options.maxRetries, 0);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { content: JSON.stringify({ summary: 'Observed SOC-1', findings: [], limitations: [] }), model: 'test:free' };
  });
  assert.equal(reviews.length, chunks.length);
});

test('later evidence fragments retain authoritative source availability and sampling limits', async () => {
  const source={sourceType:'podcast_transcript',status:'complete',items:[{text:'x'.repeat(50000)}],limitations:['Excerpt only']};
  const chunks=evidenceChunks({podcast:source});
  assert.ok(chunks.length>1);
  for (const chunk of chunks) assert.deepEqual(chunk.context,{sourceType:'podcast_transcript',status:'complete',itemCount:1,limitations:['Excerpt only']});
  const reviews=await reviewAuditEvidence({podcast:source},async()=>{throw new Error('free provider unavailable');});
  assert.deepEqual(reviews.at(-1).context,chunks.at(-1).context);
  assert.equal(reviews.map(row=>row.evidence).join(''),JSON.stringify(source));
});

test('free capacity failure retains exact original evidence for the paid final pass', async () => {
  const source = { findingId: 'P-1', affectedPaths: ['services/podcast/index.js'] };
  const reviews = await reviewAuditEvidence({ podcast: source }, async () => { throw new Error('429'); });
  assert.equal(reviews[0].status, 'free_review_unavailable');
  assert.deepEqual(JSON.parse(reviews[0].evidence), source);
  assert.equal(aiConfig.routeModels.auditFinalReport.join(','), 'auditEconomy');
  assert.deepEqual(aiConfig.routeModels.auditEvidenceReview, ['auditFreePrimary', 'auditFreeBackup']);
});

function validReport() {
  return { synthesisState: 'Complete', executiveSummary: 'Evidence reviewed', councilVerdict: { overallDiagnosis: 'Monthly review' },
    scorecard: Object.fromEntries(['overallContentQuality','zernioSocial','blotatoShorts','ebookConversion','hashtagStrategy','weeklyBlog',
      'blogSocial','podcastTranscript','podcastKeywords','newsletter','newsletterImageBrandFit','crossChannelCoherence','councilConfidence'].map(k => [k, {score:null,basis:'Evidence not supplied'}])),
    laneFindings: Object.fromEntries(['zernioSocial','blotatoShorts','ebookPosts','hashtagStrategy','weeklyBlog','blogSocial','podcastTranscript','podcastKeywords','newsletter'].map(k => [k, []])),
    crossChannelFindings:[],retryAndQuarantinePolicy:{maxTotalAttempts:5,rules:[]},modelRoutingRecommendations:[],ramsUpdateContract:{},
    masterIssueLedger: [], topActions: [], definitionOfDone: ['Verify the next published output'],
    councilRecord: { seats: CONTENT_MASTER_COUNCIL_MEMBERS.map(({seat,role}) =>
      ({seat,role,evidenceStatus:'unverified',evidenceRefs:[],reviewNote:`Reference ${seat} lacks the specialist observations needed to score.`})) } };
}

test('empty JSON is incomplete and missing scores remain null', async () => {
  const council = await runContentMasterCouncil({}, async route => route === 'auditEvidenceReview' ? {content:'{}'} : '{}');
  assert.equal(council.synthesisState, 'Incomplete');
  assert.equal(council.scorecard.newsletter.score, null);
  assert.equal(__contentMasterCouncilTestHooks.normalise({}, {}).synthesisState, 'Incomplete');
});

test('invented file paths cannot become executable code fixes', async () => {
  const report = validReport();
  report.masterIssueLedger.push({ findingId:'C-1', title:'Fix', owner:'RAMS', confidence:'Confirmed', classification:'code_fix', fixClass:'validator_fix', evidence:['Original source observation'],
    affectedPaths:['invented.js'], sourceFindingIds:['S-1'], exactRemediation:'Edit', acceptanceCriterion:'Pass', verificationMethod:'node --test' });
  const council = await runContentMasterCouncil({onBrand:{status:'complete',report:{findingId:'S-1',affectedPaths:['real.js']}}}, async (route, options) =>
    options.section === 'audit-council-red-team-content'
      ? {content:JSON.stringify({verdict:'pass',reason:'The documented limitations accurately cover the source evidence.',approvedFindingIds:[]})}
      : route === 'auditEvidenceReview'  ? {content:JSON.stringify({summary:'Evidence',findings:[],limitations:[]})} : JSON.stringify(report));
  assert.equal(council.synthesisState, 'Complete');
  assert.equal(council.masterIssueLedger[0].classification, 'manual_review');
  assert.deepEqual(council.masterIssueLedger[0].affectedPaths, []);
  assert.equal(__ramsContentDispatchTestHooks.validateKey('audits/content-master/2026-11/session-1/content-audit.json'), 'audits/content-master/2026-11/session-1/content-audit.json');
});

test('published blog audit reads actual monthly HTML and exposes failures', async () => {
  const evidence = await collectMonthlyPublishedContent({ now:new Date('2026-11-14T12:00:00Z'), storage: {
    listObjects:async () => [{key:'blog/posts/current/index.html',lastModified:'2026-11-10'}, {key:'blog/posts/old/index.html',lastModified:'2025-01-01'}],
    getObjectAsText:async () => '<h1>Actual article</h1><p>Evidence.</p><a href="/ebooks">Book</a><script>ignored</script\t\n bar>'
  }});
  assert.equal(evidence.itemsInspected, 1);
  assert.match(evidence.items[0].content, /Actual article/);
  assert.doesNotMatch(evidence.items[0].content, /ignored/);
  assert.deepEqual(evidence.items[0].links, ['/ebooks']);
  const failed = await collectMonthlyPublishedContent({storage:{listObjects:async()=>{throw new Error('R2 unavailable');}}});
  assert.equal(failed.status, 'partial');
  assert.deepEqual(failed.errors, ['R2 unavailable']);
});

test('an unsuccessful audit result is a failed MAST job with diagnostic links retained', async () => {
  const sessionId = `monthly-failure-${Date.now()}`;
  await startAsyncAuditRouteJob({auditType:'content-master',payload:{sessionId},runner:async()=>({ok:false,error:'Incomplete synthesis',reportJsonUrl:'r2://audits/diagnostic.json'})});
  await new Promise(resolve=>setTimeout(resolve,30));
  const result=await getAsyncAuditRouteJobFresh('content-master',sessionId);
  assert.equal(result.status,'failed');
  assert.equal(result.result.reportJsonUrl,'r2://audits/diagnostic.json');
});

test('content council reads saved captions and episode metadata rather than only QA reports', async () => {
  const { loadContentMasterSourceBundle, publishedContentSources } = await import('../audits/utils/contentMasterCouncil.js');
  const saved = {
    'audits/on-brand/latest.json': { reportJsonUrl:'r2://audits/audits/on-brand/run/report.json', evidenceUrl:'r2://audits/audits/on-brand/run/evidence.json' },
    'audits/on-brand/run/report.json': { findings:[] },
    'audits/on-brand/run/evidence.json': {
      zernioBlogSocial:{status:'complete',items:[{content:'Actual caption #AIgovernance',firstComment:'#GenX'}]},
      podcastTranscripts:{status:'complete',items:[{episodeMetadata:{keywords:['AI infrastructure costs']},textExcerpt:'Actual episode argument.'}],limitations:['Excerpt only']}
    }
  };
  const previousBucket=process.env.R2_BUCKET_AUDITS;
  process.env.R2_BUCKET_AUDITS='audits';
  const reads=[];
  try {
  const bundle=await loadContentMasterSourceBundle('onBrand','audits/on-brand/latest.json',async key=>{
    reads.push(key);return {ok:true,value:saved[key]};
  });
  assert.equal(reads.length,3);
  const sources=publishedContentSources(bundle);
  assert.equal(sources.publishedSocial.report.items[0].content,'Actual caption #AIgovernance');
  assert.deepEqual(sources.publishedPodcast.report.items[0].episodeMetadata.keywords,['AI infrastructure costs']);
  assert.deepEqual(sources.publishedPodcast.errors,['Excerpt only']);
  assert.equal(publishedContentSources({}).publishedSocial.status,'missing');
  } finally { if(previousBucket===undefined)delete process.env.R2_BUCKET_AUDITS;else process.env.R2_BUCKET_AUDITS=previousBucket; }
});

test('saved evidence read failure remains explicit instead of being treated as empty evidence', async () => {
  const {loadContentMasterSourceBundle,publishedContentSources}=await import('../audits/utils/contentMasterCouncil.js');
  const prev=process.env.R2_BUCKET_AUDITS;
  process.env.R2_BUCKET_AUDITS='audits';
  try {
    const bundle=await loadContentMasterSourceBundle('onBrand','audits/on-brand/latest.json',async key=>{
      if(key==='audits/on-brand/latest.json')return {ok:true,value:{reportJsonUrl:'r2://audits/audits/on-brand/run/report.json',evidenceUrl:'r2://audits/audits/on-brand/run/evidence.json'}};
      if(key.endsWith('/report.json'))return {ok:true,value:{findings:[]}};
      return {ok:false,error:'R2 evidence read failed',value:null};
    });
    assert.equal(bundle.evidence,null);
    assert.equal(bundle.evidenceStatus,'unavailable');
    assert.equal(bundle.evidenceError,'R2 evidence read failed');
    assert.ok(publishedContentSources(bundle).publishedSocial.errors.includes('R2 evidence read failed'));
  } finally {if(prev===undefined)delete process.env.R2_BUCKET_AUDITS;else process.env.R2_BUCKET_AUDITS=prev;}
});

test('partial source reports cannot enter the master council as complete bundles', async () => {
  const { loadContentMasterSourceBundle } = await import('../audits/utils/contentMasterCouncil.js');
  const previousBucket=process.env.R2_BUCKET_AUDITS;
  process.env.R2_BUCKET_AUDITS='audits';
  try {
    for (const [latestPartial, completion, expected] of [[false,'Partial','partial'],[true,'Complete','partial'],[false,'Complete','complete']]) {
      const bundle=await loadContentMasterSourceBundle('onBrand','latest',async key=>({ok:true,value:key==='latest'
        ?{partial:latestPartial,reportJsonUrl:'r2://audits/audits/on-brand/run/report.json'}:{auditCompletionState:completion}}));
      assert.equal(bundle.status,expected);
    }
  } finally { if(previousBucket===undefined)delete process.env.R2_BUCKET_AUDITS;else process.env.R2_BUCKET_AUDITS=previousBucket; }
});

test('council sections preserve exact keys, prior findings and one bounded paid call per section', async () => {
  const calls=[];
  let active=0;
  const result=await synthesiseAuditSections(async (route,options)=>{
    assert.equal(++active,1);
    assert.equal(route,'auditFinalReport');
    assert.equal(options.maxRetries,0);
    assert.deepEqual(options.reasoning,{effort:'none',exclude:true});
    calls.push(options);
    await new Promise(resolve=>setImmediate(resolve));
    active--;
    return JSON.stringify(calls.length===1?{verdict:'Evidence-led',ignored:'not allowed'}:{ledger:[{sourceFindingIds:['S-1']}]});
  },{sections:[['verdict',['verdict']],['remediation',['ledger']]],system:'Evidence only',user:'Observed S-1',options:{max_tokens:9000}});
  assert.deepEqual(result,{verdict:'Evidence-led',ledger:[{sourceFindingIds:['S-1']}]});
  assert.equal(calls.length,2);
  assert.equal(calls[1].messages.length,2);
  assert.doesNotMatch(JSON.stringify(calls[1].messages),/Evidence-led/);
  await assert.rejects(synthesiseAuditSections(async()=>'{"other":[]}',{
    sections:[['required',['ledger']]],system:'Evidence only',user:'source'
  }),/missing ledger/);
});


test('staged synthesis failure preserves already-accepted report sections', async () => {
  let calls=0;
  await assert.rejects(synthesiseAuditSections(async () => {
    calls++;
    if(calls===1)return JSON.stringify({verdict:'Evidence-led'});
    throw new Error('provider unavailable on next section');
  }, {sections:[['verdict',['verdict']],['remediation',['ledger']]],system:'Only evidence',user:'Test evidence'}),
  error=>error.auditSection==='remediation' && error.partialResult?.verdict==='Evidence-led');
  assert.equal(calls,2);
});

test('one malformed section gets one bounded correction while valid sections are reused', async () => {
  const calls=[];
  const result=await synthesiseAuditSections(async (route, options) => {
    calls.push(options.section);
    if(options.section.endsWith('-verdict'))return '{"verdict":"Evidence-led"}';
    if(options.section.endsWith('-remediation'))return '{"other":[]}';
    return '{"ledger":[{"sourceFindingIds":["S-1"]}]}';
  }, {sections:[['verdict',['verdict']],['remediation',['ledger']]],system:'Evidence only',user:'Source S-1',correctInvalidSections:true});
  assert.deepEqual(result,{verdict:'Evidence-led',ledger:[{sourceFindingIds:['S-1']}]});
  assert.deepEqual(calls,['monthly-final-verdict','monthly-final-remediation','monthly-final-remediation-correction']);
});

test('empty definition of done is corrected once with a precise diagnostic', async () => {
  const calls=[];
  const result=await synthesiseAuditSections(async (route, options) => {
    calls.push(options);
    return JSON.stringify({definitionOfDone:calls.length===1?[]:['Verify every required destination has a confirmed publication receipt']});
  }, {sections:[['remediation',['definitionOfDone']]],system:'Acceptance criteria only',user:'Use supplied evidence',
    validateSection:(name,value)=>{
      if(name==='remediation'&&!value.definitionOfDone.length)throw new Error('definitionOfDone must contain at least one substantive acceptance criterion');
    },correctInvalidSections:true});
  assert.equal(calls.length,2);
  assert.equal(calls[1].section,'monthly-final-remediation-correction');
  assert.match(calls[1].messages[1].content,/definitionOfDone must contain at least one substantive acceptance criterion/);
  assert.match(result.definitionOfDone[0],/publication receipt/);
});

test('previous sections are revalidated before reuse', async () => {
  let calls=0;
  const result=await synthesiseAuditSections(async () => {
    calls++;
    return '{"verdict":"Corrected from evidence"}';
  }, {sections:[['verdict',['verdict']]],system:'Evidence only',user:'Evidence',
    previous:{verdict:'placeholder'},validateSection:(name,value)=>{
      if(name==='verdict'&&value.verdict==='placeholder')throw new Error('placeholder verdict');
    },revalidatePreviousSections:true});
  assert.equal(calls,1);
  assert.equal(result.verdict,'Corrected from evidence');
});

test('incomplete council fallback retains a previously accepted section', async () => {
  let calls=0;
  const result=await runContentMasterCouncil({},async route=>{
    if(route==='auditEvidenceReview')return {content:'{"summary":"No source evidence","findings":[],"limitations":[]}'};
    if(++calls===1)return JSON.stringify(validReport());
    throw new Error('remediation request failed');
  });
  assert.equal(result.synthesisState,'Incomplete');
  assert.equal(result.partialSynthesis.executiveSummary,'Evidence reviewed');
});

test('content council fallback retains original source findings after synthesis failure', async () => {
  const sources={onBrand:{status:'complete',report:{findings:[{findingId:'SOURCE-1',title:'Observed source finding'}]},errors:[]}};
  const result=await runContentMasterCouncil(sources,async()=>{throw new Error('synthesis unavailable')});
  assert.equal(result.synthesisState,'Incomplete');
  assert.ok(result.masterIssueLedger.some(row=>row.sourceFindingIds?.includes('SOURCE-1')));
  assert.deepEqual(result.sourceFindingCoverage,{sourceFindingCount:1,representedFindingCount:0,retainedFindingCount:1});
});

test('every original finding survives council aggregation without authorising inferred code edits', () => {
  const sources={onBrand:{findings:Array.from({length:150},(_,i)=>({findingId:`S-${i}`,title:`Observed defect ${i}`,classification:i===1?'future_guidance':'code_fix'}))}};
  const report=retainAuditSourceFindings({masterIssueLedger:[{findingId:'C-1',sourceFindingIds:['S-0'],classification:'manual_review'}]},sources);
  assert.equal(report.masterIssueLedger.length,150);
  assert.deepEqual(report.sourceFindingCoverage,{sourceFindingCount:150,representedFindingCount:1,retainedFindingCount:149});
  assert.equal(report.masterIssueLedger[1].classification,'future_guidance');
  assert.equal(report.masterIssueLedger[2].classification,'manual_review');
  assert.deepEqual(report.masterIssueLedger[2].affectedPaths,[]);
  const idempotent=retainAuditSourceFindings(report,sources);
  assert.equal(idempotent.masterIssueLedger.length,150);
  assert.deepEqual(idempotent.sourceFindingCoverage,{sourceFindingCount:150,representedFindingCount:150,retainedFindingCount:0});
});


test('nested source findings remain represented and non-executable when synthesis fails', () => {
  const sources={onBrand:{items:[{findingId:'PARENT',title:'Parent',details:{findingId:'CHILD',title:'Child',classification:'code_fix'}}]}};
  const report=retainAuditSourceFindings({masterIssueLedger:[],synthesisState:'Incomplete'},sources);
  assert.equal(report.sourceFindingCoverage.sourceFindingCount,2);
  assert.equal(report.sourceFindingCoverage.retainedFindingCount,2);
  assert.deepEqual(report.masterIssueLedger.flatMap(row=>row.sourceFindingIds),['PARENT','CHILD']);
  assert.ok(report.masterIssueLedger.every(row=>row.classification==='manual_review' && row.affectedPaths.length===0));
});
