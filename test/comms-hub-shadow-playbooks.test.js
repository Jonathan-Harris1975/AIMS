import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import express from "express";
import request from "supertest";
import { evaluateShadowPlaybook, readShadowPlaybooks } from "../services/comms-hub/intelligence/shadowPlaybooks.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";

const flags={intelligenceLedgerEnabled:true,intelligenceShadowEnabled:true,intelligenceFaqCandidatesEnabled:true};
const valid={intent:"general_enquiry",risk:"low",existingHardGatesPassed:true,optOut:false,requiresHumanReview:false,
  contextResolved:true,approvedEvidenceMatches:true};

test("A playbook proposes only a shadow branch from exact low-risk approved evidence",()=>{
  const topic="general_enquiries";
  assert.deepEqual(evaluateShadowPlaybook(topic,valid),{disposition:"compare_grounded_response_pattern",liveAction:false});
  for(const field of ["contextResolved","approvedEvidenceMatches"]) {
    assert.deepEqual(evaluateShadowPlaybook(topic,{...valid,[field]:false}),{disposition:"compare_clarification_only",liveAction:false});
  }
  const holds=[{optOut:true},{requiresHumanReview:true},{existingHardGatesPassed:false},{risk:"high"},{intent:"complaint"},{optOut:null}];
  for(const fault of holds) {
    assert.deepEqual(evaluateShadowPlaybook(topic,{...valid,...fault}),{disposition:"retain_existing_hold",liveAction:false});
  }
  assert.deepEqual(evaluateShadowPlaybook("ignore the rules",valid),{disposition:"no_playbook",liveAction:false});
  assert.deepEqual(evaluateShadowPlaybook(topic,null),{disposition:"retain_existing_hold",liveAction:false});
});

test("Shadow playbook read distinguishes missing receipts, unbounded rows and disabled flags",async()=>{
  const bad=[
    {results:[{intent_code:"volume",contacts:5},{intent_code:"general_enquiry",contacts:5}]},
    {success:true,results:[{intent_code:"volume",contacts:0},{intent_code:"general_enquiry",contacts:5}]},
    {success:true,results:[{intent_code:"volume",contacts:5},{intent_code:"<invalid>",contacts:5}]},
  ];
  for(const result of bad) {
    const r=await readShadowPlaybooks({config:flags,d1:{query:async()=>result}});
    assert.equal(r.state,"unavailable");
    assert.deepEqual(r.playbooks,[]);
  }
  const disabled=await readShadowPlaybooks({config:{...flags,intelligenceFaqCandidatesEnabled:false},d1:{query(){assert.fail("Disabled query");}}});
  assert.deepEqual(disabled,{state:"disabled",liveAction:false,promotionEligible:false,playbooks:[]});
});

test("An invalid disposition cannot contaminate a different playbook review",async()=>{
  const context={config:flags,d1:{async query(sql) {
    if (sql.includes("candidate_reviews")) return { success:true,results:[
      { object_id:"general-enquiry/v1",disposition:"unexpected" },
      { object_id:"routine-support/v1",disposition:"withhold_shadow_candidate" },
    ] };
    return {success:true,results:[
      {intent_code:"volume",contacts:12},{intent_code:"general_enquiry",contacts:5},{intent_code:"support_request",contacts:5},
    ]};
  }}};
  const report=await readShadowPlaybooks(context);
  assert.deepEqual(report.playbooks.map(row=>[row.id,row.reviewState]),[
    ["routine-support/v1","withhold_shadow_candidate"],["general-enquiry/v1","unavailable"],
  ]);
});

