import test from "node:test";
import assert from "node:assert/strict";
import { loadIssueRecordsForProfile, summariseQa, summariseCampaignPerformance, renderNewsletterAuditHtml } from "../audits/utils/newsletterAudit.js";
import { reviewNewsletterEditorial, reviewNewsletterImage, selectNewsletterImageSample, summariseNewsletterImages, __newsletterAuditReviewTestHooks } from "../audits/utils/newsletterAuditReview.js";
import { __contentMasterCouncilTestHooks } from "../audits/utils/contentMasterCouncil.js";
import { __contentMasterPipelineTestHooks } from "../audits/utils/contentMasterPipeline.js";

const profile={id:"ai-edge",displayName:"AI Edge",brandVoice:"Direct British Gen X analysis.",storage:{htmlBucketKey:"blog",heroImageBucketKey:"blogImages",keyPrefix:"newsletter/ai-edge"}};
function issue(overrides={}){return{issueId:"newsletter-issue-session-one",profileId:"ai-edge",metadata:{generatedAt:"2026-12-11T09:00:00.000Z",
 subject:"A specific subject",previewText:"A useful preview",sourceLinks:["https://source.example/story"],qa:{passed:true,quarantined:false,iterations:0},
 heroImageKey:"newsletter/ai-edge/session-one.png",heroImageUrl:"https://assets.example/hero.png",heroImageStatus:"generated",...overrides.metadata},
 campaign:overrides.campaign||null,textKey:"newsletter/ai-edge/2026-12-11/session-one/index.txt",
 htmlKey:"newsletter/ai-edge/2026-12-11/session-one/email.html",editorialText:"A final editorial text with an exact anchored sentence.",
 emailHtml:'<img src="https://assets.example/hero.png" alt="" width="600" style="display:block;width:100%;max-width:600px;height:auto;"/>'};}
const dims=__newsletterAuditReviewTestHooks.DIMENSIONS;
function editorialReply(statuses={},findings=[],disposition="pass"){return{summary:"Grounded editorial assessment.",disposition,
 dimensions:dims.map(name=>({name,status:statuses[name]||"pass",basis:"Observed against retained issue evidence."})),findings};}

test("rewrite averages include zeroes and expose eligible denominator, exclusions, unknowns and quarantines",()=>{
 const rows=[issue({metadata:{qa:{passed:true,iterations:0}}}),issue({metadata:{qa:{passed:true,iterations:2}}}),
  issue({metadata:{qa:{passed:false,quarantined:true,iterations:4}}}),issue({metadata:{qa:{passed:true,iterations:null}}}),
  issue({metadata:{qa:{passed:true,iterations:-1}}}),issue({metadata:{qa:null}})];
 const qa=summariseQa(rows);
 assert.equal(qa.avgIterations,2);assert.equal(qa.iterationSum,6);assert.equal(qa.iterationDenominator,3);
 assert.equal(qa.iterationExcludedCount,3);assert.equal(qa.iterationUnknownCount,2);assert.equal(qa.iterationInvalidCount,1);
 assert.equal(qa.avgIterationsAmongRewritten,3);assert.equal(qa.quarantineCount,1);
 assert.equal(summariseQa([issue({metadata:{qa:{passed:true,iterations:0}}})]).avgIterations,0);
 assert.equal(summariseQa([issue({metadata:{qa:{passed:true}}})]).avgIterations,null);
});

test("editorial review preserves exact anchors, forces source verification to unverified and separates disposition",()=>{
 const row=issue();
 const pass=editorialReply();
 return reviewNewsletterEditorial(row,profile,{request:async(route,options)=>{
  assert.equal(route,"newsletterVoiceReview");assert.equal(options.maxRetries,0);
  return{content:JSON.stringify(pass)};
 }}).then(review=>{
  assert.equal(review.dimensions.length,dims.length);assert.equal(review.dimensions.find(d=>d.name==="factualAccuracy").status,"unverified");
  assert.equal(review.disposition,"unverified");assert.equal(review.findings.length,0);
 });
});

