import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { readChatHandoffObservations } from "../services/comms-hub/intelligence/chatHandoffObservations.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";

const config = { intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true, intelligenceChatHandoffObserveEnabled: true };
const at = new Date("2026-12-16T09:00:00.000Z");
const opened = "2026-12-08T10:00:00.000Z";
const accepted = "2026-12-08T10:30:00.000Z";

test("The observation is default-off and all three flags gate the query", async () => {
  assert.equal(loadCommsHubConfig({}).intelligenceChatHandoffObserveEnabled, false);
  for (const flag of Object.keys(config)) {
    const d1 = { query() { assert.fail("Disabled read must not query D1"); } };
    assert.deepEqual(await readChatHandoffObservations({ config: { ...config, [flag]: false }, d1 }, { at }), { state: "disabled", cohorts: [] });
  }
  for (const results of [[], [{ kind: "volume", requested: 5001 }], [{ kind: "volume", requested: 5 }, { kind: "explicit", requested: 5, takeover: 6 }]]) {
    const result = await readChatHandoffObservations({ config, d1: { query: () => ({ results }) } }, { at });
    assert.deepEqual([result.state, result.cohorts], ["unavailable", []]);
  }
});

test("Migrated D1 only associates staff takeovers with qualified, mature, non-overlapping requests", async () => {
  const db = new DatabaseSync(":memory:");
  for (const version of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${version}.sql`, import.meta.url), "utf8"));
  }
  const query = (sql, params = []) => ({ results: db.prepare(validateStatement({ sql, params: params }).sql).all(...params) });
  const context = { config, d1: { query } };
  const contact = (id, contactId = id, email = null) => {
    query("INSERT OR IGNORE INTO comms_hub_contacts(id,primary_email,created_at,updated_at) VALUES (?,?,?,?)", [contactId, email, opened, opened]);
    query(`INSERT INTO comms_hub_conversations(id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
      VALUES (?,'chat','coginpal','chat','open',?,'sample',?,?,?,?, '{}')`, [id, contactId, `src-${id}`, opened, opened, opened]);
  };
  const audit = (id, conversationId, action, { time = opened, actor = "visitor", role = "external", outcome = "success", details = "{}" } = {}) => query(
    `INSERT INTO comms_hub_audit_events(id,occurred_at,actor,actor_role,action,object_type,object_id,conversation_id,outcome,details_json,chain_sha256,chain_previous_sha256)
      VALUES (?,?,?,?,?,'conversation',?,?,?,?,?,(SELECT chain_sha256 FROM comms_hub_audit_forward_head))`, [
    id, time, actor, role, action, conversationId, conversationId, outcome, details, `hash-${id}`]);
  const start = (id, action = "chat_takeover_requested", options) => audit(`start-${id}`, id, action, options);
  const takeover = (id, options) => audit(`human-${id}`, id, "chat_takeover_mode_changed",
    { time: accepted, actor: "staff", role: "operator", details: '{"mode":"human"}', ...options });
  for (let i = 0; i < 4; i++) { contact(`e${i}`); start(`e${i}`); takeover(`e${i}`); }
  for (const x of ["overlap", "late", "system", "invalid", "staff"]) { contact(x); start(x); }
  audit("second", "overlap", "chat_proactive_handoff_requested", { time: "2026-12-08T10:05:00.000Z", actor: "coginpal-automation", role: "operator" });
  takeover("overlap");
  takeover("late", { time: "2026-12-08T11:00:00.000Z" });
  takeover("system", { actor: "system" });
  takeover("invalid", { details: "not-json" });
  contact("duplicate-contact", "e0"); start("duplicate-contact"); takeover("duplicate-contact");
  for (let i = 0; i < 4; i++) {
    contact(`p${i}`); start(`p${i}`, "chat_proactive_handoff_requested", { actor: "coginpal-automation", role: "operator" });
  }
  contact("erased"); start("erased", "chat_proactive_handoff_requested", { actor: "coginpal-automation", role: "operator" });
  query("INSERT INTO comms_hub_intelligence_subject_tombstones VALUES ('comms_contact','erased',?)", [opened]);
  contact("suppressed", "suppressed", "reader@example.test");
  start("suppressed", "chat_proactive_handoff_requested", { actor: "coginpal-automation", role: "operator" });
  query("INSERT INTO comms_hub_outreach_suppression(id,email,domain,reason,source,created_at) VALUES ('sup','','example.test','opt_out','outreach',?)", [opened]);
  contact("outside"); start("outside", "chat_handoff_deferred_outside_business_hours");
  contact("too-recent");
  start("too-recent", "chat_proactive_handoff_requested", { time: "2026-12-13T23:15:00.000Z", actor: "coginpal-automation", role: "operator" });
  assert.deepEqual((await readChatHandoffObservations(context, { at })).cohorts,
    [{ kind: "explicit", requestBand: "5_to_9", staffTakeoverBand: null }]);
  takeover("staff");
  assert.deepEqual(await readChatHandoffObservations(context, { at }), {
    state: "observed", period: { from: "2026-11-16T00:00:00.000Z", to: "2026-12-14T00:00:00.000Z" },
    cohorts: [{ kind: "explicit", requestBand: "5_to_9", staffTakeoverBand: "5_to_9" }],
  });
  db.close();
});

test("The operator view denies unauthorised roles and caller-selected windows", async () => {
  const audits = [];
  const context = { config: { suiteRole: "operator" }, d1: { query() { assert.fail("Disabled read must not query D1"); } },
    auditService: { async record(entry) { audits.push(entry); } } };
  const app = express();
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const path = "/comms-hub/intelligence/chat-handoff-observations";
  assert.equal((await request(app).get(path)).status, 403);
  context.config.suiteRole = "reviewer";
  assert.equal((await request(app).get(path).query({ from: "2026-11-16" })).status, 400);
  const response = await request(app).get(path);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.body, { ok: true, state: "disabled", cohorts: [] });
  assert.deepEqual(audits.filter(x => x.action === "intelligence_chat_handoff_observations_read").map(x => x.details), [{ state: "disabled" }]);
});