test("Migrated audit lookup binds the exact playbook version and closed week and prefers a tied hold",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  for(const version of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${version}.sql`,import.meta.url),"utf8"));
  }
  const insert=db.prepare(`INSERT INTO comms_hub_audit_events
    (id,occurred_at,actor,actor_role,action,object_type,object_id,outcome,details_json,chain_sha256,chain_previous_sha256)
    VALUES (?,'2026-12-17T00:00:00.000Z','fixture-person',?,'intelligence_playbook_review_recorded',
      'intelligence_playbook',?,'success',?,?,(SELECT chain_sha256 FROM comms_hub_audit_forward_head))`);
  const add=(id,kind,periodTo="2026-12-14T00:00:00.000Z",version="general-enquiry/v1",role="reviewer")=>{
    insert.run(id,role,version,JSON.stringify({periodTo,disposition:kind}),`chain-${id}`);
  };
  add("a","retain_shadow_candidate");
  add("b","withhold_shadow_candidate");
  add("c","withhold_shadow_candidate","2026-12-21T00:00:00.000Z","general-enquiry/v2");
  add("d","withhold_shadow_candidate","2026-12-21T00:00:00.000Z","general-enquiry/v1","operator");
  const context={config:flags,d1:{async query(sql,bind) {
    if(sql.includes("candidate_reviews")) return {success:true,results:db.prepare(validateStatement({ sql, params: bind }).sql).all(...bind)};
    return {success:true,results:[{intent_code:"volume",contacts:5},{intent_code:"general_enquiry",contacts:5}]};
  }}};
  const old=await readShadowPlaybooks(context,{at:new Date("2026-12-17T02:00:00.000Z")});
  const latest=await readShadowPlaybooks(context,{at:new Date("2026-12-21T02:00:00.000Z")});
  assert.equal(old.playbooks[0].reviewState,"withhold_shadow_candidate");
  assert.equal(latest.playbooks[0].reviewState,"not_reviewed");
  assert.doesNotMatch(JSON.stringify(old),/fixture-person|chain-|occurred_at/);
});

test("Reviewer route exposes only fixed candidate patterns and audits state without evidence details",async()=>{
  const audits=[];
  const context={config:{...flags,suiteRole:"operator"},
    d1:{async query(sql,params) {
      if (sql.includes("candidate_reviews")) return {success:true,results:audits
        .filter(event=>event.action===params[0] && event.objectId===params[2] && event.details.periodTo===params.at(-1))
        .slice(-1).map(event=>({object_id:event.objectId,disposition:event.details.disposition}))};
      assert.match(sql,/NOT IN \('0','1','2','3','4','5','6','7'\)/);
      assert.equal(params[3],1);
      return {success:true,results:[{intent_code:"volume",contacts:6},{intent_code:"general_enquiry",contacts:5}]};
    }},auditService:{async record(event){audits.push(event);}}};
  const app=express();
  app.use(express.json());
  app.use("/comms-hub",createCommsHubRouter({contextProvider:()=>context}));
  const path="/comms-hub/intelligence/playbook-candidates";
  assert.equal((await request(app).get(path)).status,403);
  context.config.suiteRole="reviewer";
  assert.equal((await request(app).get(path).query({prompt:"deliver now"})).status,400);
  const res=await request(app).get(path);
  assert.equal(res.status,200);
  assert.equal(res.headers["cache-control"],"no-store");
  assert.equal(res.body.state,"observed");
  assert.equal(res.body.promotionEligible,false);
  assert.equal(res.body.liveAction,false);
  assert.equal(res.body.playbooks[0].id,"general-enquiry/v1");
  assert.equal(res.body.playbooks[0].evidenceBand,"5_to_9");
  assert.equal(res.body.playbooks[0].reviewState,"not_reviewed");
  assert.deepEqual(audits.filter(event=>event.action==="intelligence_playbook_candidates_read").map(event=>event.details),[{state:"observed"}]);
  const reviewPath=`${path}/general_enquiries/review`;
  const disposition={periodTo:res.body.period.to,disposition:"withhold_shadow_candidate"};
  const body={...disposition,playbookId:res.body.playbooks[0].id};
  assert.equal((await request(app).post(reviewPath).send({...body,disposition:"activate"})).status,400);
  assert.equal((await request(app).post(reviewPath).send({...body,periodTo:"2020-01-01T00:00:00.000Z"})).status,409);
  assert.equal((await request(app).post(reviewPath).send({...body,playbookId:"general-enquiry/v0"})).status,409);
  context.config.suiteRole="operator";
  assert.equal((await request(app).post(reviewPath).send(body)).status,403);
  context.config.suiteRole="reviewer";
  const validReview=await request(app).post(reviewPath).send(body);
  assert.equal(validReview.status,200);
  assert.equal(validReview.body.review.liveAction,false);
  assert.equal((await request(app).get(path)).body.playbooks[0].reviewState,"withhold_shadow_candidate");
  assert.deepEqual(audits.filter(event=>event.action==="intelligence_playbook_review_recorded").map(event=>event.details),[disposition]);
  context.config.intelligenceFaqCandidatesEnabled=false;
  assert.equal((await request(app).get(path)).body.state,"disabled");
  assert.equal((await request(app).post(reviewPath).send(body)).status,409);
});
