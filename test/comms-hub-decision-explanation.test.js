import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { stableId } from "../services/comms-hub/domain/ids.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";
import { readDecisionExplanation } from "../services/comms-hub/intelligence/decisionExplanation.js";

const stamp = "2026-12-16T09:00:00.000Z";
const conversationId = stableId("cnv","source");
const decisionId = stableId("dec","source");
const other = stableId("cnv","unrelated");
const path = `/comms-hub/intelligence/conversations/${conversationId}/decisions/${decisionId}/explanation`;

test("Exact explanation reads only a live unambiguous same-conversation action and omits unknown provenance",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  for(const version of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${version}.sql`,import.meta.url),"utf8"));
  }
  const query=(text,params=[])=>({success:true,results:db.prepare(text).all(...params)});
  query("INSERT INTO comms_hub_contacts(id,created_at,updated_at) VALUES ('contact-private',?,?)",[stamp,stamp]);
  const addConversation=id=>query(`INSERT INTO comms_hub_conversations
    (id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
    VALUES (?,'email','one.com','conversation','open','contact-private','private subject',?,?,?,?,'{}')`,[id,id,stamp,stamp,stamp]);
  addConversation(conversationId);addConversation(other);
  query(`INSERT INTO comms_hub_decision_records(decision_id,service_key,channel,intent_code,action_class,decision_code,
    occurred_at,risk_band,confidence_band,policy_version,parameter_version)
    VALUES (?,'comms_hub','email','general_enquiry','autonomous','auto_sent',?,'low','high','smart-response/v3','intelligence-parameters/v1')`,
    [decisionId,stamp]);
  query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_conversation',?,?),(?,'source_action','do-not-expose-action',?)",
    [decisionId,conversationId,stamp,decisionId,stamp]);
  const context={config:{intelligenceLedgerEnabled:true},d1:{query}};
  assert.equal((await readDecisionExplanation(context,{conversationId:other,decisionId})).state,"not_found");
  const result=await readDecisionExplanation(context,{conversationId,decisionId});
  assert.equal(result.state,"observed");assert.equal(result.explanation.reason,"auto_sent");
  assert.equal(result.explanation.policyVersion,"smart-response/v3");
  assert.equal(result.explanation.features.intent,"general_enquiry");
  assert.equal(result.explanation.attribution,"missing");
  assert.equal(result.explanation.correctionCount,0);
  for(const key of ["alternativesConsidered","gatesPassed","lessonsApplied","reviewerVerdict"]) assert.equal(result.explanation[key],null);
  assert.doesNotMatch(JSON.stringify(result),/do-not-expose-action|one.com|contact-private|private subject/);
  query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_conversation',?,?)",[decisionId,other,stamp]);
  assert.equal((await readDecisionExplanation(context,{conversationId,decisionId})).state,"not_found");
  query("DELETE FROM comms_hub_decision_subject_links WHERE subject_type='comms_conversation' AND subject_ref=?",[other]);
  query("DELETE FROM comms_hub_decision_subject_links WHERE subject_type='source_action'");
  assert.equal((await readDecisionExplanation(context,{conversationId,decisionId})).state,"not_found");
});

test("Explanation route is role-gated, exact, no-store, and fails closed when a receipt is missing",async()=>{
  const audit=[];
  const context={config:{suiteRole:"operator"},auditService:{async record(entry){audit.push(entry);}},
    d1:{query(){assert.fail("Ledger disabled");}}};
  const app=express();app.use("/comms-hub",createCommsHubRouter({contextProvider:()=>context}));
  assert.equal((await request(app).get(path)).status,403);
  context.config.suiteRole="reviewer";
  assert.equal((await request(app).get(path).query({raw:true})).status,400);
  const disabled=await request(app).get(path);
  assert.deepEqual(disabled.body,{ok:true,state:"disabled",explanation:null});
  assert.equal(disabled.headers["cache-control"],"no-store");
  context.config.intelligenceLedgerEnabled=true;
  context.d1.query=async()=>({results:[]});
  assert.equal((await request(app).get(path)).body.state,"unavailable");
  context.d1.query=async()=>({success:true,results:[]});
  assert.equal((await request(app).get(path)).status,404);
  assert.deepEqual(audit.filter(x=>x.action==="intelligence_decision_explanation_read").map(x=>x.details.state),
    ["disabled","unavailable","not_found"]);
});
