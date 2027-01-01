import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { createContentGapClaimValidator, handoffReviewedContentGapBrief, readContentGapBrief } from "../services/comms-hub/intelligence/contentGapBrief.js";
import { createContentAutomationQueue, editorialBriefFingerprint } from "../services/comms-hub/contentAutomationQueueCore.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";

const flags = { intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true, intelligenceContentGapBriefEnabled: true };
const at = new Date("2026-12-16T09:00:00.000Z");
const occurred = "2026-12-10T09:00:00.000Z";
const later = "2026-12-10T09:35:00.000Z";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const migration of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${migration}.sql`, import.meta.url), "utf8"));
  }
  const query = (sql, params = []) => ({ success: true, results: db.prepare(validateStatement({ sql, params: params }).sql).all(...params) });
  const contact = (reference, email = null) => query(
    "INSERT OR IGNORE INTO comms_hub_contacts(id,primary_email,created_at,updated_at) VALUES (?,?,?,?)", [reference, email, occurred, occurred],
  );
  function add(id, { subject = `contact-${id}-a`, topic = "support_request", action = "held", trust = "trusted",
    source = "system", date = occurred, expired = false, pending = false, proof = true, email = null,
    factual = false, handoff = false, risk = "low" } = {}) {
    contact(subject, email);
    const cnv = `conv-${id}`;
    query(`INSERT INTO comms_hub_conversations(id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
      VALUES (?,'chat','coginpal','chat','open',?,'private sample',?,?,?,?, '{}')`, [cnv, subject, `src-${id}`, date, date, date]);
    query(`INSERT INTO comms_hub_decision_records(decision_id,service_key,channel,intent_code,action_class,decision_code,risk_band,confidence_band,occurred_at)
      VALUES (?,'comms_hub','chat',?,?,?,?, 'low',?)`, [id, topic, action, action === "held" ? "held_for_review" : "auto_sent", risk, date]);
    query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_contact',?,?),(?,'comms_conversation',?,?)",
      [id, subject, date, id, cnv, date]);
    if (proof) query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'source_action',?,?)", [id, `proof-${id}`, date]);
    query("INSERT INTO comms_hub_outcome_events VALUES (?,?,?,?,?,?)",
      [`out-${id}`, id, action === "held" ? "held_for_review" : "resolved", source, trust, date]);
    if (expired || pending) {
      query("INSERT INTO comms_hub_attribution_projection VALUES (?,?,?,?)",
        [id, expired ? "expired_no_signal" : "pending", later, later]);
      if (expired) query("INSERT INTO comms_hub_attribution_status_events VALUES (?,?,'expired_no_signal','clock',?)", [`clock-${id}`, id, later]);
    }
    if (factual) query("INSERT INTO comms_hub_operator_corrections VALUES (?,?,'factual','edited','reviewer',?)", [`factual-${id}`, id, later]);
    if (handoff) {
      query(`INSERT INTO comms_hub_audit_events(id,occurred_at,actor,actor_role,action,object_type,object_id,conversation_id,outcome,details_json,chain_sha256,chain_previous_sha256)
        VALUES (?,?,'staff','operator','chat_takeover_mode_changed','conversation',?,?,'success','{"mode":"human"}',?,(SELECT chain_sha256 FROM comms_hub_audit_forward_head))`,
      [`handoff-${id}`, later, cnv, cnv, `hash-${id}`]);
    }
  }
  return { add, contact, query, read: () => readContentGapBrief({ config: flags, d1: { query } }, { at }) };
}

test("All three flags gate evidence without a read or a provider call, default off", async () => {
  assert.equal(loadCommsHubConfig({}).intelligenceContentGapBriefEnabled, false);
  for (const flag of Object.keys(flags)) {
    const config = { ...flags, [flag]: false };
    assert.deepEqual(await readContentGapBrief({ config, d1: { query() { assert.fail("disabled read reached D1"); } } }, { at }),
      { state: "disabled", brief: null });
  }
});

test("Closed-week brief requires separately qualifying distinct contacts, extant links and trusted evidence", async t => {
  const f = fixture(t);
  for (let i = 0; i < 4; i++) f.add(`good-${i}`, { expired: true });
  f.add("duplicate", { subject: "contact-good-0-a" });
  f.add("holdout", { subject: "holdout-0" });
  f.add("untrusted", { source: "recipient", trust: "untrusted" });
  f.add("no-source", { proof: false });
  f.add("unrelated-faq", { action: "autonomous" });
  f.add("future", { date: "2026-12-14T00:00:00.000Z" });
  f.add("previous", { date: "2026-12-06T23:59:59.999Z" });
  f.add("ambiguous");
  f.contact("second-a");
  f.query("INSERT INTO comms_hub_decision_subject_links VALUES ('ambiguous','comms_contact','second-a',?)", [occurred]);
  f.add("suppressed", { email: "Nobody@Bad.Test" });
  f.query("INSERT INTO comms_hub_outreach_suppression(id,email,domain,reason,source,created_at) VALUES ('blocked','','','opt_out','outreach',?)", [occurred]);
  f.query("UPDATE comms_hub_outreach_suppression SET domain='bad.test' WHERE id='blocked'");
  assert.equal((await f.read()).state, "no_gap_above_privacy_floor");
  f.add("fifth", { pending: true });
  const r = await f.read();
  assert.deepEqual(r.period, { from: "2026-12-07T00:00:00.000Z", to: "2026-12-14T00:00:00.000Z" });
  assert.equal(r.state, "observed");
  assert.equal(r.brief.status, "shadow_only");
  assert.equal(r.fingerprint, editorialBriefFingerprint([{ brief: r.brief }]));
  assert.match(r.brief.editorialSignals[0].value, /Held decisions with low confidence/);
  assert.doesNotMatch(JSON.stringify(r), /\b(?:expired|contact-|private sample|proof-|Bad\.Test|repeated gap)\b/i);
  f.query("DELETE FROM comms_hub_decision_subject_links WHERE decision_id='fifth' AND subject_type='source_action'");
  f.query("INSERT INTO comms_hub_decision_subject_links VALUES ('fifth','source_action','proof-fifth',?)", [occurred]);
  assert.equal((await f.read()).state, "no_gap_above_privacy_floor");
});

test("Volume, trusted handoff, factual correction, recurrence and expiry remain distinct", async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) {
    f.add(`held-${i}`, { expired: true, handoff: true });
    f.add(`repeat-${i}`, { subject: `contact-held-${i}-a` });
    f.add(`fact-${i}`, { topic: "commercial_enquiry", action: "autonomous", factual: true });
  }
  const r = await f.read();
  assert.equal(r.state, "observed");
  assert.deepEqual(r.brief.editorialSignals.map(x => x.label), ["Commercial enquiries", "Support questions"]);
  const [commercial, support] = r.brief.editorialSignals;
  assert.match(support.value, /expired without an attributed signal/);
  assert.match(support.value, /Verified staff handoffs/);
  assert.match(support.value, /Multiple qualifying decisions/);
  assert.match(commercial.value, /factual corrections; review grounding/);
  assert.doesNotMatch(JSON.stringify(r), /contact-held|conv-fact|proof-fact|published":true/);
});

test("Incomplete, malformed, partial or oversized evidence fails closed", async () => {
  const volume = { intent_code: "volume", contacts: 50 };
  for (const result of [
    { success: false, results: [volume] }, { success: true }, { success: true, results: [] },
    { success: true, results: [{ ...volume, contacts: 5001 }] },
    { success: true, results: [volume, { intent_code: "unknown", signal: "held", contacts: 50 }] },
    { success: true, results: [volume, { intent_code: "support_request", signal: "held", contacts: 4 }] },
  ]) {
    const read = await readContentGapBrief({ config: flags, d1: { query: async () => result } }, { at });
    assert.equal(read.state, "unavailable");
    assert.equal(read.brief, null);
  }
});

test("Neither direct preview nor status-rewritten preview enters the production queue", async () => {
  const blocked = () => assert.fail("shadow brief reached production storage");
  const queue = createContentAutomationQueue({ storage: { list: blocked, get: blocked, put: blocked, delete: blocked } });
  const brief = { id: "preview", source: { formKey: "intelligence_content_gap_shadow" }, status: "shadow_only" };
  for (const candidate of [brief, { ...brief, status: "pending" }]) {
    assert.deepEqual(await queue.enqueueEditorialBrief({ lane: "blog", brief: candidate }),
      { skipped: true, reason: "shadow_brief_not_publishable", lane: "blog" });
  }
});

test("Route constrains role and period, returns no-store and audits status only", async () => {
  const records = [];
  const context = { config: { suiteRole: "operator" }, auditService: { async record(entry) { records.push(entry); } },
    d1: { query() { assert.fail("disabled route queried D1"); } } };
  const app = express();
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const path = "/comms-hub/intelligence/content-gap-brief/latest";
  assert.equal((await request(app).get(path)).status, 403);
  context.config.suiteRole = "reviewer";
  assert.equal((await request(app).get(path).query({ from: "2026-12-01" })).status, 400);
  const response = await request(app).get(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.body, { ok: true, state: "disabled", brief: null });
  assert.deepEqual(records.filter(x => x.action === "intelligence_content_gap_brief_read").map(x => x.details), [{ state: "disabled" }]);
});

test("Reviewed exact brief uses existing claim contract only with both gates and a single reservation", async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) f.add(`approved-${i}`);
  const { brief, fingerprint } = await f.read();
  const objects = new Map();
  const storage = {
    list: async prefix => [...objects.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })),
    get: async key => objects.get(key) || null,
    put: async (key, value, { ifAbsent } = {}) => {
      if (ifAbsent && objects.has(key)) throw Object.assign(new Error("Precondition failed"), { statusCode: 412 });
      objects.set(key, value);
      return true;
    },
    delete: async key => objects.delete(key),
  };
  const queueEnv = { COMMS_HUB_CONTENT_AUTOMATION_ENABLED: "true", COMMS_HUB_INTELLIGENCE_CONTENT_GAP_ENQUEUE_ENABLED: "false" };
  let fresh = true;
  const context = { config: { ...flags, intelligenceContentGapEnqueueEnabled: false }, d1: { query: f.query } };
  const validate = createContentGapClaimValidator(context, { now: () => at });
  const queue = createContentAutomationQueue({ storage, env: queueEnv, now: () => at,
    validateReviewedContentGap: approval => fresh && validate(approval) });
  const approval = { role: "admin", approved: true, briefId: brief.id, fingerprint };
  assert.equal((await handoffReviewedContentGapBrief(context, { approval, queue, at })).reason, "content_gap_handoff_not_authorised");
  context.config.intelligenceContentGapEnqueueEnabled = true;
  assert.equal((await handoffReviewedContentGapBrief(context, { approval, queue, at })).reason, "shadow_brief_not_publishable");
  queueEnv.COMMS_HUB_INTELLIGENCE_CONTENT_GAP_ENQUEUE_ENABLED = "true";
  assert.equal((await handoffReviewedContentGapBrief(context, { approval: { ...approval, role: "reviewer" }, queue, at })).reason,
    "content_gap_handoff_not_authorised");
  assert.equal((await handoffReviewedContentGapBrief(context, { approval: { ...approval, fingerprint: "0".repeat(32) }, queue, at })).reason,
    "content_gap_approval_stale_or_unavailable");
  assert.equal(objects.size, 0);
  const first = await handoffReviewedContentGapBrief(context, { approval, queue, at });
  assert.equal(first.record.status, "pending");
  queueEnv.COMMS_HUB_INTELLIGENCE_CONTENT_GAP_ENQUEUE_ENABLED = "false";
  assert.deepEqual(await queue.claimPendingEditorialBriefs("blog", { consumerId: "isolated-test" }), []);
  queueEnv.COMMS_HUB_INTELLIGENCE_CONTENT_GAP_ENQUEUE_ENABLED = "true";
  fresh = false;
  assert.deepEqual(await queue.claimPendingEditorialBriefs("blog", { consumerId: "isolated-test" }), []);
  fresh = true;
  const claimed = await queue.claimPendingEditorialBriefs("blog", { consumerId: "isolated-test" });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].brief.id, brief.id);
  objects.delete(first.key); // Simulate removal after consumption.
  assert.equal((await handoffReviewedContentGapBrief(context, { approval, queue, at })).reason, "content_gap_already_reserved");
  assert.equal(objects.has(first.key), false);
});

test("An uncertain reviewed content-gap handoff cannot be replayed", async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) f.add(`uncertain-${i}`);
  const { brief, fingerprint } = await f.read();
  const context = { config: { ...flags, intelligenceContentGapEnqueueEnabled: true }, d1: { query: f.query } };
  const confirm = { role: "admin", approved: true, briefId: brief.id, fingerprint };
  for (const accepted of [false, true]) {
    const objects = new Set();
    let attempts = 0;
    const queue = createContentAutomationQueue({
      env: { COMMS_HUB_CONTENT_AUTOMATION_ENABLED: "true", COMMS_HUB_INTELLIGENCE_CONTENT_GAP_ENQUEUE_ENABLED: "true" },
      now: () => at,
      validateReviewedContentGap: createContentGapClaimValidator(context, { now: () => at }),
      storage: { list: async () => [], get: async () => null, delete: async () => false, async put(key) {
        if (objects.has(key)) throw Object.assign(new Error("Precondition failed"), { statusCode: 412 });
        if (key.includes("/pending/")) {
          attempts++;
          if (accepted) objects.add(key);
          throw Object.assign(new Error("Storage response unavailable"), { statusCode: 503 });
        }
        objects.add(key);
        return true;
      } },
    });
    assert.equal((await handoffReviewedContentGapBrief(context, { approval: confirm, queue, at })).reason,
      "content_gap_handoff_reconciliation_required");
    assert.equal((await handoffReviewedContentGapBrief(context, { approval: confirm, queue, at })).reason,
      "content_gap_already_reserved");
    assert.equal(attempts, 1);
    assert.equal([...objects].filter(key => key.includes("/pending/")).length, Number(accepted));
  }
});