test("editorial revision and quarantine require a matching evidence anchor",async()=>{
 const row=issue();
 const revise=await reviewNewsletterEditorial(row,profile,{request:async()=>({content:JSON.stringify(editorialReply({readerValue:"needs_work"},[
  {dimension:"readerValue",severity:"medium",status:"needs_work",confidence:"high",evidenceAnchor:"exact anchored sentence",
   explanation:"The reader action is vague.",correction:"Name one concrete next step.",verificationCriterion:"A reader can identify the action."}], "revise"))})});
 assert.equal(revise.findings.length,1);assert.match(revise.findings[0].findingId,/^news-ed-/);assert.equal(revise.disposition,"revise");
 const quarantine=await reviewNewsletterEditorial(row,profile,{request:async()=>({content:JSON.stringify(editorialReply({},[
  {dimension:"factualAccuracy",severity:"critical",status:"fail",confidence:"high",evidenceAnchor:"exact anchored sentence",
   explanation:"A high-impact claim is contradicted by retained source evidence.",
   correction:"Remove the unsupported claim.",verificationCriterion:"Re-check against an authorised primary source."}], "quarantine"))})});
 assert.equal(quarantine.disposition,"quarantine");
});

test("review failures and missing issue text stay unverified; unsupported claims are not promoted to fact failures",async()=>{
 const row=issue({editorialText:null});
 const absent=await reviewNewsletterEditorial(row,profile);
 assert.equal(absent.status,"unverified");assert.equal(absent.disposition,"unverified");
 const unavailable=await reviewNewsletterEditorial(issue(),profile,{request:async()=>{throw new Error("review service offline");}});
 assert.equal(unavailable.status,"unverified");assert.equal(unavailable.disposition,"unverified");
 const unsupported=await reviewNewsletterEditorial(issue(),profile,{request:async()=>({content:JSON.stringify(editorialReply({factualAccuracy:"unverified"},[
  {dimension:"factualAccuracy",severity:"high",status:"unverified",confidence:"low",evidenceAnchor:"exact anchored sentence",
   explanation:"The source page was not retained, so the claim cannot be checked.",
   correction:"Hold the claim pending source review.",verificationCriterion:"Compare against the linked original source."}]))})});
 assert.equal(unsupported.findings[0].status,"unverified");assert.equal(unsupported.disposition,"unverified");
});

test("image QA reviews exact stored bytes and reports dimensions, responsive markup, alt uncertainty and provenance",async()=>{
 const bytes=Buffer.alloc(24);Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes,0);bytes.writeUInt32BE(320,16);bytes.writeUInt32BE(180,20);
 let requested;const screenshot=Buffer.from("rendered mobile email screenshot");
 const reviewed=await reviewNewsletterImage(issue(),profile,{readImage:async(bucket,key,opts)=>{
  assert.equal(bucket,"blogImages");assert.equal(key,"newsletter/ai-edge/session-one.png");assert.equal(opts.maxBytes,12000000);
  return{buffer:bytes,contentType:"image/png"};
 },renderPlacement:async()=>({bytes:screenshot,viewport:{width:360,height:900},imageBox:{x:10,y:20,width:320,height:180},imageLoaded:true}),
 auditImage:async input=>{requested=input;return{pass:true,score:80,relevance:80,brandFit:75,
  composition:80,textSafety:100,defects:[],hardDefects:[],summary:"Relevant image at the supplied issue context."};}});
 assert.equal(requested.mode,"newsletter");assert.equal(requested.base64,screenshot.toString("base64"));
 assert.equal(reviewed.status,"reviewed");assert.equal(reviewed.disposition,"pass");
 assert.equal(reviewed.image.width,320);assert.equal(reviewed.image.height,180);assert.equal(reviewed.placement.responsiveRule,true);
 assert.equal(reviewed.placement.altTextStatus,"empty-needs-decorative-or-informative-decision");
 assert.equal(reviewed.placement.viewportScreenshot,"captured");assert.equal(reviewed.placement.viewport.width,360);assert.equal(reviewed.licence,"unverified");
});

