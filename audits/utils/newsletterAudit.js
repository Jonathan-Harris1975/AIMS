import { selectContentCandidate } from "./renderedContent/index.js";
import { pngHash } from "./renderedContent/metrics.js";
import { collectNewsletterIntelligence, renderNewsletterIntelligence } from "../../services/newsletter/intelligence/index.js";
import { editorialQuality, renderEditorialQuality } from "./editorialQuality.js";
import { info, warn } from "../../logger.js";
import { listKeys, getObjectAsText } from "../../services/shared/utils/r2-client.js";
import { buildAuditPrefix } from "./auditPaths.js";
import { publishAuditJson, publishAuditText, publishAuditLatest } from "./publishAuditArtifacts.js";
import { listNewsletterProfiles } from "../../services/newsletter/config/profiles.js";
import { getAudienceReadiness } from "../../services/newsletter/audience/d1Audience.js";
import { getCampaignStatus } from "../../services/newsletter/delivery/aimsDelivery.js";
import { reviewNewsletterEditorial, reviewNewsletterImage, selectNewsletterImageSample, summariseNewsletterImages } from "./newsletterAuditReview.js";

const AUDIT_TYPE="newsletter";
const escapeHtml=v=>String(v??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
const validDate=v=>{const d=new Date(v);return Number.isFinite(d.getTime())?d:null;};
const windowValue=(now=new Date())=>({start:new Date(now.getTime()-30*86400000),end:now});
const inWindow=(date,w)=>date&&date>=w.start&&date<=w.end;
const issueId=(profile,dir)=>"newsletter-issue-"+Buffer.from(profile+"|"+dir).toString("base64url");

export async function loadIssueRecordsForProfile(profile,window,{list=listKeys,read=getObjectAsText}={}){
 const coverage={status:"complete",listedKeys:0,metadataRecords:0,metadataUnreadable:0,missingMetadata:0,missingText:0,unreadableText:0,missingHtml:0,unreadableHtml:0,missingHeroAssetReferences:0,
  missingQaMetadata:0,invalidDates:0,duplicateRecords:0,unreadableCampaignRecords:0,excludedOutsideWindow:0,issuesLoaded:0};
 let keys;
 try{keys=await list(profile.storage.htmlBucketKey,profile.storage.keyPrefix+"/");}
 catch(error){return{issues:[],coverage:{...coverage,status:"unavailable",listError:String(error?.message||error).slice(0,300)}};}
 coverage.listedKeys=keys.length;
 const dirs=new Map();
 for(const key of keys){
  if(!["/metadata.json","/campaign.json","/index.txt","/email.html"].some(suffix=>key.endsWith(suffix)))continue;
  const dir=key.slice(0,key.lastIndexOf("/")),entry=dirs.get(dir)||{metadataKeys:[],campaignKeys:[]};
  const target=key.endsWith("/metadata.json")?entry.metadataKeys:key.endsWith("/campaign.json")?entry.campaignKeys:null;
  if(target){if(target.includes(key))coverage.duplicateRecords++;else target.push(key);}
  dirs.set(dir,entry);
 }
 const issues=[],seen=new Set();
 for(const [dir,record] of dirs){
  const pathDate=dir.split("/").at(-2),dateFallback=validDate(pathDate+"T12:00:00.000Z");
  if(dateFallback&&!inWindow(dateFallback,window)){coverage.excludedOutsideWindow++;continue;}
  if(record.metadataKeys.length!==1){if(!record.metadataKeys.length)coverage.missingMetadata++;else coverage.duplicateRecords+=record.metadataKeys.length-1;continue;}
  let metadata;
  try{metadata=JSON.parse(await read(profile.storage.htmlBucketKey,record.metadataKeys[0]));coverage.metadataRecords++;}
  catch(error){coverage.metadataUnreadable++;warn("audit.newsletter.metadata_unreadable",{key:record.metadataKeys[0],error:error.message});continue;}
  const generatedAt=validDate(metadata?.generatedAt);
  if(!generatedAt){coverage.invalidDates++;if(!inWindow(dateFallback,window))continue;}
  else if(!inWindow(generatedAt,window)){coverage.excludedOutsideWindow++;continue;}
  const id=issueId(profile.id,dir);if(seen.has(id)){coverage.duplicateRecords++;continue;}seen.add(id);
  let campaign=null,campaignError=null;
  if(record.campaignKeys.length>1)coverage.duplicateRecords+=record.campaignKeys.length-1;
  if(record.campaignKeys.length){
   try{campaign=JSON.parse(await read(profile.storage.htmlBucketKey,record.campaignKeys[0]));}
   catch(error){
    campaignError=String(error?.message||error).slice(0,300);
    coverage.unreadableCampaignRecords++;
    warn("audit.newsletter.campaign_record_unreadable",{key:record.campaignKeys[0],error:error.message});
   }
  }
  if(!metadata?.qa||typeof metadata.qa!=="object")coverage.missingQaMetadata++;
  if(!metadata?.heroImageKey&&!metadata?.heroImageUrl)coverage.missingHeroAssetReferences++;
  const textKey=dir+"/index.txt",htmlKey=dir+"/email.html";let editorialText=null,emailHtml=null,textError=null;
  try{editorialText=await read(profile.storage.htmlBucketKey,textKey);if(!editorialText)coverage.missingText++;}
  catch(error){textError=String(error?.message||error).slice(0,300);coverage.missingText++;coverage.unreadableText++;}
  try{emailHtml=await read(profile.storage.htmlBucketKey,htmlKey);if(!emailHtml)coverage.missingHtml++;}
  catch{emailHtml=null;coverage.missingHtml++;coverage.unreadableHtml++;}
  issues.push({issueId:id,profileId:profile.id,metadata,campaign,campaignError,metadataKey:record.metadataKeys[0],textKey,htmlKey,
    editorialText,emailHtml,textError,generatedAt:generatedAt?.toISOString()||null});
 }
 coverage.issuesLoaded=issues.length;
 if(coverage.metadataUnreadable||coverage.missingMetadata||coverage.missingText||coverage.missingHtml||coverage.missingQaMetadata||coverage.invalidDates||
   coverage.duplicateRecords||coverage.unreadableCampaignRecords||coverage.missingHeroAssetReferences)coverage.status="partial";
 return{issues:issues.sort((a,b)=>String(a.generatedAt||"").localeCompare(String(b.generatedAt||""))||a.issueId.localeCompare(b.issueId)),coverage};
}

export function summariseQa(issues){
 const known=issues.filter(i=>Number.isSafeInteger(i.metadata?.qa?.iterations)&&i.metadata.qa.iterations>=0);
 const passed=issues.filter(i=>typeof i.metadata?.qa?.passed==="boolean");
 const quarantined=issues.filter(i=>i.metadata?.qa?.quarantined===true);
 const rewritten=known.filter(i=>i.metadata.qa.iterations>0);
 const sum=known.reduce((n,i)=>n+i.metadata.qa.iterations,0);
 return{issueCount:issues.length,qaEvaluableIssueCount:passed.length,qaUnknownCount:issues.length-passed.length,
  passRate:passed.length?Number((passed.filter(i=>i.metadata.qa.passed).length/passed.length*100).toFixed(1)):null,
  iterationDefinition:"All non-quarantined and quarantined issues with valid non-negative integer QA iterations; zero counts remain in the denominator.",
  iterationSum:sum,iterationDenominator:known.length,iterationExcludedCount:issues.length-known.length,
  iterationUnknownCount:issues.filter(i=>!i.metadata.qa||i.metadata.qa.iterations==null).length,
  iterationInvalidCount:issues.filter(i=>i.metadata.qa&&i.metadata.qa.iterations!=null&&!(Number.isSafeInteger(i.metadata.qa.iterations)&&i.metadata.qa.iterations>=0)).length,
  avgIterations:known.length?Number((sum/known.length).toFixed(2)):null,
  rewrittenIssueCount:rewritten.length,avgIterationsAmongRewritten:rewritten.length?Number((rewritten.reduce((n,i)=>n+i.metadata.qa.iterations,0)/rewritten.length).toFixed(2)):null,
  quarantineCount:quarantined.length};
}

async function summariseAudience(profile){
 try{const result=await getAudienceReadiness(profile.id);return{status:"available",active:result.audience?.active??0,pending:result.audience?.pending??0,ready:result.ready===true};}
 catch(error){return{status:"unavailable",reason:String(error?.message||error).slice(0,250)};}
}

export async function summariseCampaignPerformance(issues,{statusLookup=getCampaignStatus,now=()=>new Date()}={}){
 const discovered=issues.filter(i=>i.campaign?.campaignId);
 const unreadable=issues.filter(i=>i.campaignError);
 const checkedAt=now().toISOString();
 const stats={campaignsDiscovered:discovered.length,statusChecksAttempted:0,statusChecksCompleted:0,failedOrUnavailableChecks:0,
  sent:0,failed:0,reconciliationRequired:0,unknownStatuses:0,checkedAt,items:[]};
 if(!discovered.length)return{...stats,status:unreadable.length?"unavailable":"not_applicable",reason:unreadable.length?
  "Campaign records exist but could not be read.":"No campaign in scope.",campaignRecordsUnavailable:unreadable.length};
 for(const issue of discovered){
  stats.statusChecksAttempted++;
  try{
   const response=await statusLookup(issue.campaign.campaignId);
   if(!response?.ok)throw new Error(response?.error||"Provider returned an unsuccessful status response.");
   stats.statusChecksCompleted++;
   const counts=response.counts||{};
   stats.sent+=Number(counts.sent||0);stats.failed+=Number(counts.failed||0);
   stats.reconciliationRequired+=Number(counts.reconciliation_required??counts.reconciliationRequired??0);
   stats.unknownStatuses+=Object.keys(counts).filter(k=>!["sent","failed","reconciliation_required","reconciliationRequired"].includes(k)).reduce((n,k)=>n+Number(counts[k]||0),0);
   stats.items.push({issueId:issue.issueId,campaignId:issue.campaign.campaignId,status:"complete",provider:response.provider||null,
    deliveryAssurance:response.deliveryAssurance||null,inboxConfirmed:response.inboxConfirmed===true,
    sent:Number(counts.sent||0),failed:Number(counts.failed||0),reconciliationRequired:Number(counts.reconciliation_required??counts.reconciliationRequired??0)});
  }catch(error){stats.failedOrUnavailableChecks++;stats.items.push({issueId:issue.issueId,campaignId:issue.campaign.campaignId,
    status:"unavailable",reason:String(error?.message||error).slice(0,250)});}
 }
 const allOk=stats.statusChecksCompleted===stats.campaignsDiscovered&&unreadable.length===0;
 return{...stats,status:allOk?"complete":stats.statusChecksCompleted?"partial":"unavailable",
  campaignRecordsUnavailable:unreadable.length,...(!allOk?{reason:"One or more campaign status records could not be verified; no complete aggregate is claimed."}:{})};
}

async function buildProfileSection(profile,window,{request,auditImage,readImage}={}){
 const loaded=await loadIssueRecordsForProfile(profile,window);
 const deterministicEditorial = await editorialQuality(loaded.issues.map(issue => ({ text: issue.editorialText })), "newsletter",
  { complete: loaded.coverage.status === "complete" });
 const editorialReviews=[];
 for(const issue of loaded.issues)editorialReviews.push(await reviewNewsletterEditorial(issue,profile,{request}));
 const sample=selectNewsletterImageSample(loaded.issues,5),imageReviews=[];
 for(const issue of sample.selected)imageReviews.push(await reviewNewsletterImage(issue,profile,{auditImage,readImage}));
 const audience=await summariseAudience(profile),campaignPerformance=await summariseCampaignPerformance(loaded.issues);
 const renderedQaCandidate = profile.id === "ai-edge" ? selectContentCandidate("newsletter", loaded.issues.flatMap(issue => {
  const campaign = issue.campaign;
  const sentAt = validDate(campaign?.sentAt);
  if (campaign?.listId !== profile.id || !inWindow(sentAt, window) || typeof issue.emailHtml !== "string" || !issue.emailHtml.trim()) return [];
  return [{ key: issue.htmlKey, sha256: pngHash(Buffer.from(issue.emailHtml)), observedAt: campaign.sentAt,
   hero: { key: issue.metadata?.heroImageKey, url: issue.metadata?.heroImageUrl } }];
 })) : null;
 const intelligence = await collectNewsletterIntelligence({
  publication:profile.id,now:window.end,issues:loaded.issues,campaignPerformance,
 });
 const editorialSummary={issueCount:editorialReviews.length,reviewed:editorialReviews.filter(r=>r.status==="reviewed").length,
  unverified:editorialReviews.filter(r=>r.status==="unverified"||r.status==="partial").length,
  pass:editorialReviews.filter(r=>r.disposition==="pass").length,revise:editorialReviews.filter(r=>r.disposition==="revise").length,
  quarantine:editorialReviews.filter(r=>r.disposition==="quarantine").length};
 const evidenceComplete=loaded.coverage.status==="complete"&&editorialReviews.every(r=>r.status==="reviewed"&&r.disposition!=="unverified")&&
  imageReviews.every(r=>r.status==="reviewed");
 return{profileId:profile.id,displayName:profile.displayName,evidenceComplete,
  window:{start:window.start.toISOString(),end:window.end.toISOString(),timezone:"UTC",interpretation:"rolling 30 x 24-hour interval"},
  sourceMethod:"private R2 issue artefacts and AIMS delivery status API",
  qa:summariseQa(loaded.issues),audience,campaignPerformance,sourceCoverage:loaded.coverage,
  editorialQuality: deterministicEditorial,...(intelligence?{intelligence}:{}),editorialSummary,editorialReviews,imageReviews,
  imageSample:summariseNewsletterImages(loaded.issues,imageReviews,sample.method),...(renderedQaCandidate ? { renderedQaCandidate } : {})};
}

export function renderNewsletterAuditHtml(report){
 const rows=report.profiles.map(p=>"<tr><td>"+escapeHtml(p.displayName)+"</td><td>"+p.qa.issueCount+"</td><td>"+(p.qa.passRate??"—")+"%</td><td>"+
  (p.qa.avgIterations??"—")+" ("+p.qa.iterationSum+"/"+p.qa.iterationDenominator+")</td><td>"+p.qa.quarantineCount+"</td><td>"+
  escapeHtml(p.campaignPerformance.status)+"</td><td>"+p.campaignPerformance.sent+" sent / "+p.campaignPerformance.failed+
  " failed / "+p.campaignPerformance.reconciliationRequired+" reconciliation required</td><td>"+escapeHtml(p.sourceCoverage.status)+"</td></tr>").join("\n");
 const sections=report.profiles.map(p=>{
  const editorial=p.editorialReviews.map(r=>"<article><h3>"+escapeHtml(r.issueId)+" — "+escapeHtml(r.disposition)+"</h3><p>"+escapeHtml(r.summary||"")+
   "</p>"+(r.findings||[]).map(f=>"<p><strong>"+escapeHtml(f.severity)+" · "+escapeHtml(f.dimension)+"</strong> — <q>"+escapeHtml(f.evidenceAnchor)+
   "</q><br>"+escapeHtml(f.explanation)+"<br><strong>Correction:</strong> "+escapeHtml(f.correction)+"<br><strong>Verify:</strong> "+
   escapeHtml(f.verificationCriterion)+" <small>["+escapeHtml(f.findingId)+"]</small></p>").join("")+"</article>").join("");
  const images=p.imageReviews.map(i=>"<article><h3>"+escapeHtml(i.issueId)+" — "+escapeHtml(i.disposition||"unverified")+"</h3><p>"+
   escapeHtml(i.visualReview?.summary||i.reason||"No image review result.")+"; sample dimensions "+escapeHtml(i.image?.width||"unavailable")+" × "+
   escapeHtml(i.image?.height||"unavailable")+"; responsive markup "+escapeHtml(i.placement?.responsiveRule?"verified":"unverified")+
   "; viewport screenshots "+escapeHtml(i.placement?.viewportCaptures?.map(row=>row.viewport.width+"px "+(row.imageLoaded?"loaded":"not loaded"))
    .join(", ")||i.placement?.viewportScreenshot||"unavailable")+"; visual score "+escapeHtml(i.visualReview?.score??"unverified")+
   "; alt "+escapeHtml(i.placement?.altTextStatus||"unverified")+"; licence/provenance "+escapeHtml(i.licence||"unverified")+
   "; asset "+escapeHtml(i.assetId||"unavailable")+"</p></article>").join("");
  return"<section><h2>"+escapeHtml(p.displayName)+" editorial review</h2><p>Issues: "+p.editorialSummary.reviewed+" reviewed, "+
   p.editorialSummary.unverified+" unverified/partial; "+p.editorialSummary.pass+" pass, "+p.editorialSummary.revise+" revise, "+
   p.editorialSummary.quarantine+" quarantine. Source coverage: "+escapeHtml(p.sourceCoverage.status)+" ("+
   escapeHtml(JSON.stringify(p.sourceCoverage))+").</p>"+editorial+"<h2>Hero image brand-fit sample</h2><p>"+escapeHtml(JSON.stringify(p.imageSample))+"</p>"+images+"</section>";
 }).join("");
 return"<!doctype html><html lang=\"en-GB\"><head><meta charset=\"utf-8\"><title>Newsletter audit "+escapeHtml(report.generatedAt)+
  "</title></head><body><h1>Newsletter editorial and evidence audit</h1><p>Window: "+escapeHtml(report.window.start)+" to "+escapeHtml(report.window.end)+
  "; UTC; rolling 30 x 24 hours.</p><p>Editorial quality is separate from QA and delivery metrics. Source links are not fetched;</p>"+
  "<p>factual accuracy remains unverified without retained source content.</p>"+
  "<table border=\"1\" cellpadding=\"6\"><tr><th>Profile</th><th>Issues</th><th>QA pass rate</th><th>Average iterations (sum/denominator)</th>"+
  "<th>Quarantined</th><th>Campaign status</th><th>Delivery evidence</th><th>Source coverage</th></tr>"+rows+
  "</table>"+sections+report.profiles.map(p=>renderEditorialQuality(p.displayName+" deterministic editorial evidence",p.editorialQuality)
   +renderNewsletterIntelligence(p.intelligence)).join("")+"</body></html>";
}

export async function runNewsletterAudit({sessionId="newsletter-audit-"+Date.now(),request,auditImage,readImage,now=new Date()}={}){
 const window=windowValue(now),profiles=listNewsletterProfiles(),profileSections=[];
 for(const profile of profiles)profileSections.push(await buildProfileSection(profile,window,{request,auditImage,readImage}));
 const evidenceComplete=profileSections.every(profile=>profile.evidenceComplete);
 const report={schemaVersion:"newsletter-audit-report/v2",auditType:AUDIT_TYPE,auditCompletionState:evidenceComplete?"complete":"partial",sessionId,generatedAt:new Date().toISOString(),
  window:{start:window.start.toISOString(),end:window.end.toISOString(),timezone:"UTC",interpretation:"rolling 30 x 24-hour interval"},
  methodology:{profileScope:profiles.map(p=>p.id),sourceMethod:"private R2 and AIMS delivery status APIs",campaignStatusRequiredForComplete:true,
   sourceCoverageGate:"unavailable if listing fails; partial when any metadata, issue text, QA, date, campaign or duplicate-record gap is observed",
   editorialScale:"qualitative, unscored; missing source material is unverified",imageSampleMaximumPerProfile:5},
  profiles:profileSections};
 const prefix=buildAuditPrefix(AUDIT_TYPE,sessionId),html=renderNewsletterAuditHtml(report);
 const[json,htmlArtifact]=await Promise.all([publishAuditJson({key:prefix+"/report.json",payload:report}),
  publishAuditText({key:prefix+"/report.html",text:html,contentType:"text/html; charset=utf-8"})]);
 const latest=await publishAuditLatest({auditType:AUDIT_TYPE,sessionId,payload:{schemaVersion:"newsletter-audit-latest/v2",partial:!evidenceComplete,reportPrefix:prefix,
  reportUrl:htmlArtifact.url,reportJsonUrl:json.url,profiles:profileSections.map(p=>({profileId:p.profileId,qa:p.qa,
   campaignPerformance:p.campaignPerformance,sourceCoverage:p.sourceCoverage,editorialQuality:p.editorialQuality,editorialSummary:p.editorialSummary,imageSample:p.imageSample}))}});
 info("audit.newsletter.complete",{sessionId,reportPrefix:prefix,profileCount:profileSections.length});
 return{ok:true,auditType:AUDIT_TYPE,auditCompletionState:report.auditCompletionState,sessionId,reportPrefix:prefix,
  reportUrl:htmlArtifact.url,reportJsonUrl:json.url,latestUrl:latest.url,profiles:profileSections};
}
export function getNewsletterAuditStatus(){return{ok:true,auditType:AUDIT_TYPE,profiles:listNewsletterProfiles().map(p=>p.id),
 output:["report.html","report.json","latest.json"],schemaVersion:"newsletter-audit-report/v2",
 note:"Issue-level editorial reviews and sampled stored hero-image brand-fit results feed the monthly content council. Incomplete evidence remains explicit."};}
export default runNewsletterAudit;
