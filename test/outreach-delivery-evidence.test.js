import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { readOutreachDeliveryEvidence } from "../services/outreach/intelligence/deliveryEvidence.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";
const now = new Date("2026-12-16T08:00:00.000Z");
const at = hour => `2026-12-08T${hour}:00:00.000Z`;
const flags = { outreachIntelligenceLedgerEnabled: true, outreachIntelligenceDeliveryEvidenceEnabled: true };

test("Disabled and unavailable evidence are not measured zeros", async () => {
  assert.equal(loadCommsHubConfig({}).outreachIntelligenceDeliveryEvidenceEnabled, false);
  for (const key of Object.keys(flags)) {
    const d1 = { query() { assert.fail("Disabled read must not query D1"); } };
    assert.deepEqual(await readOutreachDeliveryEvidence({ config: { ...flags, [key]: false }, d1 }, { now }), { state: "disabled" });
  }
  const d1 = { query: () => ({ results: [{ code: "outbox", n: 1001 }] }) };
  const result = await readOutreachDeliveryEvidence({ config: flags, d1 }, { now });
  assert.equal(result.campaigns.guest_article.state, "unavailable");
  assert.equal(result.campaigns.book_feature.outboxRows, null);
});

test("Real migrated evidence joins distinguish each campaign, exact handoffs, signed relay, mailbox and conflicts", async () => {
  const db = new DatabaseSync(":memory:");
  for (const v of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${v}.sql`, import.meta.url), "utf8"));
  }
  const query = (sql, params = []) => ({ results: db.prepare(validateStatement({ sql, params: params }).sql).all(...params) });
  const read = () => readOutreachDeliveryEvidence({ config: flags, d1: { query } }, { now });
  assert.equal((await read()).campaigns.book_feature.state, "no_outbox_evidence");
  query(`INSERT INTO book_feature_campaigns(id,iso_week,ebook_id,title,author,canonical_url,cover_url,manuscript_key,state,created_at,updated_at)
    VALUES ('campaign','2026-W50',1,'fixture','fixture','https://example.test','cover','key','selected',?,?)`, [at("08"),at("08")]);
  query("INSERT INTO book_feature_organisations(id,canonical_name,identity_status,updated_at) VALUES ('org','fixture','verified',?)", [at("08")]);
  query(`INSERT INTO book_feature_opportunities(id,campaign_id,organisation_id,state,created_at,updated_at)
    VALUES ('op','campaign','org','queued',?,?)`, [at("08"),at("08")]);
  const audit = (id, version = 4, campaign) => query(`INSERT INTO book_feature_audit(id,entity_type,entity_id,action,actor,evidence_json,created_at)
    VALUES (?,'outbox',?,'handoff_admitted','reviewer',?,?)`, [`audit-${id}`, id, JSON.stringify({ runKey: `run-${id}`, version, campaign }), at("09")]);
  const book = (id, { accepted = true, version = 4 } = {}) => {
    query(`INSERT INTO book_feature_outbox(id,opportunity_id,contact_id,idempotency_key,status,provider_message_id,not_before,expires_at,qa_version,
      created_at,updated_at,accepted_at,run_key,configuration_version) VALUES (?,'op','contact',?,'accepted',?,?,?,?,?,?,?,?,4)`,
    [id,id,accepted ? `provider-${id}` : null,at("08"),at("20"),"v1",at("08"),at("10"),accepted ? at("10") : null,`run-${id}`]);
    audit(id,version);
  };
  const relay = (id, kind, { evidence = { authenticatedRelay: true }, provider = `provider-${id}`, salt = "", time = at("11") } = {}) => {
    const event = `event-${id}-${kind}-${salt}`;
    query("INSERT INTO outreach_delivery_events VALUES (?,?,?,?,?,?,?,?)", [event,id,event,kind,provider,time,JSON.stringify(evidence),time]);
  };
  book("wrong-version",{ version: 5 });
  assert.equal((await read()).campaigns.book_feature.state, "no_confirmed_controlled_handoff");
  for (const id of ["delivery", "mailbox", "mismatched", "conflict", "bounce", "late"]) book(id);
  book("uncertain", { accepted: false });
  relay("delivery","delivered"); relay("delivery","delivered",{salt:"duplicate"});
  relay("mailbox","delivered",{evidence:{matchingReply:true}});
  relay("mismatched","delivered",{provider:"wrong-id"});
  relay("conflict","delivered"); relay("conflict","failed"); relay("bounce","bounced");
  relay("late","delivered",{time:"2026-12-14T00:00:00.000Z"});
  const guest = (id, category) => {
    query(`INSERT INTO guest_article_controlled_outbox (id,run_key,opportunity_key,intended_email,official_domain,delivery_recipient,subject,body_key,
      content_sha256,qa_score,qa_version,configuration_version,source_url,validation_expires_at,status,provider_message_id,accepted_at,
      created_at,updated_at,expires_at) VALUES (?,?,?,'editor@example.test','example.test','controlled@example.net','fixture','fixture',
      'fixture',10,'v1',4,'https://example.test',?,'delivered',?,?,?,?,?)`,
    [id,`run-${id}`,id,at("20"),`provider-${id}`,at("10"),at("08"),at("11"),at("20")]);
    audit(id,4,"guest_article");
    query("INSERT INTO guest_article_controlled_events VALUES (?,?,?,?)", [`event-${id}`,id,category,at("11")]);
  };
  guest("g-delivery","delivered"); guest("g-inbound","positive"); guest("g-bounce","bounced");
  const result = await read();
  assert.deepEqual(result.campaigns.book_feature, {
    state:"controlled_evidence",outboxRows:8,realTraffic:"not_evidenced_by_current_routes",
    controlled:{authorisedHandoffs:7,providerDelivered:1,mailboxCorrelatedDelivered:1,providerBounced:1,providerFailed:0,
      providerAcceptedOnly:2,reconciliationRequired:1,conflictingEvidence:1},
  });
  assert.deepEqual(result.campaigns.guest_article.controlled,
    {authorisedHandoffs:3,providerDelivered:1,mailboxCorrelatedDelivered:0,providerBounced:1,providerFailed:0,
      providerAcceptedOnly:1,reconciliationRequired:0,conflictingEvidence:0});
  assert.deepEqual(result.uncapturedSignals, ["complaint","deferral"]);
  assert.doesNotMatch(JSON.stringify(result), /example\.test|provider-g-|run-g-/);
  db.close();
});

test("Reviewer read is no-store and rejects caller periods", async () => {
  const audits = [];
  const context = { config:{suiteRole:"operator"}, d1:{query(){ assert.fail("Disabled D1 read"); }},
    auditService:{async record(item){ audits.push(item); }} };
  const app = express();
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const path = "/comms-hub/intelligence/outreach-delivery-evidence";
  assert.equal((await request(app).get(path)).status,403);
  context.config.suiteRole = "reviewer";
  assert.equal((await request(app).get(path).query({ from:"2026-12-01" })).status,400);
  const response = await request(app).get(path);
  assert.deepEqual(response.body,{ok:true,state:"disabled"});
  assert.equal(response.headers["cache-control"],"no-store");
  assert.deepEqual(audits.filter(item=>item.action==="outreach_delivery_evidence_read").map(item=>item.details),[{state:"disabled"}]);
});
