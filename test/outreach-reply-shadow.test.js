import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { CommsHousekeepingRepository } from "../services/comms-hub/repositories/commsHousekeepingRepository.js";
import { OutreachReplyShadowRepository, clearRestoredOutreachReplyShadow } from "../services/outreach/services/replyShadowRepository.js";
import { parseReplyShadow, observeOutreachReply } from "../services/outreach/utils/replyShadow.js";
import { OutreachAutomationService } from "../services/outreach/services/automationService.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { CommsHubMetricsService } from "../services/comms-hub/metricsService.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";

class SqliteD1 {
  constructor() {
    this.db=new DatabaseSync(":memory:");
    for(const version of COMMS_HUB_REQUIRED_MIGRATIONS) this.db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${version}.sql`,import.meta.url),"utf8"));
  }
  query(sql,params=[]) { return {results:this.db.prepare(sql).all(...params)}; }
  batch(statements) {
    this.db.exec("BEGIN");
    try {const r=statements.map(({sql,params})=>this.query(sql,params));this.db.exec("COMMIT");return r;}
    catch(error) {this.db.exec("ROLLBACK");throw error;}
  }
}
const at="2026-12-16T09:00:00.000Z";
function seed(d1,suffix="1") {
  const email=`editor${suffix}@example.com`,contactId=`contact-${suffix}`,conversationId=`conversation-${suffix}`,targetId=`target-${suffix}`,messageId=`message-${suffix}`;
  d1.query("INSERT INTO comms_hub_contacts (id,primary_email,display_name,created_at,updated_at) VALUES (?,?,?,?,?)",[contactId,email,"Editor",at,at]);
  d1.query(`INSERT INTO comms_hub_conversations (id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
    VALUES (?,'email','onecom','outreach_guest_article','open',?,'Subject',?,?,?,?,'{}')`,[conversationId,contactId,`source-${suffix}`,at,at,at]);
  d1.query(`INSERT INTO comms_hub_messages (id,conversation_id,direction,sender,recipients_json,subject,body_text,provider_message_id,received_at,created_at,metadata_json)
    VALUES (?,?,'inbound',?,'[]','Reply','Could you send contributor guidelines?',?,?,?,'{}')`,[messageId,conversationId,email,`provider-${suffix}`,at,at]);
  d1.query(`INSERT INTO comms_hub_outreach_targets(id,domain,email,conversation_id,state,created_at,updated_at)
    VALUES (?,'example.com',?,?,'contacted',?,?)`,[targetId,email,conversationId,at,at]);
  return {messageId,targetId,conversationId,email};
}
const observed={status:"observed",modelCategory:"wants_guidelines",rawConfidence:0,comparison:"disagreement"};
const record=(repository,identity,observation=observed,when=at)=>repository.record({...identity,baseline:"other",observation,at:when});

test("Strict expanded taxonomy preserves numeric zero and rejects unknown, free text and invalid confidence",()=>{
  assert.deepEqual(parseReplyShadow('{"category":"wants_guidelines","confidence":0}',"other"),observed);
  assert.equal(parseReplyShadow('{"category":"redirect","confidence":0.9,"email":"private@example.com"}',"other"),null);
  assert.equal(parseReplyShadow('{"category":"redirect","confidence":"0.9"}',"other"),null);
  assert.equal(parseReplyShadow('{"category":"invented","confidence":0.9}',"other"),null);
  assert.equal(parseReplyShadow('{"category":"question","confidence":0.5}',"question").comparison,"agreement");
});

test("Safety floor, blocked subjects and no configured free route cannot invoke model",async()=>{
  const model=async()=>assert.fail("model call not authorised");
  for(const baseline of ["opt_out","decline","bounce","paid_placement","out_of_office","security_review","empty"]) {
    assert.equal(await observeOutreachReply({baseline,text:"Leave me alone",request:model,diagnostics:()=>({}),canAttempt:async()=>true}),null);
  }
  const missed=await observeOutreachReply({baseline:"other",text:"A question",request:model,diagnostics:()=>({configuredProviders:[]}),canAttempt:async()=>true});
  assert.equal(missed.status,"unavailable");
  assert.equal(missed.rawConfidence,null);
  assert.equal(await observeOutreachReply({baseline:"other",text:"A question",request:model,diagnostics:()=>({}),canAttempt:async()=>false}),null);
});

test("Shadow model is capped and structured; synthetic redirect cannot change dispatch",async()=>{
  const target={providerId:"commsFreePrimary",model:"example/classifier:free",configured:true};
  let attempts=0;
  const result=await observeOutreachReply({baseline:"other",text:"Ask a different editor",diagnostics:()=>({configuredProviders:[target]}),canAttempt:async()=>true,
    request:async(route,options)=>{
      assert.equal(options.maxRetries,0);
      await options.beforeProviderAttempt(target);
      attempts++;
      return {providerId:target.providerId,model:target.model,content:'{"category":"redirect","confidence":0.99}'};
    }});
  assert.equal(attempts,1);
  assert.deepEqual(result,{status:"observed",modelCategory:"redirect",rawConfidence:0.99,comparison:"agreement"});
});

test("D1 capture is idempotent, separates missing from measured zero and contains no message text",async()=>{
  const d1=new SqliteD1(),a=seed(d1),b=seed(d1,"2");
  const repo=new OutreachReplyShadowRepository(d1);
  assert.equal(await repo.available(a),true);
  assert.equal(await record(repo,a),true);
  assert.equal(await repo.available(a),false);
  assert.equal(await record(repo,a),false);
  assert.equal(await record(repo,b,{status:"unavailable"}),true);
  const stored=d1.query("SELECT * FROM outreach_reply_shadow_observations ORDER BY message_id").results;
  assert.equal(stored[0].raw_confidence,0);
  assert.equal(stored[1].raw_confidence,null);
  // Exact schema and values are an allowlist for privacy, rather than a
  // substring check for one possible address/domain.
  assert.deepEqual(stored.map(row=>({...row})),[
    {message_id:a.messageId,baseline_category:"other",model_category:"wants_guidelines",raw_confidence:0,
      status:"observed",comparison:"disagreement",observed_at:at},
    {message_id:b.messageId,baseline_category:"other",model_category:null,raw_confidence:null,
      status:"unavailable",comparison:"not_measured",observed_at:at},
  ]);
  assert.equal(d1.query("SELECT count(*) AS count FROM comms_hub_decision_records").results[0].count,0);
  const metrics=await repo.summary({from:"2026-12-15",to:"2026-12-17"});
  assert.deepEqual(metrics.counts,{observed:1,unavailable:1,invalid:0,agreement:0,disagreement:1});
  assert.equal(metrics.calibration,"not_established");
  assert.equal(metrics.actualOutcomes,false);
});

test("Late suppression and superseded turns prevent recording, suppression deletes prior observations",async()=>{
  const d1=new SqliteD1(),a=seed(d1),b=seed(d1,"2");
  const repo=new OutreachReplyShadowRepository(d1);
  assert.equal(await record(repo,a),true);
  d1.query(`INSERT INTO comms_hub_outreach_suppression(id,email,domain,reason,source,created_at,metadata_json)
    VALUES ('s1',?,'','opt_out','reply',?,'{}')`,[a.email,at]);
  assert.equal(await record(repo,a),false);
  assert.equal(await repo.available(a),false);
  d1.query(`INSERT INTO comms_hub_messages (id,conversation_id,direction,sender,recipients_json,subject,body_text,provider_message_id,received_at,created_at,metadata_json)
    VALUES ('later',?,'inbound',?,'[]','New','New turn','new-provider','2026-12-16T10:00:00.000Z',?,'{}')`,[b.conversationId,b.email,at]);
  assert.equal(await record(repo,b),false);
  assert.equal(d1.query("SELECT count(*) AS count FROM outreach_reply_shadow_observations").results[0].count,0);
});

test("Message deletion cascades, and 90-day janitor preview/apply agree",async()=>{
  const d1=new SqliteD1(),a=seed(d1),b=seed(d1,"2");
  const repo=new OutreachReplyShadowRepository(d1);
  assert.equal(await record(repo,a),true);
  d1.query("DELETE FROM comms_hub_messages WHERE id=?",[a.messageId]);
  assert.equal(d1.query("SELECT count(*) AS count FROM outreach_reply_shadow_observations").results[0].count,0);
  await record(repo,b,observed,"2026-08-01T00:00:00.000Z");
  const housekeeping=new CommsHousekeepingRepository(d1);
  const params={at,recordCutoff:"2026-09-01T00:00:00.000Z"};
  assert.equal((await housekeeping.previewDatabaseJanitor(params)).outreachReplyShadowDeleted,1);
  assert.equal((await housekeeping.runDatabaseJanitor(params)).outreachReplyShadowDeleted,1);
});

test("Isolated historical restore strips all experimental observations after count validation",async()=>{
  const source=new SqliteD1(),target=new SqliteD1(),a=seed(target);
  await record(new OutreachReplyShadowRepository(target),a);
  const client={queryDatabase(id,sql,params){return (id==="source"?source:target).query(sql,params).results;}};
  assert.equal(await clearRestoredOutreachReplyShadow(client,{source:"source",target:"target",targetHasTable:true}),1);
  assert.equal(target.query("SELECT count(*) AS count FROM outreach_reply_shadow_observations").results[0].count,0);
  await assert.rejects(clearRestoredOutreachReplyShadow(client,{source:"source",target:"source",targetHasTable:true}),/Separate isolated/);
  assert.equal(await clearRestoredOutreachReplyShadow(client,{source:"source",target:"target",targetHasTable:false}),0);
});

test("Default-disabled and independent flag require both ledger and shadow; authenticated metrics do not query disabled backend",async()=>{
  assert.equal(loadCommsHubConfig({}).outreachReplyShadowEnabled,false);
  const service=new OutreachAutomationService({context:{d1:{query:()=>assert.fail("disabled storage")},config:{}},
    aiRequest:async()=>assert.fail("disabled model")});
  await service.captureReplyShadow({target:{id:"t"},conversation:{},message:{id:"m"},baseline:"other"});
  const context={config:{suiteRole:"operator",outreachIntelligenceLedgerEnabled:true,outreachReplyShadowEnabled:false},
    d1:{query:()=>assert.fail("disabled storage")},auditService:{async record(){}}};
  context.metricsService=new CommsHubMetricsService({context});
  const app=express();app.use("/comms-hub",createCommsHubRouter({contextProvider:()=>context}));
  const result=await request(app).get("/comms-hub/intelligence/outreach-reply-shadow");
  assert.equal(result.status,200);
  assert.equal(result.body.observations.mode,"disabled");
  assert.equal(result.body.observations.counts,null);
  assert.equal(result.headers["cache-control"],"no-store");
});

test("Service capture uses current D1 eligibility; result remains an observation and is erased if its target is deleted",async()=>{
  const d1=new SqliteD1(),a=seed(d1);
  const route={providerId:"commsFreePrimary",model:"example/classifier:free",configured:true};
  const service=new OutreachAutomationService({
    context:{d1,config:{outreachIntelligenceLedgerEnabled:true,outreachReplyShadowEnabled:true}},
    shadowDiagnostics:()=>({configuredProviders:[route]}),
    aiRequest:async(_route,options)=>{
      await options.beforeProviderAttempt(route);
      return {providerId:route.providerId,model:route.model,content:'{"category":"redirect","confidence":0.9}'};
    },
  });
  assert.equal(await service.captureReplyShadow({target:{id:a.targetId},conversation:{},message:{id:a.messageId,body_text:"Ask our editor instead"},baseline:"other"}),undefined);
  assert.equal(d1.query("SELECT model_category FROM outreach_reply_shadow_observations").results[0].model_category,"redirect");
  assert.equal(d1.query("SELECT state FROM comms_hub_outreach_targets").results[0].state,"contacted");
  d1.query("DELETE FROM comms_hub_outreach_targets WHERE id=?",[a.targetId]);
  assert.equal(d1.query("SELECT count(*) AS count FROM outreach_reply_shadow_observations").results[0].count,0);
});