test("missing, broken and out-of-scope images are unverified; image sampling coverage is explicit",async()=>{
 const noRef=await reviewNewsletterImage(issue({metadata:{heroImageKey:null,heroImageUrl:null}}),profile);
 assert.equal(noRef.status,"unverified");
 const broken=await reviewNewsletterImage(issue(),profile,{readImage:async()=>{throw new Error("missing object");}});
 assert.equal(broken.status,"unavailable");assert.equal(broken.disposition,"unverified");
 const rows=Array.from({length:11},(_,n)=>issue({metadata:{heroImageKey:"newsletter/ai-edge/"+n+".png"}}));
 const sample=selectNewsletterImageSample(rows,5);assert.equal(sample.selected.length,5);assert.equal(sample.eligible.length,11);
 const summary=summariseNewsletterImages(rows,sample.selected.slice(0,2).map((x,n)=>({status:"reviewed",assetId:String(n)})),sample.method);
 assert.equal(summary.reviewedCount,2);assert.equal(summary.skippedOrUnavailableCount,9);assert.equal(summary.status,"partial");
});

test("metadata, QA, issue text and image record gaps become explicit source coverage",async()=>{
 const prefix="newsletter/ai-edge/2026-12-11/";
 const keys=[prefix+"one/metadata.json",prefix+"text-only/index.txt",prefix+"campaign-only/campaign.json",prefix+"bad/metadata.json"];
 const data=new Map([[prefix+"one/metadata.json",JSON.stringify({generatedAt:"2026-12-11T09:00:00.000Z",subject:"Test"})],
  [prefix+"one/index.txt","final issue text"]]);
 const loaded=await loadIssueRecordsForProfile(profile,{start:new Date("2026-12-01T00:00:00Z"),end:new Date("2026-12-12T00:00:00Z")},
  {list:async()=>keys,read:async(_bucket,key)=>{if(key===prefix+"bad/metadata.json")throw new Error("corrupt");if(!data.has(key))throw new Error("missing");return data.get(key);}});
 assert.equal(loaded.issues.length,1);assert.equal(loaded.coverage.status,"partial");assert.equal(loaded.coverage.metadataUnreadable,1);
 assert.equal(loaded.coverage.missingMetadata,2);assert.equal(loaded.coverage.missingQaMetadata,1);assert.equal(loaded.coverage.missingHtml,1);
 assert.equal(loaded.coverage.missingHeroAssetReferences,1);assert.equal(loaded.coverage.unreadableText,0);
});

test("campaign evidence distinguishes complete, partial, unavailable and no-campaign states",async()=>{
 const issues=[issue({campaign:{campaignId:"aims-one"}}),issue({campaign:{campaignId:"aims-two"}})];
 const complete=await summariseCampaignPerformance(issues,{statusLookup:async id=>({ok:true,provider:"aims-onecom",deliveryAssurance:"smtp_acceptance_only",
  counts:id==="aims-one"?{sent:2,failed:1,reconciliation_required:1}:{sent:3,failed:0}})});
 assert.equal(complete.status,"complete");assert.equal(complete.campaignsDiscovered,2);assert.equal(complete.sent,5);
 assert.equal(complete.failed,1);assert.equal(complete.reconciliationRequired,1);
 const partial=await summariseCampaignPerformance(issues,{statusLookup:async id=>id==="aims-one"?{ok:true,counts:{sent:2}}:{ok:false,error:"timeout"}});
 assert.equal(partial.status,"partial");assert.equal(partial.failedOrUnavailableChecks,1);
 const unavailable=await summariseCampaignPerformance(issues,{statusLookup:async()=>{throw new Error("offline");}});
 assert.equal(unavailable.status,"unavailable");assert.equal(unavailable.statusChecksCompleted,0);
 const none=await summariseCampaignPerformance([issue()],{statusLookup:async()=>{throw new Error("must not call");}});
 assert.equal(none.status,"not_applicable");assert.equal(none.reason,"No campaign in scope.");
});

