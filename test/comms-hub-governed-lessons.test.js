import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { stableId } from "../services/comms-hub/domain/ids.js";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { CommsOperationsRepository } from "../services/comms-hub/repositories/commsOperationsRepository.js";
import { overlayGovernedLessonDispositions } from "../services/comms-hub/intelligence/governedLessons.js";
import { CommsHubHousekeepingService } from "../services/comms-hub/housekeepingService.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";

const past = "2026-12-01T00:00:00.000Z", at = "2026-12-16T00:00:00.000Z";
class Fixture {
  constructor(lastMigration = null) {
    this.db = new DatabaseSync(":memory:");
    for (const name of COMMS_HUB_REQUIRED_MIGRATIONS) {
      this.db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${name}.sql`,import.meta.url),"utf8"));
      if (name === lastMigration) break;
    }
    this.repo = new CommsOperationsRepository(this);
  }
  query(sql,params=[]) {return {success:true,results:this.db.prepare(validateStatement({ sql, params: params }).sql).all(...params)};}
  batch(items) {
    this.db.exec("BEGIN");
    try {const results=items.map(({sql,params})=>this.query(sql,params));this.db.exec("COMMIT");return results;}
    catch(error){this.db.exec("ROLLBACK");throw error;}
  }
  correct(index, {contact = `contact-${index}-a`, channel="email", service="comms_hub", category="tone",
    action="autonomous", source=true, linked=true, correction=true, timestamp=past}={}) {
    const id=stableId("dec", index);
    this.query(`INSERT INTO comms_hub_decision_records(decision_id,service_key,channel,intent_code,action_class,decision_code,occurred_at)
      VALUES (?,?,?,'general_enquiry',?,'auto_sent',?)`,[id,service,channel,action,timestamp]);
    if(linked) this.query(`INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_contact',?,?)`,[id,contact,timestamp]);
    if(source) this.query(`INSERT INTO comms_hub_decision_subject_links VALUES (?,'source_action',?,?)`,[id,`source-${index}`,timestamp]);
    if(correction) this.query(`INSERT INTO comms_hub_operator_corrections VALUES (?, ?, ?, 'edited','operator',?)`,[stableId("cor",index),id,category,timestamp]);
    return id;
  }
  seed() { for(let i=0;i<5;i++) this.correct(i); }
  async sync(time=at) {return this.repo.syncIntelligenceLessons({at:time});}
  async list(time=at) {return this.repo.listIntelligenceLessons({at:time});}
}

test("only five distinct training contacts with live operator corrections create a bounded durable lesson", async t => {
  const f=new Fixture();t.after(()=>f.db.close());
  for(let i=0;i<4;i++) f.correct(i);
  for(let i=10;i<30;i++) f.correct(i,{contact:"contact-0-a"});
  f.correct(40,{contact:"permanent-holdout-0"});
  f.correct(41,{service:"outreach"});
  f.correct(42,{action:"held"});
  f.correct(43,{source:false});
  f.correct(44,{linked:false});
  const ambiguous=f.correct(46);
  f.query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_contact','z-permanent-holdout-0',?)",[ambiguous,past]);
  const poisoned=f.correct(45,{correction:false});
  f.query("INSERT INTO comms_hub_outcome_events VALUES (?,?,?,'recipient','untrusted',?)",["out-poison",poisoned,"resolved",past]);
  assert.equal((await f.sync()).changed,0);
  f.correct(4);
  assert.equal((await f.sync()).changed,1);
  assert.equal((await f.sync()).changed,0);
  const list=await f.list();
  assert.equal(list.active,0);
  assert.equal(list.total,1);
  const lesson=list.lessons[0];
  assert.equal(lesson.supportCount,5);
  assert.equal(lesson.status,"candidate");
  assert.equal(lesson.active,false);
  assert.equal(lesson.promotionEligible,false);
  assert.equal(lesson.effectSize,null);
  const detail=await f.repo.inspectIntelligenceLesson({lessonId:lesson.id,at});
  assert.equal(detail.evidence.length,5);
  assert.ok(detail.evidence.every(row=>Object.keys(row).sort().join(",")==="correction_id,decision_id"));
  assert.doesNotMatch(JSON.stringify(detail),/contact-|source-|holdout|poison/);
  const stored=f.query("SELECT * FROM comms_hub_intelligence_lessons").results[0];
  assert.doesNotMatch(JSON.stringify(stored),/contact-|source-|decision_id|correction_id|statement|support_count/);
  assert.throws(()=>f.query("UPDATE comms_hub_intelligence_lessons SET state='active'"));
});

test("subject deletion immediately withholds evidence and sync retires stale lessons permanently",async t=>{
  const f=new Fixture();t.after(()=>f.db.close());f.seed();await f.sync();
  const {id}= (await f.list()).lessons[0];
  f.query("DELETE FROM comms_hub_decision_subject_links WHERE subject_ref='contact-0-a'");
  let lesson=await f.repo.inspectIntelligenceLesson({lessonId:id,at});
  assert.equal(lesson.status,"insufficient_evidence");
  assert.equal(lesson.supportCount,null);
  assert.equal(lesson.evidence,undefined);
  assert.equal((await f.sync()).changed,1);
  f.correct(5);await f.sync();
  lesson=await f.repo.inspectIntelligenceLesson({lessonId:id,at});
  assert.equal(lesson.status,"retired");
  assert.equal(lesson.active,false);
});

test("unverified evidence cannot retire a candidate and a concurrent erase cannot expose residual evidence",async t=>{
  const f=new Fixture();t.after(()=>f.db.close());f.seed();await f.sync();
  const {id}=(await f.list()).lessons[0];
  const query=f.query.bind(f);
  f.query=(sql,params)=>{
    if (sql.includes("HAVING COUNT(DISTINCT")) return {success:true};
    return query(sql,params);
  };
  await assert.rejects(f.sync(),/evidence unavailable/i);
  assert.equal(query("SELECT state FROM comms_hub_intelligence_lessons").results[0].state,"candidate");
  f.query=(sql,params)=>{
    const result=query(sql,params);
    if (sql.includes("HAVING COUNT(DISTINCT")) result.results[0].support_count=4;
    return result;
  };
  await assert.rejects(f.sync(),{code:"intelligence_lesson_evidence_unavailable"});
  assert.equal(query("SELECT state FROM comms_hub_intelligence_lessons").results[0].state,"candidate");
  f.query=(sql,params)=>sql==="SELECT * FROM comms_hub_intelligence_lessons" ? {success:true} : query(sql,params);
  await assert.rejects(f.sync(),{code:"intelligence_lesson_records_unavailable"});
  assert.equal(query("SELECT state FROM comms_hub_intelligence_lessons").results[0].state,"candidate");
  f.query=(sql,params)=>{
    if(sql.includes("WITH ranked")) query("DELETE FROM comms_hub_decision_subject_links WHERE subject_ref='contact-0-a'");
    return query(sql,params);
  };
  const lesson=await f.repo.inspectIntelligenceLesson({lessonId:id,at});
  assert.equal(lesson.status,"insufficient_evidence");
  assert.equal(lesson.supportCount,null);
  assert.equal(lesson.evidence,undefined);
});

test("expired corrections no longer support a candidate, and deleted state cannot be recreated",async t=>{
  const f=new Fixture();t.after(()=>f.db.close());f.seed();await f.sync();
  const {id}= (await f.list()).lessons[0];
  assert.equal((await f.list("2027-04-01T00:00:00.000Z")).lessons[0].status,"insufficient_evidence");
  assert.equal((await f.repo.retireIntelligenceLesson({lessonId:id,disposition:"deleted",at})).changed,true);
  assert.equal((await f.repo.retireIntelligenceLesson({lessonId:id,disposition:"deleted",at})).changed,false);
  assert.equal(await f.repo.retireIntelligenceLesson({lessonId:id,disposition:"retired",at}),null);
  assert.equal((await f.sync()).changed,0);
  assert.equal((await f.list()).total,0);
  assert.equal(await f.repo.inspectIntelligenceLesson({lessonId:id,at}),null);
});

test("restore reapplies a live deleted lesson to old and new isolated snapshots",async t=>{
  const live=new Fixture(),old=new Fixture("0036_intelligence_confidence_score"),newer=new Fixture();
  t.after(()=>{live.db.close();old.db.close();newer.db.close();});
  live.seed();newer.seed();await live.sync();await newer.sync();
  const {id}= (await live.list()).lessons[0];
  await live.repo.retireIntelligenceLesson({lessonId:id,disposition:"deleted",at});
  const dbs={source:live,old,newer};
  const client={async queryDatabase(key,sql,params=[]){
    const target=dbs[key];
    if(sql.includes("CREATE TABLE IF NOT EXISTS")) {target.db.exec(sql);return [];}
    return target.query(sql,params).results;
  }};
  assert.equal(await overlayGovernedLessonDispositions(client,{source:"source",target:"old",targetHasTable:false}),1);
  assert.equal(await overlayGovernedLessonDispositions(client,{source:"source",target:"newer",targetHasTable:true}),1);
  assert.equal(old.query("SELECT state FROM comms_hub_intelligence_lessons WHERE lesson_id=?",[id]).results[0].state,"deleted");
  assert.equal((await newer.list()).total,0);
  await assert.rejects(overlayGovernedLessonDispositions(client,{source:"source",target:"source",targetHasTable:true}),/separate restore/);
});

test("lesson endpoints are default-disabled, permission-bound, and support audited admin retirement while paused",async t=>{
  const f=new Fixture();t.after(()=>f.db.close());
  const now=new Date().toISOString();
  for(let i=0;i<5;i++)f.correct(i,{timestamp:new Date(Date.parse(now)-86400000).toISOString()});
  await f.sync(now);
  const {id}=(await f.list(now)).lessons[0];
  const audit=[];
  const context={config:{suiteRole:"reviewer",intelligenceLedgerEnabled:true,intelligenceShadowEnabled:true},
    operationsRepository:f.repo,auditService:{async record(event){audit.push(event);}}};
  const app=express();app.use(express.json());app.use("/comms-hub",createCommsHubRouter({contextProvider:()=>context}));
  const path="/comms-hub/intelligence/lessons";
  let response=await request(app).get(path);
  assert.equal(response.status,200);assert.equal(response.body.lessons.length,1);
  assert.equal((await request(app).get(`${path}/${id}`)).body.lesson.evidence.length,5);
  assert.equal((await request(app).post(`${path}/${id}/disposition`).send({disposition:"deleted"})).status,403);
  context.config.suiteRole="read_only";
  assert.equal((await request(app).get(path)).status,403);
  context.config.suiteRole="admin";
  context.config.intelligenceShadowEnabled=false;
  assert.equal((await request(app).get(path)).body.enabled,false);
  assert.equal((await request(app).post(`${path}/${id}/disposition`).send({disposition:"active"})).status,400);
  response=await request(app).post(`${path}/${id}/disposition`).send({disposition:"retired"});
  assert.equal(response.status,200);assert.equal(response.body.lesson.status,"retired");
  const dispositions = audit.filter(event=>event.action.startsWith("intelligence_lesson_")).map(event=>event.action);
  assert.deepEqual(dispositions,["intelligence_lesson_disposition_requested","intelligence_lesson_disposition_recorded"]);
  assert.ok(audit.some(event=>event.action==="api_mutation"));
});

test("housekeeping reconciles new evidence even on a reused weekly report without a new scheduler",async()=>{
  const calls=[];
  const repo={async syncIntelligenceLessons(){calls.push("sync");return {changed:1,scopeCount:1};},
    async latestIntelligenceReflection(){return {week_key:"2026-W50",report_id:stableId("rfl","2026-W50")};}};
  const service=new CommsHubHousekeepingService({context:{config:{intelligenceLedgerEnabled:true,intelligenceShadowEnabled:true},
    operationsRepository:repo,auditService:{async record(){calls.push("audit");}}}});
  const result=await service.runIntelligenceReflection({at:new Date("2026-12-16T06:00:00.000Z")});
  assert.equal(result.reused,true);assert.deepEqual(calls,["sync","audit"]);
});
