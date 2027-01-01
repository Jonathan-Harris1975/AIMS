import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import express from "express";
import request from "supertest";
import { delegatedIdentitySignature } from "../services/comms-hub/domain/rbac.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { readHumanTouchEvidence } from "../services/comms-hub/intelligence/humanTouchEvidence.js";

const now = () => new Date("2026-12-31T00:00:00.000Z");

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const migration of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${migration}.sql`, import.meta.url), "utf8"));
  }
  const query = (sql, params) => ({ results: db.prepare(validateStatement({ sql, params: params }).sql).all(...params) });
  function decision(id, subject, { at = "2026-12-01T00:00:00.000Z", held = false, trusted = true, source = true } = {}) {
    const action = held ? "held" : "autonomous", outcome = held ? "held_for_review" : "auto_sent";
    query(`INSERT INTO comms_hub_decision_records
      (decision_id,service_key,channel,intent_code,action_class,decision_code,risk_band,confidence_band,occurred_at)
      VALUES (?,'comms_hub','email','general_enquiry',?,?,'low','high',?)`, [id, action, outcome, at]);
    if (subject) {
      query("INSERT OR IGNORE INTO comms_hub_contacts (id,display_name,created_at,updated_at) VALUES (?,'Fixture',?,?)", [subject, at, at]);
      query(`INSERT OR IGNORE INTO comms_hub_conversations
        (id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
        VALUES (?,'email','onecom','reply','open',?,'Fixture',?,?,?,?,'{}')`, [subject, subject, `source-${subject}`, at, at, at]);
      query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_conversation',?,?)", [id, subject, at]);
    }
    if (source) query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'source_action',?,?)", [id, `source-${id}`, at]);
    query("INSERT INTO comms_hub_outcome_events VALUES (?,?,?,?,?,?)",
      [`event-${id}`, id, outcome, trusted ? "system" : "operator", "authoritative", at]);
  }
  function correction(decisionId, correctionId, at) {
    query(`INSERT INTO comms_hub_operator_corrections
      VALUES (?,?,'factual','edited','reviewer',?)`, [correctionId, decisionId, at]);
  }
  const context = { config: { intelligenceLedgerEnabled: true }, now, d1: { query } };
  return { context, decision, correction, query };
}

test("Exact mature recorded-send cohort counts each conversation once and only records corrections inside that decision's follow-up", async (t) => {
  const { context, decision, correction, query } = fixture(t);
  decision("a1", "subject-a");
  decision("a2", "subject-a");
  decision("b", "subject-b");
  decision("held", "subject-c", { held: true });
  decision("unlinked", null);
  decision("no-source", "subject-d", { source: false });
  decision("no-proof", "subject-e", { trusted: false });
  decision("tombstoned", "subject-f");
  decision("immature", "subject-g", { at: "2026-12-17T00:00:00.000Z" });
  correction("a1", "c1", "2026-12-02T00:00:00.000Z");
  correction("a2", "c2", "2026-12-03T00:00:00.000Z");
  correction("b", "late", "2026-12-15T00:00:00.000Z");
  correction("held", "held-correction", "2026-12-02T00:00:00.000Z");
  correction("tombstoned", "deleted-correction", "2026-12-02T00:00:00.000Z");
  query("INSERT INTO comms_hub_intelligence_subject_tombstones VALUES ('comms_conversation','subject-f','2026-12-20')", []);
  const addNotice = (id, conversation, action, type, actor, at) => query(`INSERT INTO comms_hub_audit_events
    (id,occurred_at,actor,actor_role,action,object_type,conversation_id,outcome,chain_sha256,chain_previous_sha256)
    VALUES (?, ?, ?, 'admin', ?, ?, ?, 'success', ?, (SELECT chain_sha256 FROM comms_hub_audit_forward_head))`, [id, at, actor, action, type, conversation, id]);
  for (const [id, conv, action] of [
    ["verified-a", "subject-a", "manual_reply"], ["verified-b", "subject-b", "human_takeover"],
    ["verified-b-again", "subject-b", "approval_decision"],
  ]) addNotice(id, conv, action, "comms_hub_human_touch_v1", "hive-owner", "2026-12-03T00:00:00.000Z");
  addNotice("legacy", "subject-b", "manual_reply", "conversation", "hive-owner", "2026-12-03T00:00:00.000Z");
  addNotice("read", "subject-b", "api_read", "comms_hub_human_touch_v1", "hive-owner", "2026-12-03T00:00:00.000Z");
  addNotice("unknown", "subject-b", "manual_reply", "comms_hub_human_touch_v1", "system", "2026-12-03T00:00:00.000Z");
  addNotice("outside", "subject-b", "manual_reply", "comms_hub_human_touch_v1", "hive-owner", "2026-12-27T00:00:00.000Z");
  const result = await readHumanTouchEvidence(context);
  assert.equal(result.state, "observed_correction_lower_bound");
  assert.equal(result.conversationsWithVerifiedOwnerAction, 2);
  assert.equal(result.conversationsWithObservedTouch, 2);
  assert.equal(result.observedHumanTouchLowerBound, 1);
  assert.deepEqual(result.period, {
    from: "2026-11-19T00:00:00.000Z", to: "2026-12-17T00:00:00.000Z", observedUntil: "2026-12-31T00:00:00.000Z",
  });
  assert.equal(result.candidateDecisions, 7);
  assert.equal(result.eligibleDecisions, 3);
  assert.equal(result.eligibleConversations, 2);
  assert.equal(result.conversationsWithRecordedCorrection, 1);
  assert.equal(result.recordedCorrectionShare, 0.5);
  assert.equal(result.humanTouchRate, null);
  assert.equal(result.humanTouchCoverage, "not_established");
  assert.equal(result.controlledTrafficExcluded, false);
  assert.doesNotMatch(JSON.stringify(result), /subject-|event-|deleted-correction/);
});

test("Measured zero corrections differs from no eligible cohort, unavailable, disabled or truncated", async (t) => {
  const { context, decision } = fixture(t);
  const empty = await readHumanTouchEvidence(context);
  assert.equal(empty.state, "no_eligible_cohort");
  assert.equal(empty.eligibleConversations, 0);
  assert.equal(empty.recordedCorrectionShare, null);
  decision("a", "subject-a");
  const measured = await readHumanTouchEvidence(context);
  assert.equal(measured.state, "observed_correction_lower_bound");
  assert.equal(measured.recordedCorrectionShare, 0);
  assert.equal(measured.observedHumanTouchLowerBound, 0);
  assert.equal(measured.humanTouchRate, null);

  for (const [state, query] of [
    ["unavailable", async () => { throw new Error("D1 read failed"); }],
    ["unavailable", async () => ({ results: [{ candidate_decisions: 1, eligible_decisions: 1, conversations: 1, corrected: false }] })],
    ["truncated", async () => ({ results: [{ candidate_decisions: 5001, eligible_decisions: 1, conversations: 1, corrected: 1, owner_actions: 0, observed_touch: 1 }] })],
  ]) {
    const result = await readHumanTouchEvidence({ ...context, d1: { query } });
    assert.equal(result.state, state);
    assert.equal(result.recordedCorrectionShare, null);
    assert.equal(result.eligibleConversations, null);
  }
  const disabled = await readHumanTouchEvidence({
    ...context, config: {}, d1: { query: () => assert.fail("disabled status must not query D1") },
  });
  assert.equal(disabled.state, "disabled");
  assert.equal(disabled.recordedCorrectionShare, null);
});

test("Human-touch route is reviewer/admin-only, fixed-period and no-store", async () => {
  const context = { config: { suiteRole: "operator", intelligenceLedgerEnabled: false }, auditService: { async record() {} },
    d1: { query: () => assert.fail("disabled status must not query D1") } };
  const app = express();
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const path = "/comms-hub/intelligence/human-touch-evidence";
  await request(app).get(path).expect(403);
  for (const role of ["reviewer", "admin"]) {
    context.config.suiteRole = role;
    const response = await request(app).get(path).expect("Cache-Control", "no-store").expect(200);
    assert.equal(response.body.state, "disabled");
    assert.equal(response.body.humanTouchRate, null);
    await request(app).get(`${path}?from=2026-12-01`).expect(400);
  }
});


test("Only a completed signed owner action is recorded; ambiguous identity, queued and duplicate sends stay uncounted", async () => {
  const conversationId = `cnv_${"0".repeat(26)}`;
  const evidence = [];
  let duplicate = false, providerMessageId = "receipt", auditUnavailable = false;
  const context = {
    config: { intelligenceLedgerEnabled: true, suiteRole: "admin", rbacDelegationSecret: "test-secret", rbacSignatureMaxAgeMs: 60000 },
    auditService: { async record(row) {
      if (row.objectType !== "comms_hub_human_touch_v1") return;
      if (auditUnavailable) throw new Error("synthetic audit failure");
      evidence.push(row);
    } },
    emailService: { async send() { return { duplicate, providerMessageId }; } },
    chatService: { async takeover({ mode }) { return { mode }; } },
    aiRepository: { async decideApproval(input) { return { conversation_id: conversationId, status: input.decision }; } },
  };
  const app = express();
  app.use(express.json());
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const email = `/comms-hub/conversations/${conversationId}/email`;
  const takeover = `/comms-hub/conversations/${conversationId}/chat/takeover`;
  const decision = `/comms-hub/approvals/apr_${"0".repeat(26)}/decision`;
  const sign = (path, actor = "hive-owner") => {
    const timestamp = String(Date.now()), role = "admin";
    return {
      "x-comms-hub-actor": actor, "x-comms-hub-role": role, "x-comms-hub-timestamp": timestamp,
      "x-comms-hub-signature": delegatedIdentitySignature({ method: "POST", path, timestamp, actor, role }, "test-secret"),
    };
  };
  await request(app).post(email).send({}).expect(200);
  await request(app).post(email).set(sign(email, "ambiguous-actor")).send({}).expect(200);
  duplicate = true;
  await request(app).post(email).set(sign(email)).send({}).expect(200);
  duplicate = false; providerMessageId = null;
  await request(app).post(email).set(sign(email)).send({}).expect(200);
  providerMessageId = "receipt";
  await request(app).post(takeover).set(sign(takeover)).send({ mode: "takeover_requested" }).expect(200);
  context.config.intelligenceLedgerEnabled = false;
  await request(app).post(email).set(sign(email)).send({}).expect(200);
  context.config.intelligenceLedgerEnabled = true;
  assert.deepEqual(evidence, []);
  await request(app).post(email).set(sign(email)).send({ bodyText: "private fixture" }).expect(200);
  await request(app).post(takeover).set(sign(takeover)).send({ mode: "human" }).expect(200);
  await request(app).post(decision).set(sign(decision)).send({ decision: "approved", reason: "private fixture" }).expect(200);
  auditUnavailable = true;
  await request(app).post(email).set(sign(email)).send({}).expect(200);
  assert.deepEqual(evidence, ["manual_reply", "human_takeover", "approval_decision"].map((action) => ({
    action, actor: "hive-owner", role: "admin", conversationId, objectType: "comms_hub_human_touch_v1",
  })));
});