test("newsletter HTML escapes untrusted summaries, anchors and profile labels",()=>{
 const html=renderNewsletterAuditHtml({generatedAt:"today",window:{start:"start",end:"end"},profiles:[{
  displayName:"<script>alert(1)</script>",qa:{issueCount:1,passRate:100,avgIterations:0,iterationSum:0,iterationDenominator:1,quarantineCount:0},
  campaignPerformance:{status:"partial",sent:1,failed:0,reconciliationRequired:0},sourceCoverage:{status:"partial"},
  editorialSummary:{reviewed:1,unverified:0,pass:0,revise:0,quarantine:0},
  editorialReviews:[{issueId:"id",disposition:"unverified",summary:"<img src=x onerror=alert(1)>",findings:[{severity:"high",dimension:"readerValue",
   evidenceAnchor:"<script>evil</script>",explanation:"bad",correction:"bounded",verificationCriterion:"criterion",findingId:"f"}]}],
  imageReviews:[],imageSample:{reviewedCount:0,eligibleAssetCount:0,skippedOrUnavailableCount:0,selectionMethod:"n/a"}}]});
 assert.equal(html.includes("<script>"),false);assert.equal(html.includes("<img src=x"),false);
 assert.ok(html.includes("&lt;script&gt;"));assert.ok(html.includes("Editorial quality is separate"));
});

test("council preserves newsletter issue and image finding IDs and never scores an incomplete image sample",()=>{
 const imageFinding={findingId:"news-img-123",evidenceAnchor:"r2://blogImages/newsletter/ai-edge/hero.png"};
 const council=__contentMasterCouncilTestHooks.normalise({}, {newsletter:{status:"partial",errors:[],report:{schemaVersion:"newsletter-audit-report/v2",
  auditCompletionState:"partial",profiles:[{profileId:"ai-edge",sourceCoverage:{status:"partial"},editorialSummary:{reviewed:1,unverified:1},
   imageSample:{eligibleAssetCount:4,reviewedCount:1,sampleSize:1,skippedOrUnavailableCount:3,selectionMethod:"deterministic sample"},
   editorialReviews:[{issueId:"issue-1",status:"reviewed",disposition:"unverified",summary:"Assessment retained.",dimensions:[{name:"factualAccuracy",status:"unverified"}],
    findings:[{findingId:"news-ed-1",evidenceAnchor:"exact sentence"}]}],
   imageReviews:[{assetId:"asset-1",issueId:"issue-1",status:"reviewed",disposition:"pass",evidenceAnchor:{imageKey:"hero.png"},findings:[imageFinding]}]}]}}},[]);
 assert.equal(council.scorecard.newsletter.score,null);assert.equal(council.scorecard.newsletterImageBrandFit.score,null);
 assert.equal(council.scorecard.newsletterImageBrandFit.status,"Sample only");
 assert.deepEqual(council.newsletterSpecificAssessment.profiles[0].editorialReviews[0].findingIds,["news-ed-1"]);
 assert.deepEqual(council.newsletterSpecificAssessment.profiles[0].imageReviews[0].findingIds,["news-img-123"]);
});

test("partial newsletter source reports remain freshness-locked to the exact newly refreshed session",()=>{
 const names=["onBrand","socialPerformance","newsletter","podcastEpisode","podcastTranscript","brandSocialCouncil"];
 const refreshed=Object.fromEntries(names.map(name=>[name,{sessionId:"fresh-"+name}]));
 const sources=Object.fromEntries(names.map(name=>[name,{status:name==="newsletter"?"partial":"complete",latest:{sessionId:"fresh-"+name}}]));
 assert.doesNotThrow(()=>__contentMasterPipelineTestHooks.assertFreshSources(sources,refreshed));
 sources.newsletter.latest.sessionId="stale-newsletter";
 assert.throws(()=>__contentMasterPipelineTestHooks.assertFreshSources(sources,refreshed),/freshness check failed/);
});

