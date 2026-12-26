import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { log } from "../logger.js";
import { delegatedIdentitySignature } from "../services/comms-hub/domain/rbac.js";
import { readOutreachReplyAttribution } from "../services/outreach/intelligence/replyAttribution.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";

const now = new Date("2026-12-16T12:00:00Z");
const day = hour => `2026-12-08T${hour}:00:00.000Z`;
const digest = "f".repeat(64);
const config = { outreachIntelligenceLedgerEnabled: true, outreachIntelligenceReplyAttributionEnabled: true };
const fixture = () => {
  const db = new DatabaseSync(":memory:");
  for (const version of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${version}.sql`, import.meta.url), "utf8"));
  }
  const query = (sql, params = []) => ({ results: db.prepare(validateStatement({ sql, params: params }).sql).all(...params) });
  return { db, query, read: () => readOutreachReplyAttribution({ config, d1: { query } }, { now }) };
};

test("Controlled pitch attribution requires signed inbound and exact immutable revision", async () => {
  const { db, query, read } = fixture();
  const empty = await read();
  assert.deepEqual(Object.values(empty.scopes).map(x => x.state), ["no_retained_evidence","no_retained_evidence","no_retained_evidence"]);
  const audit = (id, campaign) => query(`INSERT INTO book_feature_audit(id,entity_type,entity_id,action,actor,evidence_json,created_at)
    VALUES (?,'outbox',?,'handoff_admitted','reviewer',?,?)`, [`audit-${id}`,id,JSON.stringify({runKey:`run-${id}`,version:4,campaign}),day("09")]);
  query(`INSERT INTO book_feature_campaigns(id,iso_week,ebook_id,title,author,canonical_url,cover_url,manuscript_key,state,created_at,updated_at)
    VALUES ('campaign','2026-W50',1,'fixture','fixture','https://example.test','cover','key','selected',?,?)`, [day("08"),day("08")]);
  query("INSERT INTO book_feature_organisations(id,canonical_name,identity_status,updated_at) VALUES ('org','fixture','verified',?)",[day("08")]);
  query(`INSERT INTO book_feature_opportunities(id,campaign_id,organisation_id,state,created_at,updated_at)
    VALUES ('op','campaign','org','queued',?,?)`,[day("08"),day("08")]);
  query(`INSERT INTO book_feature_contacts(id,organisation_id,email,normalised_email,role,recipient_type,source_url,validation_provider,
      eligibility_status,assessment_key,validation_result,validated_at,validation_expires_at,created_at,updated_at)
    VALUES ('contact','org','one@example.test','one@example.test','editor','role_address','https://example.test','fixture',
      'eligible','key','valid',?,?,?,?)`,[day("08"),day("20"),day("08"),day("08")]);
  const pitch = (id, n, key) => {
    query(`INSERT INTO book_feature_pitch_versions(id,opportunity_id,version,subject,body_key,content_sha256,prompt_version,model_route,created_at)
      VALUES (?,'op',?,'subject',?,?,'v1','fixture',?)`,[id,n,key,digest,day("08")]);
    query(`INSERT INTO book_feature_qa_reviews(id,pitch_version_id,rubric_version,passed,score,gates_json,reasons_json,reviewer_route,created_at)
      VALUES (?,?,'qa-v1',1,999-900,'{}','[]','fixture',?)`,[`qa-${id}`,id,day("08")]);
  };
  pitch("older",1,"immutable-key"); pitch("newer",2,"different-key");
  const out = (id, provider) => {
    query(`INSERT INTO book_feature_outbox(id,opportunity_id,contact_id,idempotency_key,status,provider_message_id,not_before,expires_at,qa_version,
      created_at,updated_at,accepted_at,run_key,configuration_version,subject,body_key)
      VALUES (?,'op','contact',?,'accepted',?,?,?,'qa-v1',?,?,?,?,4,'subject','immutable-key')`,[id,id,provider,day("08"),day("20"),day("08"),day("10"),day("10"),`run-${id}`]);
    audit(id);
  };
  out("book","book-provider-id");
  const evidence = `outreach/book-feature/inbound/${digest}.json`;
  const inbound = (id, marker, received = day("11")) => query(`INSERT INTO outreach_inbound_events
    (id,provider_event_id,provider_message_id,opportunity_id,contact_id,category,authenticated,body_evidence_key,occurred_at,processed_at)
    VALUES (?,?,'book-provider-id','op','contact','positive',1,?,?,?)`,[id,id,marker,received,day("12")]);
  inbound("signed",evidence); inbound("mailbox",null); inbound("too-early",evidence,day("09"));
  assert.deepEqual((await read()).scopes.bookFeatureControlledPitch,{state:"observed",events:3,matched:1});
  out("duplicate","book-provider-id");
  assert.deepEqual((await read()).scopes.bookFeatureControlledPitch,{state:"no_exact_attribution",events:3,matched:0});
  query(`INSERT INTO guest_article_controlled_outbox (id,run_key,opportunity_key,intended_email,official_domain,delivery_recipient,subject,body_key,
    content_sha256,qa_score,qa_version,configuration_version,source_url,validation_expires_at,status,provider_message_id,accepted_at,created_at,updated_at,expires_at)
    VALUES ('guest','run-guest','op-key','editor@example.test','example.test','control@example.net','s',?,?,
      10,'guest-article-pitch-qa-v1',4,'https://example.test',?,'accepted','guest-provider',?,?,?,?)`,
  [`outreach/guest-article/pitches/guest/${digest}.json`,digest,day("20"),day("10"),day("08"),day("10"),day("20")]);
  audit("guest","guest_article");
  for (const [id, kind] of [["reply","positive"],["receipt","delivered"]]) {
    query("INSERT INTO guest_article_controlled_events VALUES (?,'guest',?,?)",[id,kind,day("11")]);
  }
  const result=await read();
  assert.deepEqual(result.scopes.guestArticleControlledPitch,{state:"observed",events:1,matched:1});
  assert.doesNotMatch(JSON.stringify(result),/example\.test|guest-provider|immutable-key/);
  db.close();
});

test("Follow-up tracks the existing exact send revision, not a References fallback or a foreign sender", async () => {
  const { db,query,read }=fixture();
  query("INSERT INTO comms_hub_contacts(id,primary_email,created_at,updated_at) VALUES ('p','one@example.test',?,?)",[day("08"),day("08")]);
  query(`INSERT INTO comms_hub_conversations(id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
    VALUES ('c','email','one.com','outreach_guest_article','open','p','fixture','source',?,?,?,'{}')`,[day("08"),day("08"),day("08")]);
  query(`INSERT INTO comms_hub_outreach_targets(id,email,domain,conversation_id,created_at,updated_at)
    VALUES ('t','one@example.test','example.test','c',?,?)`,[day("08"),day("08")]);
  query(`INSERT INTO comms_hub_channel_outbound_actions(id,idempotency_key,conversation_id,channel,action_type,request_sha256,status,provider_message_id,created_at,updated_at)
    VALUES ('a','outreach-followup-send:t:1','c','email','reply',?,'complete','sent-provider',?,?)`,[digest,day("09"),day("10")]);
  const insert = (id,direction,sender,pid,at,meta) => query(`INSERT INTO comms_hub_messages(id,conversation_id,direction,sender,recipients_json,
    subject,body_text,provider_message_id,received_at,created_at,metadata_json) VALUES (?,'c',?,?,'[]','fixture','fixture',?,?,?,?)`,
  [id,direction,sender,pid,at,at,JSON.stringify(meta)]);
  insert("out","outbound","","sent-provider",day("10"),{});
  insert("exact","inbound","one@example.test","exact-in",day("11"),{inReplyTo:"sent-provider",rawSha256:digest});
  insert("references","inbound","one@example.test","loose-in",day("11"),{references:["sent-provider"],rawSha256:digest});
  insert("foreign","inbound","other@example.test","foreign-in",day("11"),{inReplyTo:"sent-provider",rawSha256:digest});
  assert.deepEqual((await read()).scopes.guestArticleFollowUp,{state:"observed",events:3,matched:1});
  query(`INSERT INTO comms_hub_intelligence_subject_tombstones VALUES ('comms_contact','p',?)`,[day("12")]);
  assert.deepEqual((await read()).scopes.guestArticleFollowUp,{state:"no_exact_attribution",events:3,matched:0});
  db.close();
});

test("Unavailable scopes log only a fixed reason and scope, distinct from a genuinely empty period", async (t) => {
  const warnings = [];
  t.mock.method(log, "warn", (...args) => warnings.push(args));
  const d1 = { query(sql) {
    if (sql.includes("FROM outreach_inbound_events")) throw new Error("private provider detail or SQL");
    if (sql.includes("FROM guest_article_controlled_events")) return { results: [{ events: 2001, matched: 0 }] };
    return { results: [{ events: 0, matched: 0 }] };
  } };
  const result = await readOutreachReplyAttribution({ config, d1 }, { now });
  assert.deepEqual(result.scopes.bookFeatureControlledPitch, { state: "unavailable", events: null, matched: null });
  assert.deepEqual(result.scopes.guestArticleControlledPitch, { state: "unavailable", events: null, matched: null });
  assert.deepEqual(result.scopes.guestArticleFollowUp, { state: "no_retained_evidence", events: 0, matched: null });
  assert.deepEqual(warnings, [
    [{ scope: "bookFeatureControlledPitch", failureClass: "query_failed" }, "outreach.reply_attribution.scope_unavailable"],
    [{ scope: "guestArticleControlledPitch", failureClass: "event_limit_exceeded" }, "outreach.reply_attribution.scope_unavailable"],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private provider detail|query_failed/);
});

test("Reviewer route is default-off, no-store, fixed-window and state-audited", async () => {
  assert.equal(loadCommsHubConfig({}).outreachIntelligenceReplyAttributionEnabled,false);
  const entries=[];
  const context={config:{suiteRole:"operator"},d1:{query(){assert.fail("disabled read");}},auditService:{async record(e){entries.push(e);}}};
  const app=express();
  app.use("/comms-hub",createCommsHubRouter({contextProvider:()=>context}));
  const path="/comms-hub/intelligence/outreach-reply-attribution";
  assert.equal((await request(app).get(path)).statusCode,403);
  assert.equal((await request(app).get(path).set("x-comms-hub-role", "reviewer")).statusCode,401);
  context.config.suiteRole="reviewer";
  assert.equal((await request(app).get(path).query({from:"2026-12-01"})).status,400);
  const response=await request(app).get(path);
  assert.deepEqual(response.body,{ok:true,state:"disabled"});
  assert.equal(response.headers["cache-control"],"no-store");
  const secret = "fixture-only-signing-key";
  context.config.rbacDelegationSecret = secret;
  context.config.rbacSignatureMaxAgeMs = 60_000;
  const timestamp = String(Date.now());
  const actor = "test-reviewer";
  const role = "reviewer";
  const signature = delegatedIdentitySignature({ method: "GET", path, timestamp, actor, role }, secret);
  assert.equal((await request(app).get(path).set({
    "x-comms-hub-timestamp": timestamp, "x-comms-hub-actor": actor,
    "x-comms-hub-role": role, "x-comms-hub-signature": signature,
  })).statusCode,200);
  const reads = entries.filter(x=>x.action==="outreach_reply_attribution_read");
  assert.deepEqual(reads.map(({ actor, role, details }) => ({ actor, role, details })), [
    { actor: "authenticated-aims-user", role, details: { state: "disabled" } },
    { actor, role, details: { state: "disabled" } },
  ]);
});
