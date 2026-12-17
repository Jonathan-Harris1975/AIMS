import test from "node:test";
import express from "express";
import request from "supertest";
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
  const query = (sql, params) => ({ results: db.prepare(sql).all(...params) });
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
  const result = await readHumanTouchEvidence(context);
  assert.equal(result.state, "observed_correction_lower_bound");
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
  assert.equal(measured.humanTouchRate, null);

  for (const [state, query] of [
    ["unavailable", async () => { throw new Error("D1 read failed"); }],
    ["unavailable", async () => ({ results: [{ candidate_decisions: 1, eligible_decisions: 1, conversations: 1, corrected: false }] })],
    ["truncated", async () => ({ results: [{ candidate_decisions: 5001, eligible_decisions: 1, conversations: 1, corrected: 1 }] })],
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
