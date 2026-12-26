import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { evaluateCompetenceControl,readCompetenceControl,checkCompetenceDeliveryGate,validCompetenceCell } from "../services/comms-hub/intelligence/competenceControl.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
const cell={channel:"email",intent:"general_enquiry",risk:"low",policyVersion:"smart-response/v3"};
const sample=(period,outcome="resolved",corrected=0,extra={})=>({period,status:"observed",outcome,corrected,...extra});
const assess=rows=>evaluateCompetenceControl({available:true,rows,truncated:false,immediateHarm:0});

test("Missing, truncated, pending and unlabelled observations cannot establish competence",()=>{
  assert.equal(evaluateCompetenceControl({}).reason,"competence_evidence_unavailable");
  assert.equal(evaluateCompetenceControl({available:true,rows:[],truncated:true,immediateHarm:0}).tier,"T0");
  const result=assess([{...sample("recent"),status:"pending"},{...sample("recent"),status:"expired_no_signal"}]);
  assert.equal(result.tier,"T1");
  assert.equal(result.recent.labelled,0);
  assert.equal(result.recent.harmRate,null);
  assert.equal(result.hold,true);
});

test("Credible recent harm immediately demotes before sufficient samples or attribution",()=>{
  const result=evaluateCompetenceControl({available:true,rows:[],truncated:false,immediateHarm:1});
  assert.equal(result.tier,"T0");
  assert.equal(result.reason,"recent_trusted_harm");
  assert.equal(result.hold,true);
});

test("Statistically separated harm and measured override ceiling demote the affected cell",()=>{
  const reference=Array.from({length:100},()=>sample("reference"));
  const recent=Array.from({length:100},(_,i)=>sample("recent",i<30?"complaint":"resolved"));
  assert.equal(assess([...reference,...recent]).reason,"statistical_control_breach");
  const corrected=Array.from({length:100},(_,i)=>sample("recent","resolved",i<8?1:0));
  assert.equal(assess([...reference,...corrected]).reason,"statistical_control_breach");
  const notYetAttributed=Array.from({length:100},(_,i)=>sample("recent",null,i<8?1:0,{status:"expired_no_signal"}));
  const independentOverrides=assess([...reference,...notYetAttributed]);
  assert.equal(independentOverrides.recent.labelled,0);
  assert.equal(independentOverrides.recent.overrides,8);
  assert.equal(independentOverrides.reason,"statistical_control_breach");
});

test("Independent holdout calibration drift demotes; good evidence never grants promotion",()=>{
  const reference=Array.from({length:250},(_,i)=>sample("reference",i<10?"complaint":"resolved"));
  const recent=Array.from({length:250},(_,i)=>sample("recent",i<10?"complaint":"resolved",0,{
    partition:"holdout",score:0,adjudicated:i<10?"complaint":"resolved",
  }));
  const drift=assess([...reference,...recent]);
  assert.equal(drift.reason,"calibration_drift");
  assert.ok(drift.calibration.expectedCalibrationError>0.1);
  const clean=assess([...reference,...recent.map(row=>({...row,score:row.outcome==="resolved"?1:0}))]);
  assert.equal(clean.state,"within_control_limits");
  assert.equal(clean.promotionEligible,false);
  assert.equal(clean.tier,null);
  assert.equal(clean.hold,false);
});

test("Gate is default-disabled and requires all existing restrictive evidence flags",async()=>{
  assert.equal(loadCommsHubConfig({}).intelligenceCompetenceGateEnabled,false);
  assert.equal(validCompetenceCell({...cell,intent:"unknown"}),false);
  const alerts=new Set();
  const context={config:{},d1:{query:()=>assert.fail("no disabled query")},notificationService:{async create(x){alerts.add(x.idempotencySeed);}}};
  assert.equal(await checkCompetenceDeliveryGate(context,cell),null);
  context.config.intelligenceCompetenceGateEnabled=true;
  for(let i=0;i<2;i++) assert.equal((await checkCompetenceDeliveryGate(context,cell)).tier,"T0");
  assert.equal(alerts.size,1);
});

