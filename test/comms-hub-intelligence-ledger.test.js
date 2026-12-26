import dataPlaneWorker, { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import { D1Client } from "../services/comms-hub/clients/d1Client.js";
import { CommsHubHousekeepingService } from "../services/comms-hub/housekeepingService.js";
import { ControlledOutreachDispatchWorker } from "../services/outreach/services/controlledDispatchWorker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { CommsOperationsRepository } from "../services/comms-hub/repositories/commsOperationsRepository.js";
import { CommsHubAuditService } from "../services/comms-hub/auditService.js";
import { CommsHubMetricsService } from "../services/comms-hub/metricsService.js";
import { stableId } from "../services/comms-hub/domain/ids.js";
import express from "express";
import request from "supertest";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";

class SqliteD1 {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    for (const migration of COMMS_HUB_REQUIRED_MIGRATIONS) {
      this.db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${migration}.sql`, import.meta.url), "utf8"));
    }
  }
  query(sql, params = []) {
    return { success: true, results: this.db.prepare(validateStatement({ sql, params: params }).sql).all(...params) };
  }
  batch(statements) {
    this.db.exec("BEGIN");
    try {
      const result = statements.map(({ sql, params = [] }) => this.query(sql, params));
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

function seedConversation(d1) {
  d1.query(`INSERT INTO comms_hub_contacts (id,primary_email,display_name,phone,created_at,updated_at)
    VALUES ('con_contact','person@example.com','Person','+447700900123','2026-12-01','2026-12-01')`);
  d1.query(`INSERT INTO comms_hub_conversations (id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
    VALUES ('cnv_test','email','onecom','general_enquiry','open','con_contact','Subject','source:test','2026-12-01','2026-12-01','2026-12-01','{}')`);
}

test("intelligence ledger records bounded, idempotent decisions without message content", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const repository = new CommsOperationsRepository(d1);
  const first = await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "email", outcome: "held_for_review", reason: "approval_required",
    at: "2026-12-01T10:00:00.000Z", ledgerEnabled: true, sourceRef: "src_0123456789abcdefghjkmnpq", intentCode: "general_enquiry",
    policyVersion: "policy-v1", riskBand: "low", confidenceBand: "high",
  });
  const retry = await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "email", outcome: "held_for_review", reason: "approval_required",
    at: "2026-12-01T10:00:00.000Z", ledgerEnabled: true, sourceRef: "src_0123456789abcdefghjkmnpq", intentCode: "general_enquiry",
  });
  assert.equal(first.recorded, true);
  assert.equal(retry.duplicate, true);
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_decision_records").results[0].count, 1);
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_attribution_status_events").results[0].count, 1);
  assert.equal(d1.query("SELECT outcome_code FROM comms_hub_outcome_events").results[0].outcome_code, "held_for_review");
  assert.equal(d1.query("SELECT status FROM comms_hub_attribution_projection").results[0].status, "pending");
  assert.equal(d1.query("SELECT due_at FROM comms_hub_attribution_projection").results[0].due_at, "2026-12-08T10:00:00.000Z");
  const decision = d1.query("SELECT * FROM comms_hub_decision_records").results[0];
  assert.equal(decision.intent_code, "general_enquiry");
  assert.equal(Object.keys(decision).some((key) => /body|email|address|recipient|subject/i.test(key)), false);
  const linkedTypes = d1.query("SELECT subject_type FROM comms_hub_decision_subject_links ORDER BY subject_type")
    .results.map((row) => row.subject_type);
  assert.deepEqual(linkedTypes, ["comms_contact", "comms_conversation", "source_action"]);
});

test("attribution expiry is append-only, bounded, and idempotent", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const repository = new CommsOperationsRepository(d1);
  const result = await repository.recordAutonomyOutcome({ conversationId: "cnv_test", channel: "email", outcome: "auto_sent",
    at: "2026-12-01T10:00:00.000Z", ledgerEnabled: true, sourceRef: "src_1123456789abcdefghjkmnpq" });
  const first = await repository.expireIntelligenceAttributions({ now: "2026-12-16T00:00:00.000Z", limit: 10000 });
  const retry = await repository.expireIntelligenceAttributions({ now: "2026-12-17T00:00:00.000Z" });
  assert.deepEqual(first, { expired: 1 });
  assert.deepEqual(retry, { expired: 0 });
  assert.equal(d1.query("SELECT status FROM comms_hub_attribution_projection WHERE decision_id=?", [result.decisionId]).results[0].status, "expired_no_signal");
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_attribution_status_events WHERE status='expired_no_signal'").results[0].count, 1);
});

test("conversation decision lookup exposes only redacted correction references and honours the capture flag", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const conversationId = stableId("cnv", "decision-lookup-test");
  d1.query(`INSERT INTO comms_hub_conversations (id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
    VALUES (?, 'email','onecom','general_enquiry','open','con_contact','Subject','source:lookup','2026-12-01','2026-12-01','2026-12-01','{}')`, [conversationId]);
  const repository = new CommsOperationsRepository(d1);
  const recorded = await repository.recordAutonomyOutcome({
    conversationId, channel: "email", outcome: "auto_sent", at: "2026-12-01T10:00:00.000Z",
    ledgerEnabled: true, sourceRef: "src_1123456789abcdefghjkmnpq",
  });
  const context = {
    config: { suiteRole: "operator", intelligenceLedgerEnabled: true },
    operationsRepository: repository,
    auditService: { async record() {} },
  };
  const app = express();
  app.use(express.json());
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const result = await request(app).get(`/comms-hub/intelligence/conversations/${conversationId}/decisions`);
  assert.equal(result.status, 200);
  assert.equal(result.body.enabled, true);
  assert.equal(result.body.decisions.length, 1);
  assert.equal(result.body.decisions[0].decision_id, recorded.decisionId);
  assert.equal(result.body.decisions[0].attribution_status, "pending");
  assert.equal(Object.keys(result.body.decisions[0]).some((key) => /body|email|address|recipient|subject|source_ref/i.test(key)), false);
  assert.equal((await request(app).get(`/comms-hub/intelligence/conversations/${conversationId}/decisions?limit=51`)).status, 400);
  const correction = await request(app).post(`/comms-hub/intelligence/conversations/${conversationId}/corrections`)
    .set("idempotency-key", "operator-correction-001").send({ category: "tone", correctionType: "edited" });
  assert.equal(correction.status, 201);
  assert.equal(correction.body.correction.decisionId, recorded.decisionId);
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_operator_corrections").results[0].count, 1);
  const retry = await request(app).post(`/comms-hub/intelligence/conversations/${conversationId}/corrections`)
    .set("idempotency-key", "operator-correction-001").send({ category: "tone", correctionType: "edited" });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.duplicate, true);
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_operator_corrections").results[0].count, 1);
  assert.equal((await request(app).post(`/comms-hub/intelligence/conversations/${conversationId}/corrections`)
    .set("idempotency-key", "operator-correction-001").send({ category: "policy", correctionType: "edited" })).status, 409);
  assert.equal((await request(app).post(`/comms-hub/intelligence/conversations/${conversationId}/corrections`)
    .set("idempotency-key", "operator-correction-002").send({ category: "free_text", correctionType: "edited" })).status, 400);
  const oversizedKey = await request(app).post(`/comms-hub/intelligence/conversations/${conversationId}/corrections`)
    .set("idempotency-key", "x".repeat(201)).send({ category: "tone", correctionType: "edited" });
  assert.equal(oversizedKey.status, 400);
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_operator_corrections").results[0].count, 1);
  context.config.suiteRole = "read_only";
  assert.equal((await request(app).post(`/comms-hub/intelligence/conversations/${conversationId}/corrections`)
    .set("idempotency-key", "operator-correction-003").send({ category: "tone", correctionType: "edited" })).status, 403);
  context.config.intelligenceLedgerEnabled = false;
  const disabled = await request(app).get(`/comms-hub/intelligence/conversations/${conversationId}/decisions`);
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.body, { ok: true, enabled: false, decisions: [] });
});

test("legacy metrics envelope carries optional intelligence metrics without breaking on ledger query failure", async () => {
  const context = {
    config: { suiteRole: "admin" },
    metricsService: {
      async get() { return { responseTime: {}, resolutionTime: {}, channels: [] }; },
      async getIntelligence() { return { enabled: false, collection: "disabled", attribution: null, attributionSummary: "Disabled" }; },
    },
    workerHeartbeatService: { async getHealth() { return { overall: "healthy", workers: [] }; } },
    auditService: { async record() {} },
  };
  const app = express();
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const disabled = await request(app).get("/comms-hub/metrics");
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.metrics.channels.length, 0);
  assert.equal(disabled.body.intelligenceSummary, "Disabled");
  assert.equal(disabled.headers["cache-control"], "no-store");
  context.metricsService.getIntelligence = async () => { throw new Error("Ledger unavailable"); };
  const unavailable = await request(app).get("/comms-hub/metrics");
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body.metrics.channels.length, 0);
  assert.equal(unavailable.body.intelligenceSummary, "Unavailable");
});

test("intelligence ledger captures only approved correction categories and aggregates zero states", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const repository = new CommsOperationsRepository(d1);
  const { decisionId } = await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "email", outcome: "auto_sent", at: "2026-12-01T10:00:00.000Z",
    ledgerEnabled: true, sourceRef: "src_1123456789abcdefghjkmnpq",
  });
  assert.ok(await repository.recordOperatorCorrection({
    decisionId, correctionId: "cor_test", category: "tone", correctionType: "edited", actorRole: "operator",
  }));
  assert.equal(await repository.recordOperatorCorrection({
    decisionId: "dec_unavailable", correctionId: "cor_orphan", category: "tone", correctionType: "edited", actorRole: "operator",
  }), null);
  const metrics = await new CommsHubMetricsService({ context: {
    config: { intelligenceLedgerEnabled: true }, operationsRepository: repository,
  } }).getIntelligence({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" });
  assert.deepEqual(metrics.attribution, { pending: 1, observed: 0, expired_no_signal: 0, confounded: 0, missing: 0 });
  assert.equal(metrics.attributionSummary, "pending: 1, observed: 0, expired_no_signal: 0, confounded: 0, missing: 0");
  assert.equal(metrics.corrections[0].correction_category, "tone");
});

test("intelligence metrics count absent attribution projections as missing, not zero", async () => {
  const d1 = new SqliteD1();
  d1.query(`INSERT INTO comms_hub_decision_records
    (decision_id,service_key,channel,intent_code,action_class,decision_code,occurred_at)
    VALUES ('dec_without_projection','comms_hub','email','unknown','autonomous','auto_sent','2026-12-01T10:00:00.000Z')`);
  const repository = new CommsOperationsRepository(d1);
  const metrics = await new CommsHubMetricsService({ context: {
    config: { intelligenceLedgerEnabled: true }, operationsRepository: repository,
  } }).getIntelligence({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" });
  assert.deepEqual(metrics.attribution, { pending: 0, observed: 0, expired_no_signal: 0, confounded: 0, missing: 1 });
  assert.equal(metrics.queryComplete, true);
  assert.equal(metrics.attributionSummary, "pending: 0, observed: 0, expired_no_signal: 0, confounded: 0, missing: 1");
});

test("suppression removes erasable identity links while keeping anonymous facts", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const repository = new CommsOperationsRepository(d1);
  await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "email", outcome: "held_for_review", reason: "approval_required",
    at: "2026-12-01T10:00:00.000Z", ledgerEnabled: true, sourceRef: "src_0123456789abcdefghjkmnpq",
  });
  d1.query(`INSERT INTO comms_hub_outreach_suppression (id,email,domain,reason,source,created_at)
    VALUES ('sup1','person@example.com','','user_requested','test','2026-12-01')`);
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_decision_subject_links").results[0].count, 0);
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_decision_records").results[0].count, 1);
});

test("Unknown Outreach handoff provenance cannot create a decision, pending attribution or authoritative outcome", async () => {
  const d1 = new SqliteD1();
  const repository = new CommsOperationsRepository(d1);
  const event = {
    serviceKey: "outreach", sourceRef: stableId("src", "outreach", "opaque"), channel: "email", intentCode: "outreach_pitch",
    actionClass: "outreach_send", decisionCode: "accepted", at: "2026-12-01T10:00:00.000Z",
  };
  for (const claim of [event, { ...event, controlledTest: false }, { ...event, controlledTest: "true" },
    { ...event, controlledTest: true, channel: "chat" }, { ...event, controlledTest: true, actionClass: "autonomous" },
    { ...event, controlledTest: true, intentCode: "outreach_reply" }]) {
    assert.deepEqual(await repository.recordIntelligenceDecision(claim), { recorded: false });
  }
  for (const table of ["comms_hub_decision_records", "comms_hub_attribution_projection", "comms_hub_outcome_events"]) {
    assert.equal(d1.query(`SELECT count(*) AS total FROM ${table}`).results[0].total, 0);
  }
  const ordinary = await repository.recordIntelligenceDecision({
    ...event, serviceKey: "comms_hub", intentCode: "general_enquiry", actionClass: "autonomous",
  });
  assert.equal(ordinary.recorded, true);
  assert.deepEqual({ ...d1.query("SELECT status,due_at FROM comms_hub_attribution_projection").results[0] },
    { status: "pending", due_at: "2026-12-15T10:00:00.000Z" });
});

test("Controlled Outreach keeps the service and opaque reference separate and never creates prospect attribution", async () => {
  const d1 = new SqliteD1();
  const repository = new CommsOperationsRepository(d1);
  const outboxId = "a".repeat(64);
  const now = () => new Date("2026-12-07T09:05:00.000Z");
  const worker = new ControlledOutreachDispatchWorker({
    context: { config: { emailEnabled: true, outreachIntelligenceLedgerEnabled: true },
      operationsRepository: repository, emailService: { send() { assert.fail("no provider calls in ledger fixture"); } } },
    now,
    repository: { async mode() { return { effective: "controlled_test", version: 4, killSwitch: false, approvalActor: "reviewer",
      perRunCap: 1, dailyCap: 1, testRecipients: ["controlled@example.test"] }; } },
    guest: { async runOnce() { return { processed: true, status: "accepted", outboxId }; } }, book: {},
  });
  await worker.runOnce();
  await worker.runOnce(); // Same completion evidence cannot produce another row.
  const sourceRef = stableId("src", "outreach-dispatch", "guest_article", outboxId);
  assert.deepEqual(d1.query("SELECT service_key,decision_code FROM comms_hub_decision_records").results.map(row => ({ ...row })),
    [{ service_key: "outreach", decision_code: "accepted" }]);
  assert.equal(d1.query("SELECT subject_ref FROM comms_hub_decision_subject_links").results[0].subject_ref, sourceRef);
  assert.deepEqual({ ...d1.query("SELECT status,due_at FROM comms_hub_attribution_projection").results[0] }, { status: "confounded", due_at: null });
  assert.equal(d1.query("SELECT reason_code FROM comms_hub_attribution_status_events").results[0].reason_code,
    "controlled_test_no_prospect_attribution");
  assert.deepEqual(await repository.recordIntelligenceDecision({
    serviceKey: "outreach", sourceRef, channel: "email", intentCode: "outreach_pitch", actionClass: "outreach_send", decisionCode: "accepted",
  }), { recorded: false });
});

test("an already suppressed contact is not added to the learning ledger", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  d1.query(`INSERT INTO comms_hub_outreach_suppression (id,email,domain,reason,source,created_at)
    VALUES ('sup1','person@example.com','','user_requested','test','2026-12-01')`);
  const repository = new CommsOperationsRepository(d1);
  const result = await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "email", outcome: "held_for_review", reason: "approval_required",
    at: "2026-12-01T10:00:00.000Z", ledgerEnabled: true, sourceRef: "src_0123456789abcdefghjkmnpq",
  });
  assert.equal(result.suppressed, true);
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_decision_records").results[0].count, 0);
});

test("conversation decision lookup exposes only redacted correction references and honours the capture flag", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const conversationId = stableId("cnv", "decision-lookup-test");
  d1.query(`INSERT INTO comms_hub_conversations (id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
    VALUES (?, 'email','onecom','general_enquiry','open','con_contact','Subject','source:lookup','2026-12-01','2026-12-01','2026-12-01','{}')`, [conversationId]);
  const repository = new CommsOperationsRepository(d1);
  const recorded = await repository.recordAutonomyOutcome({
    conversationId, channel: "email", outcome: "auto_sent", at: "2026-12-01T10:00:00.000Z",
    ledgerEnabled: true, sourceRef: "src_1123456789abcdefghjkmnpq",
  });
  const context = {
    config: { suiteRole: "operator", intelligenceLedgerEnabled: true },
    operationsRepository: repository,
    auditService: { async record() {} },
  };
  const app = express();
  app.use(express.json());
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const result = await request(app).get(`/comms-hub/intelligence/conversations/${conversationId}/decisions`);
  assert.equal(result.status, 200);
  assert.equal(result.body.enabled, true);
  assert.equal(result.body.decisions.length, 1);
  assert.equal(result.body.decisions[0].decision_id, recorded.decisionId);
  assert.equal(result.body.decisions[0].attribution_status, "pending");
  assert.equal(Object.keys(result.body.decisions[0]).some((key) => /body|email|address|recipient|subject|source_ref/i.test(key)), false);
  assert.equal((await request(app).get(`/comms-hub/intelligence/conversations/${conversationId}/decisions?limit=51`)).status, 400);
  const correction = await request(app).post(`/comms-hub/intelligence/conversations/${conversationId}/corrections`)
    .set("idempotency-key", "conversation-contract-test-001")
    .send({ category: "tone", correctionType: "edited" });
  assert.equal(correction.status, 201);
  assert.equal(correction.body.correction.decisionId, recorded.decisionId);
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_operator_corrections").results[0].count, 1);
  context.config.intelligenceLedgerEnabled = false;
  const disabled = await request(app).get(`/comms-hub/intelligence/conversations/${conversationId}/decisions`);
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.body, { ok: true, enabled: false, decisions: [] });
});

test("ledger storage failure never changes the existing autonomy outcome write", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const originalQuery = d1.query.bind(d1);
  d1.query = (sql, params = []) => {
    if (sql.includes("comms_hub_decision_subject_links")) throw Object.assign(new Error("storage unavailable"), { code: "D1_BUSY" });
    return originalQuery(sql, params);
  };
  const repository = new CommsOperationsRepository(d1);
  const result = await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "email", outcome: "held_for_review", reason: "approval_required",
    at: "2026-12-01T10:00:00.000Z", ledgerEnabled: true,
  });
  assert.deepEqual(result, { recorded: false });
  assert.equal(originalQuery("SELECT outcome FROM comms_hub_autonomy_outcomes").results[0].outcome, "held_for_review");
});

test("a later autonomous reply confounds an earlier pending attribution", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const repository = new CommsOperationsRepository(d1);
  const first = await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "chat", outcome: "auto_sent",
    at: "2026-12-01T10:00:00.000Z", ledgerEnabled: true,
    sourceRef: stableId("src", "confounding", "first"),
  });
  const second = await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "chat", outcome: "auto_sent",
    at: "2026-12-01T10:20:00.000Z", ledgerEnabled: true,
    sourceRef: stableId("src", "confounding", "second"),
  });
  const states = d1.query(`SELECT decision_id,status FROM comms_hub_attribution_projection ORDER BY updated_at,decision_id`).results;
  assert.equal(states.find((row) => row.decision_id === first.decisionId).status, "confounded");
  assert.equal(states.find((row) => row.decision_id === second.decisionId).status, "pending");
  assert.equal(d1.query(`SELECT reason_code FROM comms_hub_attribution_status_events
    WHERE decision_id=? AND status='confounded'`, [first.decisionId]).results[0].reason_code, "subsequent_autonomous_reply");
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_attribution_status_events WHERE status='confounded'").results[0].count, 1);
});

test("weekly intelligence digest distinguishes disabled capture, measured zero and observed counts", async () => {
  const metrics = {
    period: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-08T00:00:00.000Z" },
    queryComplete: true,
    decisions: [
      { action_class: "held", count: 2 },
      { action_class: "autonomous", count: 3 },
      { action_class: "outreach_send", count: 1 },
    ],
    outcomes: [{ outcome_code: "visitor_resolved", count: 4 }],
    attribution: { pending: 1, observed: 4, expired_no_signal: 0, confounded: 1, missing: 0 },
    corrections: [{ correction_category: "tone", count: 2 }],
  };
  const context = { config: { intelligenceLedgerEnabled: false }, operationsRepository: {
    async intelligenceMetrics() { return metrics; },
  } };
  const service = new CommsHubMetricsService({ context });
  const range = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-08T00:00:00.000Z" };
  const disabled = await service.getIntelligenceDigest(range);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.collection, "disabled");
  assert.equal(disabled.handled, null);
  assert.equal(disabled.attribution, null);
  assert.equal(disabled.cost.state, "not_recorded");

  context.config.intelligenceLedgerEnabled = true;
  const measured = await service.getIntelligenceDigest(range);
  assert.equal(measured.enabled, true);
  assert.deepEqual(measured.handled, {
    total: 6,
    byAction: { held: 2, reviewed: 0, autonomous: 3, outreach_send: 1, outreach_reply: 0 },
  });
  assert.deepEqual(measured.outcomes, { total: 4 });
  assert.deepEqual(measured.attribution, metrics.attribution);
  assert.deepEqual(measured.corrections, { total: 2, byCategory: metrics.corrections });
  assert.equal(measured.learnedChanges.state, "not_active");
  assert.equal(measured.learnedChanges.count, 0);
  assert.equal(measured.cost.state, "not_recorded");
});

test("a later reply after a chat attribution deadline does not confound the earlier decision", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const repository = new CommsOperationsRepository(d1);
  const first = await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "chat", outcome: "auto_sent",
    at: "2026-12-01T10:00:00.000Z", ledgerEnabled: true,
    sourceRef: stableId("src", "confounding", "deadline-first"),
  });
  await repository.expireIntelligenceAttributions({ now: "2026-12-01T11:00:00.000Z" });
  await repository.recordAutonomyOutcome({
    conversationId: "cnv_test", channel: "chat", outcome: "auto_sent",
    at: "2026-12-01T11:20:00.000Z", ledgerEnabled: true,
    sourceRef: stableId("src", "confounding", "deadline-second"),
  });
  assert.equal(d1.query("SELECT status FROM comms_hub_attribution_projection WHERE decision_id=?", [first.decisionId]).results[0].status, "expired_no_signal");
  assert.equal(d1.query("SELECT COUNT(*) AS count FROM comms_hub_attribution_status_events WHERE decision_id=? AND status='confounded'", [first.decisionId]).results[0].count, 0);
});

test("intelligence digest route requires read metrics access and returns the digest contract", async () => {
  const context = {
    config: { suiteRole: "operator", intelligenceLedgerEnabled: false },
    auditService: { async record() {} },
    metricsService: new CommsHubMetricsService({ context: {
      config: { intelligenceLedgerEnabled: false },
      operationsRepository: { async intelligenceMetrics() { throw new Error("disabled capture must not query storage"); } },
    } }),
  };
  const app = express();
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const result = await request(app).get("/comms-hub/intelligence/digest");
  assert.equal(result.status, 200);
  assert.equal(result.body.digest.enabled, false);
  assert.equal(result.body.digest.collection, "disabled");
  assert.equal(result.body.digest.cost.state, "not_recorded");
  assert.equal(result.headers["cache-control"], "no-store");
  const invalidRange = await request(app).get("/comms-hub/intelligence/digest?to=not-a-date");
  assert.equal(invalidRange.status, 400);
});


test("Phase 1 action inventory covers every Comms Hub autonomy and Outreach dispatch capture call site", () => {
  const inventory = [
    ["../services/comms-hub/replyDraftService.js", "recordAutonomyOutcome?.({", 3],
    ["../services/comms-hub/governanceService.js", "recordAutonomyOutcome?.({", 1],
    ["../services/comms-hub/formProcessingService.js", "recordAutonomyOutcome?.({", 1],
    ["../services/comms-hub/aiWorkflowService.js", "recordAutonomyOutcome?.({", 1],
    ["../services/outreach/services/controlledDispatchWorker.js", "recordIntelligenceDecision?.({", 1],
  ];
  for (const [path, callName, expectedCount] of inventory) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const occurrences = source.split(callName).length - 1;
    assert.equal(occurrences, expectedCount, `${path} capture call-site inventory changed`);
    const blocks = [...source.matchAll(new RegExp(callName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([\\s\\S]*?)\\}\\);", "g"))];
    assert.equal(blocks.length, expectedCount);
    for (const [, block] of blocks) {
      assert.match(block, /sourceRef:/);
      if (callName.startsWith("recordAutonomyOutcome")) assert.match(block, /ledgerEnabled:/);
    }
  }
  const commsTests = readFileSync(new URL("./comms-autonomy-newsletter-verification.test.js", import.meta.url), "utf8");
  const outreachTests = readFileSync(new URL("./outreach-controlled-background-dispatch.test.js", import.meta.url), "utf8");
  assert.match(commsTests, /assert\.equal\(d1\.db\.prepare\("SELECT COUNT\(\*\) AS n FROM comms_hub_decision_records"\)\.get\(\)\.n, 1\)/);
  assert.match(outreachTests, /Outreach ledger capture records only processed dispatch outcomes/);
});


test("Comms Hub and Outreach intelligence capture default to disabled", () => {
  const config = loadCommsHubConfig({}, { requireEnabled: false });
  assert.equal(config.intelligenceLedgerEnabled, false);
  assert.equal(config.intelligenceShadowEnabled, false);
  assert.equal(config.intelligenceCircuitBreakerEnabled, false);
  assert.equal(loadCommsHubConfig({ COMMS_HUB_INTELLIGENCE_CIRCUIT_BREAKER_ENABLED: "true" }).intelligenceCircuitBreakerEnabled, true);
  assert.equal(loadCommsHubConfig({ COMMS_HUB_INTELLIGENCE_SHADOW_ENABLED: "true" }).intelligenceShadowEnabled, true);
  assert.equal(loadCommsHubConfig({ COMMS_HUB_INTELLIGENCE_SHADOW_ENABLED: "invalid" }).intelligenceShadowEnabled, false);
  assert.equal(config.outreachIntelligenceLedgerEnabled, false);
  assert.equal(config.outreachEnabled, false);
  const outreachEnabled = loadCommsHubConfig({ AIMS_OPERATION_OUTREACH_ENABLED: "true" });
  assert.equal(outreachEnabled.outreachEnabled, true);
});

test("independent reviewer adjudication records an observed outcome once, preserves harm and refuses erased decisions", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const repository = new CommsOperationsRepository(d1);
  const at = new Date(Date.now() - 60_000).toISOString();
  const recorded = await repository.recordAutonomyOutcome({ conversationId: "cnv_test", channel: "email",
    outcome: "auto_sent", at, ledgerEnabled: true, sourceRef: "src_2123456789abcdefghjkmnpq", confidenceScore: 0.91, policyVersion: "smart-response/v3",
    confidenceCandidateDecision: "v1_keep" });
  const audits = [];
  const context = { config: { suiteRole: "reviewer", intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true },
    operationsRepository: repository, auditService: { async record(event) { audits.push(event); } } };
  const app = express();
  app.use(express.json());
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const url = `/comms-hub/intelligence/decisions/${recorded.decisionId}/outcomes`;
  const label = { outcome: "resolved", independentEvidenceConfirmed: true };
  const post = (payload = label) => request(app).post(url).send(payload);
  assert.equal((await post({outcome: "resolved"})).status, 400);
  assert.equal((await post({...label, notes: "not accepted"})).status, 400);
  context.config.suiteRole = "operator";
  assert.equal((await post()).status, 403);
  context.config.suiteRole = "reviewer";
  context.config.intelligenceShadowEnabled = false;
  assert.equal((await post()).status, 409);
  context.config.intelligenceShadowEnabled = true;
  assert.equal((await post()).status, 201);
  assert.equal((await post()).status, 200);
  assert.equal(d1.query("SELECT status FROM comms_hub_attribution_projection WHERE decision_id=?", [recorded.decisionId]).results[0].status, "observed");
  assert.equal(d1.query("SELECT COUNT(*) AS n FROM comms_hub_outcome_events WHERE source_class='operator'").results[0].n, 1);
  assert.equal((await post({outcome:"privacy_incident", independentEvidenceConfirmed:true})).status, 201);
  const evidence = await repository.intelligenceShadowEvidence({ from: new Date(Date.now() - 86400000).toISOString(), to: new Date(Date.now() + 86400000).toISOString() });
  assert.equal(evidence.rows[0].trusted_outcome, "privacy_incident");
  assert.equal((await repository.intelligenceCriticalHarm({serviceKey:"comms_hub",channel:"email"})).critical, "privacy_incident");
  assert.equal((await repository.intelligenceCriticalHarm({serviceKey:"outreach",channel:"email"})).critical, null);
  assert.equal(evidence.calibrationRows.length, 1);
  assert.equal(evidence.calibrationRows[0].confidence_score, 0.91);
  assert.equal(evidence.calibrationRows[0].confidence_candidate_decision, "v1_keep");
  assert.equal(evidence.calibrationRows[0].label, 0);
  assert.equal(Object.hasOwn(evidence.calibrationRows[0], "subject_ref"), false);
  // Adding a second contact must not assign the decision to either partition, even
  // when its two linked contacts belong to opposite partitions.
  d1.query("UPDATE comms_hub_decision_subject_links SET subject_ref='ctc_aaa2' WHERE decision_id=? AND subject_type='comms_contact'",
    [recorded.decisionId]);
  const period = {from: new Date(Date.now() - 86400000).toISOString(),to: new Date(Date.now() + 86400000).toISOString()};
  assert.equal((await repository.intelligenceShadowEvidence(period)).calibrationRows[0].partition, "holdout");
  d1.query("INSERT INTO comms_hub_decision_subject_links(decision_id,subject_type,subject_ref,created_at) VALUES (?,?,?,?)",
    [recorded.decisionId,"comms_contact","ctc_zzz9",at]);
  assert.deepEqual((await repository.intelligenceShadowEvidence(period)).calibrationRows, []);
  const adjudications = audits.filter(event => event.action === "intelligence_outcome_adjudication_requested");
  assert.equal(adjudications.length, 3);
  assert.ok(adjudications.every(event => event.details.independentEvidenceConfirmed && event.role === "reviewer"));
  assert.equal(adjudications.some(event => event.role === "operator"), false);
  d1.query("DELETE FROM comms_hub_decision_subject_links WHERE decision_id=?", [recorded.decisionId]);
  assert.equal((await post()).status, 404);
  const afterErasure = await repository.intelligenceShadowEvidence({from: new Date(Date.now() - 86400000).toISOString(),to: new Date(Date.now() + 86400000).toISOString()});
  assert.equal(afterErasure.calibrationRows.length, 0);
  assert.deepEqual(afterErasure.criticalChannels, ["email"]); // content-free safety latch, no link to erased subject
  d1.db.close();
});

test("late or confounded positive labels are refused; later harms cannot rewrite terminal attribution", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const repository = new CommsOperationsRepository(d1);
  const first = await repository.recordAutonomyOutcome({ conversationId: "cnv_test", channel: "chat",
    outcome: "auto_sent", at: "2026-12-01T00:00:00.000Z", ledgerEnabled: true, sourceRef: "src_3123456789abcdefghjkmnpq" });
  await repository.expireIntelligenceAttributions({ now: "2026-12-01T02:00:00.000Z" });
  const at = "2026-12-01T03:00:00.000Z";
  assert.deepEqual(await repository.recordOperatorAdjudication({ decisionId: first.decisionId, outcome:"resolved", at }), {state:"not_attributable"});
  const harm = await repository.recordOperatorAdjudication({ decisionId: first.decisionId, outcome:"wrong_autonomous_action", at });
  assert.equal(harm.state,"recorded");
  assert.equal(d1.query("SELECT status FROM comms_hub_attribution_projection WHERE decision_id=?", [first.decisionId]).results[0].status,"expired_no_signal");
  d1.db.close();
});

test("critical latch requires audited exact incident release and a subsequent harm automatically freezes again", async () => {
  const d1 = new SqliteD1();
  seedConversation(d1);
  const repository = new CommsOperationsRepository(d1);
  const decision = await repository.recordAutonomyOutcome({ conversationId:"cnv_test", channel:"email", outcome:"auto_sent",
    at:new Date(Date.now()-60000).toISOString(), ledgerEnabled:true, sourceRef:"src_4123456789abcdefghjkmnpq" });
  await repository.recordOperatorAdjudication({decisionId:decision.decisionId,outcome:"privacy_incident"});
  const context = { config:{suiteRole:"reviewer",intelligenceLedgerEnabled:true,intelligenceShadowEnabled:true,intelligenceCircuitBreakerEnabled:true},
    operationsRepository:repository,auditService:new CommsHubAuditService({repository}) };
  const app = express();
  app.use(express.json());
  app.use("/comms-hub",createCommsHubRouter({contextProvider:()=>context}));
  const url = "/comms-hub/intelligence/circuit-breakers/email";
  const state = (await request(app).get(url)).body.state;
  assert.equal(state.critical,"privacy_incident");
  const release = {incidentToken:state.incidentToken,reviewConfirmed:true};
  assert.equal((await request(app).post(url+"/release").send(release)).status,403);
  context.config.suiteRole = "admin";
  assert.equal((await request(app).post(url+"/release").send({...release,reviewConfirmed:false})).status,400);
  const accepted = await request(app).post(url+"/release").send(release);
  assert.equal(accepted.status,200);
  assert.equal(accepted.body.released,true);
  assert.equal(accepted.body.state.critical,null);
  assert.equal(d1.query("SELECT COUNT(*) AS n FROM comms_hub_audit_events WHERE action='intelligence_breaker_released'").results[0].n,1);
  await repository.recordOperatorAdjudication({decisionId:decision.decisionId,outcome:"policy_breach"});
  const fresh = (await request(app).get(url)).body.state;
  assert.equal(fresh.criticalCount,2);
  assert.notEqual(fresh.incidentToken,state.incidentToken);
  assert.ok(fresh.critical);
  assert.equal((await request(app).post(url+"/release").send(release)).status,409);
  d1.db.close();
});

test("weekly shadow reflection completes through the authenticated Worker with migrated SQLite fixture", async () => {
  const fixture = new SqliteD1();
  const env = {
    COMMS_HUB_D1_PROXY_TOKEN: "fixture-only",
    COMMS_HUB_DB: { prepare(sql) {
      return { bind(...params) {
        return { async all() { return { results: fixture.db.prepare(sql).all(...params) }; } };
      } };
    } },
  };
  const config = { ...loadCommsHubConfig({ COMMS_HUB_ENABLED: "false" }),
    intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true,
    d1ProxyUrl: "https://data-plane.example/query", d1ProxyToken: "fixture-only", providerRetryAttempts: 1 };
  const d1 = new D1Client(config, { fetchImpl: (url, options) => dataPlaneWorker.fetch(new Request(url, options), env) });
  const repository = new CommsOperationsRepository(d1);
  const service = new CommsHubHousekeepingService({ context: { config, operationsRepository: repository } });
  const result = await service.runIntelligenceReflection({ at: new Date("2026-12-25T07:20:00Z") });
  assert.equal(result.generated, true);
  assert.equal(result.weekKey, "2026-W51");
  const stored = await repository.latestIntelligenceReflection();
  assert.equal(stored.report.mode, "reporting_only");
  assert.ok(stored.report.shadowGovernance);
  assert.equal((await service.runIntelligenceReflection({ at: new Date("2026-12-26T08:00:00Z") })).reused, true);
  assert.equal((await d1.query("SELECT COUNT(*) AS count FROM comms_hub_intelligence_reflection_reports")).results[0].count, 1);
  // The unchanged Worker rejects standalone WITH and stacked statements.
  // SQLite independently rejects DML in a SELECT subquery; this is a local
  // database fixture, not a live Cloudflare D1 integration test.
  await assert.rejects(d1.query("WITH payload AS (SELECT 1) DELETE FROM comms_hub_intelligence_reflection_reports"));
  await assert.rejects(d1.query("SELECT * FROM (WITH payload AS (SELECT 1) DELETE FROM comms_hub_intelligence_reflection_reports)"));
  await assert.rejects(d1.query("SELECT 1; DELETE FROM comms_hub_intelligence_reflection_reports"));
  assert.equal((await d1.query("SELECT COUNT(*) AS count FROM comms_hub_intelligence_reflection_reports")).results[0].count, 1);
  fixture.db.close();
});
