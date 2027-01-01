import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { CommsOperationsRepository } from "../services/comms-hub/repositories/commsOperationsRepository.js";
import { CommsHubAuditService } from "../services/comms-hub/auditService.js";
import { sendReplyDraft } from "../services/comms-hub/replyDraftService.js";

const CELL = {serviceKey:"comms_hub",channel:"email"};
const AT = "2026-12-16T10:00:00.000Z";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  for (const name of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${name}.sql`,import.meta.url),"utf8"));
  }
  db.exec("UPDATE comms_hub_audit_forward_head SET started_at='2026-12-15T00:00:00.000Z'");
  const run = (sql,params=[])=>({success:true,results:db.prepare(sql).all(...params)});
  let aggregateFault, receiptFault, sends=0;
  const repository = new CommsOperationsRepository({async query(sql,params) {
    if (aggregateFault && sql.startsWith("SELECT COUNT(*) AS count,MAX(o.outcome_event_id)")) return aggregateFault;
    if (receiptFault && sql.startsWith("SELECT 1 AS released")) return receiptFault;
    return run(sql,params);
  }});
  const conversation = {id:"cnv_synthetic",channel:"email",status:"open",messages:[{id:"msg_synthetic",direction:"inbound",body_text:"A synthetic enquiry."}]};
  const draft = {id:"drf_synthetic",status:"draft",conversation_id:conversation.id,body_text:"A synthetic reply."};
  repository.getConversationOperations = async ()=>({operational_status:"open"});
  repository.recordAutonomyOutcome = async ()=>{};
  const context = {
    config:{intelligenceCircuitBreakerEnabled:true,intelligenceLedgerEnabled:true,intelligenceShadowEnabled:true},
    operationsRepository:repository,
    repository:{async getConversation(){return conversation;}},
    aiRepository:{async getDraft(){return draft;},async markDraftSent(){return {...draft,status:"sent"};}},
    replyDelivery:{async send(){sends+=1;return {response:{synthetic:true}};}},
  };
  const audit = new CommsHubAuditService({repository});
  context.auditService = audit;
  repository.getAutonomousDeliveryReceipt = async () => ({ id: "synthetic-receipt", completedAt: AT });
  const recordRelease = (incidentToken,reviewConfirmed)=>audit.record({
    actor:"synthetic-admin", role:"admin", action:"intelligence_breaker_released",
    objectType:"intelligence_breaker", objectId:"comms_hub/email", details:{incidentToken,reviewConfirmed},
  });
  const addHarm = (id,code)=>{
    run(`INSERT INTO comms_hub_decision_records(decision_id,service_key,channel,intent_code,action_class,decision_code,occurred_at)
      VALUES (?,'comms_hub','email','general_enquiry','autonomous','auto_sent',?)`,[id,AT]);
    run(`INSERT INTO comms_hub_outcome_events(outcome_event_id,decision_id,outcome_code,source_class,trust_level,occurred_at)
      VALUES (?,?,?,'operator','authoritative',?)`,[`ev-${id}`,id,code,AT]);
  };
  return {get:()=>repository.intelligenceCriticalHarm(CELL),addHarm,recordRelease, sends:()=>sends,
    dispatch:()=>sendReplyDraft({context,draftId:draft.id,autonomous:true,scheduledDelivery:true,inboundMessageId:"msg_synthetic",autonomousAudit:{policyKey:"full-email-low-risk"}}),
    faultAggregate(result){aggregateFault=result;},faultReceipt(result){receiptFault=result;}};
}

test("malformed critical aggregates never become zero at actual dispatch",async t=>{
  const f=fixture(t);
  const zero={count:0,last_id:null,critical:null};
  for(const malformed of [[{...zero,count:false}],[{...zero,count:""}],[zero,zero],[{...zero,critical:"privacy_incident"}]]) {
    f.faultAggregate({success:true,results:malformed});
    assert.deepEqual((await f.dispatch()).breaker,{reason:"evidence_unavailable",tier:"T0",freeze:false});
    assert.deepEqual(await f.get(),{available:false});
  }
  assert.equal(f.sends(),0);
  f.faultAggregate(null);
  assert.deepEqual(await f.get(),{available:true,critical:null,incidentToken:null,criticalCount:0,releaseRecorded:false});
  await f.dispatch();
  assert.equal(f.sends(),1);
});

test("release requires an exact true review and a valid read; new harm never inherits a release",async t=>{
  const f=fixture(t);
  f.addHarm("incident-1","privacy_incident");
  const initial=await f.get();
  assert.equal(initial.critical,"privacy_incident");
  const initialHold={reason:"critical_guardrail_breach",tier:"T0",freeze:true};
  assert.deepEqual((await f.dispatch()).breaker,initialHold);
  f.faultReceipt({success:true,results:[{released:false}]});
  assert.deepEqual((await f.dispatch()).breaker,{reason:"evidence_unavailable",tier:"T0",freeze:false});
  f.faultReceipt(null);
  await f.recordRelease(initial.incidentToken,false);
  await f.recordRelease(initial.incidentToken,"true");
  assert.deepEqual((await f.dispatch()).breaker,initialHold);
  assert.equal(f.sends(),0);

  await f.recordRelease(initial.incidentToken,true);
  assert.deepEqual(await f.get(),{...initial,critical:null,releaseRecorded:true});
  await f.dispatch();
  assert.equal(f.sends(),1);
  f.addHarm("incident-2","policy_breach");
  assert.notEqual((await f.get()).incidentToken,initial.incidentToken);
  assert.deepEqual((await f.dispatch()).breaker,initialHold);
  assert.equal(f.sends(),1);
});