test("D1 current-cell evidence collapses repeated contact, excludes proxy, wrong version and deleted links, and detects immediate harm",async()=>{
  const db=new DatabaseSync(":memory:");
  for(const version of COMMS_HUB_REQUIRED_MIGRATIONS) db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${version}.sql`,import.meta.url),"utf8"));
  const query=(sql,params=[])=>({results:db.prepare(validateStatement({ sql, params: params }).sql).all(...params)});
  const add=(id,contact,outcome,{policy=cell.policyVersion,trust="authoritative",eventAt="2026-11-22T09:00:00.000Z",dueAt="2026-12-05T09:00:00.000Z"}={})=>{
    query(`INSERT INTO comms_hub_decision_records(decision_id,service_key,channel,intent_code,action_class,decision_code,risk_band,confidence_band,policy_version,confidence_score,occurred_at)
      VALUES (?,'comms_hub','email','general_enquiry','autonomous','auto_sent','low','high',?,0.9,'2026-11-21T09:00:00.000Z')`,[id,policy]);
    query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_contact',?,'2026-11-21T09:00:00.000Z')",[id,contact]);
    query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'source_action',?,'2026-11-21T09:00:00.000Z')",[id,`source-${id}`]);
    query("INSERT INTO comms_hub_attribution_projection VALUES (?,'observed','2026-12-05T09:00:00.000Z','2026-11-22T09:00:00.000Z')",[id]);
    query("INSERT INTO comms_hub_outcome_events VALUES (?,?,?,'operator',?,?)",[`event-${id}`,id,outcome,trust,eventAt]);
  };
  add("a","contact-0","resolved");
  add("b","contact-0","complaint");
  add("c","proxy","complaint",{trust:"proxy"});
  add("d","wrong-version","complaint",{policy:"smart-response/v1",eventAt:"2026-12-10T08:00:00.000Z"});
  add("e","erased","complaint",{eventAt:"2026-12-10T08:00:00.000Z"});
  query("DELETE FROM comms_hub_decision_subject_links WHERE decision_id='e'");
  const now=new Date("2026-12-16T09:00:00.000Z");
  let result=await readCompetenceControl({query},cell,now);
  assert.equal(result.recent.observations,2);
  assert.equal(result.recent.labelled,1);
  assert.equal(result.recent.harms,1);
  assert.equal(result.immediateHarm,0);
  add("late-resolution","late","resolved",{eventAt:"2026-12-09T09:00:00.000Z"});
  add("future-resolution","future","resolved",{eventAt:"2026-12-18T09:00:00.000Z",dueAt:"2026-12-20T09:00:00.000Z"});
  add("early-resolution","early","resolved",{eventAt:"2026-11-20T09:00:00.000Z"});
  add("ambiguous-resolution","ambiguous-1","resolved");
  query("INSERT INTO comms_hub_decision_subject_links VALUES ('ambiguous-resolution','comms_contact','ambiguous-2','2026-11-21T09:00:00.000Z')");
  add("late-grace","valid","resolved",{eventAt:"2026-12-05T09:00:00.000Z"});
  query("INSERT INTO comms_hub_operator_corrections VALUES ('future-correction','late-grace','factual','edited','reviewer','2026-12-18T09:00:00.000Z')");
  query("INSERT INTO comms_hub_operator_corrections VALUES ('predecision-correction','late-grace','factual','edited','reviewer','2026-11-20T09:00:00.000Z')");
  result=await readCompetenceControl({query},cell,now);
  assert.equal(result.recent.observations,6);
  assert.equal(result.recent.labelled,2);
  assert.equal(result.recent.harms,1);
  assert.equal(result.recent.overrides,0);
  assert.equal(result.immediateHarm,0);
  add("f","new-harm","complaint",{eventAt:"2026-12-10T08:00:00.000Z"});
  result=await readCompetenceControl({query},cell,now);
  assert.equal(result.immediateHarm,1);
  assert.equal(result.reason,"recent_trusted_harm");
  db.close();
});

test("Exact-cell status endpoint requires reviewer/admin and never queries disabled evidence",async()=>{
  const context={config:{suiteRole:"operator",intelligenceCompetenceGateEnabled:false},
    d1:{query(){assert.fail("disabled status must not query D1");}},auditService:{async record(){}}};
  const app=express();
  app.use("/comms-hub",createCommsHubRouter({contextProvider:()=>context}));
  const path="/comms-hub/intelligence/competence-control/email";
  const query={intent:cell.intent,risk:cell.risk,policyVersion:cell.policyVersion};
  assert.equal((await request(app).get(path).query(query)).status,403);
  context.config.suiteRole="reviewer";
  assert.equal((await request(app).get(path).query({...query,intent:"unknown"})).status,400);
  const disabled=await request(app).get(path).query(query);
  assert.equal(disabled.status,200);
  assert.equal(disabled.headers["cache-control"],"no-store");
  assert.deepEqual(disabled.body,{ok:true,enabled:false});
});
