import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { CommsHubIntelligenceLedger } from "../services/comms-hub/intelligence/ledger.js";
import { captureOperatorUiReply } from "../services/comms-hub/intelligence/operatorReplyCapture.js";
import { CommsHubProviderHealthService } from "../services/comms-hub/providerHealthService.js";
import { CommsHubMetricsService } from "../services/comms-hub/metricsService.js";
import { CommsHubBackupService } from "../services/comms-hub/backupService.js";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { CommsHousekeepingRepository } from "../services/comms-hub/repositories/commsHousekeepingRepository.js";
import { CommsIdentityArchiveRepository } from "../services/comms-hub/repositories/commsIdentityArchiveRepository.js";
import { OutreachRepository } from "../services/outreach/services/outreachRepository.js";

class SqliteD1 {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    for (const migration of COMMS_HUB_REQUIRED_MIGRATIONS) {
      this.db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${migration}.sql`, import.meta.url), "utf8"));
    }
  }

  query(sql, params = []) {
    return { success: true, results: this.db.prepare(sql).all(...params) };
  }

  batch(statements) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map(({ sql, params = [] }) => this.query(sql, params));
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

test("ledger is inert by default and stores only allow-listed decision features", async () => {
  const d1 = new SqliteD1();
  const disabled = new CommsHubIntelligenceLedger({ d1 });
  assert.equal(await disabled.recordDecision({ decisionKey: "off" }), null);
  assert.deepEqual(await disabled.metrics({ from: "2026-01-01", to: "2026-02-01" }),
    { enabled: false, decisions: 0, unknownCostDecisions: 0, events: [] });

  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true, now: () => new Date("2026-12-14T00:00:00.000Z") });
  const id = await ledger.recordDecision({
    decisionKey: "opaque-test-decision",
    conversationId: "conversation-opaque",
    contactId: "contact-opaque",
    channel: "email",
    intent: "general_enquiry",
    decisionVersion: "smart-response/v3",
    proposedAction: "hold",
    confidence: 0.7,
    risk: 0.1,
    holdReason: "low_confidence",
    featureSnapshot: { evidencePresent: true, autonomousEligible: false, body: "private message", email: "person@example.com" },
    alternativeScores: { autonomous_reply: 0.2, hold: 0.8, raw_body: "private message" },
    predictedOutcomes: { resolved: 0.7, complaint: 1.2 },
    gatesEvaluated: { consent: true, raw_body: "private message" },
    parameterSetVersion: "thresholds-v2",
    promptVersion: "reply-prompt-v4",
    modelId: "openai/reply-model",
  });
  const stored = d1.query(`SELECT * FROM comms_hub_decision_records WHERE id = ?`, [id]).results[0];
  assert.equal(stored.intent, "general_enquiry");
  assert.equal(stored.feature_snapshot_json, JSON.stringify({ evidencePresent: true, autonomousEligible: false }));
  assert.equal(stored.alternative_scores_json, JSON.stringify({ autonomous_reply: 0.2, hold: 0.8 }));
  assert.equal(stored.predicted_outcomes_json, JSON.stringify({ resolved: 0.7 }));
  assert.equal(stored.gates_evaluated_json, JSON.stringify({ consent: true }));
  assert.equal(stored.parameter_set_version, "thresholds-v2");
  assert.equal(stored.prompt_version, "reply-prompt-v4");
  assert.equal(stored.model_id, "openai/reply-model");
  assert.equal(stored.cost_status, "unknown");
  assert.equal(stored.cost_usd, null);
  assert.equal(d1.query(`SELECT event_type FROM comms_hub_outcome_events WHERE decision_id=?`, [id]).results[0].event_type, "attribution_pending");
  assert.doesNotMatch(JSON.stringify(stored), /private message|person@example\.com/);
  assert.throws(() => d1.query(`UPDATE comms_hub_decision_records SET eligible=1 WHERE id=?`, [id]), /append-only/);
});

test("outcome replay is idempotent and source references are hashed", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true });
  const decisionId = await ledger.recordDecision({ decisionKey: "decision-replay", channel: "chat", intent: "unknown", proposedAction: "review" });
  await ledger.recordOutcome({ decisionId, eventType: "auto_sent", sourceRef: "provider-message-123",
    metadata: { reasonCategory: "tone", body: "private message" } });
  await ledger.recordOutcome({ decisionId, eventType: "auto_sent", sourceRef: "provider-message-123", metadata: { reasonCategory: "policy" } });
  const rows = d1.query(`SELECT source_ref_sha256,metadata_json FROM comms_hub_outcome_events WHERE decision_id = ? AND event_type='auto_sent'`, [decisionId]).results;
  assert.equal(rows.length, 1);
  assert.match(rows[0].source_ref_sha256, /^[a-f0-9]{64}$/);
  assert.notEqual(rows[0].source_ref_sha256, "provider-message-123");
  assert.equal(rows[0].metadata_json, JSON.stringify({ reasonCategory: "tone" }));
  assert.throws(() => d1.query(`UPDATE comms_hub_outcome_events SET trust_class='operator_verified' WHERE decision_id=?`, [decisionId]), /append-only/);
});

test("provider delivery status attaches to the decision by hashed provider receipt", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true });
  const decisionId = await ledger.recordDecision({ decisionKey: "provider-status-decision", channel: "facebook",
    intent: "social_engagement", proposedAction: "operator_reply" });
  await ledger.recordOutcome({ decisionId, eventType: "operator_sent", sourceRef: "zernio:meta:facebook:account-1:message-1" });
  assert.equal(await ledger.recordProviderOutcome({ providerMessageId: "zernio:meta:facebook:account-1:message-1",
    eventType: "delivery_confirmed", sourceType: "social_facebook_provider_status" }), true);
  assert.equal(await ledger.recordProviderOutcome({ providerMessageId: "unknown-provider-message", eventType: "delivery_confirmed" }), false);
  const events = d1.query(`SELECT decision_id,event_type,source_ref_sha256 FROM comms_hub_outcome_events
    WHERE decision_id=? ORDER BY occurred_at,id`, [decisionId]).results;
  const delivered = events.find((row) => row.event_type === "delivery_confirmed");
  assert.equal(delivered.decision_id, decisionId);
  assert.match(delivered.source_ref_sha256, /^[a-f0-9]{64}$/);
  assert.notEqual(delivered.source_ref_sha256, "zernio:meta:facebook:account-1:message-1");
});

test("operator reply capture records the sent action and links a categorised AI draft override", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true,
    now: () => new Date("2026-12-14T12:00:00.000Z") });
  const sourceDecisionId = await ledger.recordDecision({ decisionKey: "ai-draft-for-operator", conversationId: "cnv-private",
    channel: "chat", proposedAction: "autonomous_reply" });
  const operatorDecisionId = await ledger.recordOperatorReply({ decisionKey: "operator-reply-once", conversationId: "cnv-private",
    channel: "chat", sourceRef: "provider-receipt-private", sourceDecisionId, reasonCategory: "tone" });
  await ledger.recordOperatorReply({ decisionKey: "operator-reply-once", conversationId: "cnv-private", channel: "chat",
    sourceRef: "provider-receipt-private", sourceDecisionId, reasonCategory: "tone" });
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_decision_records WHERE decision_key='operator-reply-once'`).results[0].count, 1);
  const operatorEvents = d1.query(`SELECT event_type,metadata_json,source_ref_sha256 FROM comms_hub_outcome_events
    WHERE decision_id=? AND event_type IN ('operator_sent','delivery_accepted') ORDER BY event_type`, [operatorDecisionId]).results;
  assert.equal(operatorEvents.length, 2);
  assert.ok(operatorEvents.every((event) => event.source_ref_sha256.length === 64));
  const sent = operatorEvents.find((event) => event.event_type === "operator_sent");
  assert.deepEqual(JSON.parse(sent.metadata_json), { reasonCategory: "tone" });
  const override = d1.query(`SELECT metadata_json FROM comms_hub_outcome_events
    WHERE decision_id=? AND event_type='human_override'`, [sourceDecisionId]).results[0];
  assert.deepEqual(JSON.parse(override.metadata_json), { reasonCategory: "tone" });
  assert.doesNotMatch(JSON.stringify(d1.query(`SELECT * FROM comms_hub_outcome_events`).results), /provider-receipt-private|message body/);
});

test("operator reply helper links only changed drafts from the same conversation", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true });
  const sourceDecisionId = await ledger.recordDecision({ decisionKey: "draft-to-edit", conversationId: "cnv-1", channel: "email",
    proposedAction: "autonomous_reply" });
  const context = { intelligenceLedger: ledger, aiRepository: { async getDraft() { return {
    id: "drf_123", conversation_id: "cnv-1", body_text: "Original draft",
    metadata: { smartLayers: { intelligenceDecisionId: sourceDecisionId } },
  }; } } };
  const first = await captureOperatorUiReply(context, { conversationId: "cnv-1", channel: "email", idempotencyKey: "send-edited",
    sourceDraftId: "drf_123", bodyText: "Changed draft", reasonCategory: "factual", providerMessageId: "provider-secret-id" });
  await captureOperatorUiReply(context, { conversationId: "cnv-1", channel: "email", idempotencyKey: "send-original",
    sourceDraftId: "drf_123", bodyText: "Original draft", reasonCategory: "unspecified", providerMessageId: "provider-secret-id-2" });
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE decision_id=? AND event_type='human_override'`,
    [sourceDecisionId]).results[0].count, 1);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE decision_id=? AND event_type='operator_sent'`,
    [first]).results[0].count, 1);
  assert.doesNotMatch(JSON.stringify(d1.query(`SELECT source_ref_sha256,metadata_json FROM comms_hub_outcome_events`).results), /provider-secret-id|Changed draft|Original draft/);
});

test("categorised operator correction links the latest previously auto-sent reply in the same conversation", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true,
    now: () => new Date("2026-12-14T12:00:00.000Z") });
  const prior = await ledger.recordDecision({ decisionKey: "prior-auto-reply", service: "comms_hub",
    conversationId: "cnv-correction", channel: "email", decisionKind: "autonomous_reply", proposedAction: "autonomous_reply" });
  await ledger.recordOutcome({ decisionId: prior, eventType: "auto_sent", sourceRef: "opaque-provider-ref" });
  await ledger.recordDecision({ decisionKey: "other-conversation", service: "comms_hub",
    conversationId: "cnv-other", channel: "email", decisionKind: "autonomous_reply", proposedAction: "autonomous_reply" });
  const operator = await ledger.recordOperatorReply({ decisionKey: "correction-after-auto-send", conversationId: "cnv-correction",
    channel: "email", sourceRef: "operator-send-ref", reasonCategory: "factual" });
  const correction = d1.query(`SELECT metadata_json FROM comms_hub_outcome_events
    WHERE decision_id=? AND event_type='human_override'`, [prior]).results[0];
  assert.deepEqual(JSON.parse(correction.metadata_json), { reasonCategory: "factual" });
  const features = d1.query("SELECT feature_snapshot_json FROM comms_hub_decision_records WHERE id=?", [operator]).results[0];
  assert.equal(JSON.parse(features.feature_snapshot_json).sourceDraftPresent, false);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE event_type='human_override'`).results[0].count, 1);
  assert.doesNotMatch(JSON.stringify(d1.query("SELECT source_ref_sha256,metadata_json FROM comms_hub_outcome_events").results), /opaque-provider-ref|operator-send-ref/);
});

test("concurrent decision and outcome replay leaves one immutable record", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true,
    now: () => new Date("2026-12-14T10:00:00.000Z") });
  const ids = await Promise.all(Array.from({ length: 20 }, () => ledger.recordDecision({
    decisionKey: "concurrent-replay", service: "comms_hub", channel: "chat", proposedAction: "autonomous_reply" })));
  assert.equal(new Set(ids).size, 1);
  const decisionId = ids[0];
  await Promise.all(Array.from({ length: 20 }, () => ledger.recordOutcome({ decisionId,
    eventType: "delivery_accepted", sourceRef: "provider-receipt-opaque" })));
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_decision_records WHERE decision_key='concurrent-replay'`).results[0].count, 1);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE decision_id=? AND event_type='attribution_pending'`, [decisionId]).results[0].count, 1);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE decision_id=? AND event_type='delivery_accepted'`, [decisionId]).results[0].count, 1);
});

test("model and prompt version changes mark affected decisions confounded without copying free text", async () => {
  const d1 = new SqliteD1();
  let now = new Date("2026-12-14T10:00:00.000Z");
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true, now: () => now });
  const first = await ledger.recordDecision({ decisionKey: "version-before", service: "comms_hub", channel: "email",
    proposedAction: "autonomous_reply", modelId: "model-a", promptVersion: "prompt-a", policyVersion: "policy-a" });
  now = new Date("2026-12-14T10:05:00.000Z");
  const second = await ledger.recordDecision({ decisionKey: "version-after", service: "comms_hub", channel: "email",
    proposedAction: "autonomous_reply", modelId: "model-b", promptVersion: "prompt-a", policyVersion: "policy-a" });
  const event = d1.query(`SELECT event_type,attribution_status,outcome_status,source_ref_sha256,metadata_json
    FROM comms_hub_outcome_events WHERE decision_id=? AND event_type='attribution_confounded'`, [first]).results[0];
  assert.equal(event.event_type, "attribution_confounded");
  assert.equal(event.attribution_status, "confounded");
  assert.equal(event.outcome_status, "confounded");
  assert.match(event.source_ref_sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(event.metadata_json), { confounderType: "model_change" });
  now = new Date("2026-12-14T10:10:00.000Z");
  assert.equal(await ledger.recordDecision({ decisionKey: "version-before", service: "comms_hub", channel: "email",
    proposedAction: "autonomous_reply", modelId: "model-a", promptVersion: "prompt-a", policyVersion: "policy-a" }), first);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events
    WHERE decision_id=? AND event_type='attribution_confounded'`, [second]).results[0].count, 0);
  const replay = await ledger.recordConfounding({ from: "2026-12-14T10:00:00.000Z", to: "2026-12-14T10:05:00.000Z",
    service: "comms_hub", confounderType: "model_change", sourceRef: `${first}:${second}` });
  assert.equal(replay.recorded, 1);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events
    WHERE decision_id=? AND event_type='attribution_confounded'`, [first]).results[0].count, 1);
  assert.deepEqual(await ledger.recordConfounding({ from: "2026-12-14T10:00:00.000Z", to: "2026-12-14T10:05:00.000Z",
    confounderType: "free text with private data" }), { recorded: 0, rejected: true });
});

test("captured provider incidents confound only the affected Comms Hub decision window", async () => {
  const d1 = new SqliteD1();
  const incidentAt = new Date(Date.now() - 60_000).toISOString();
  const decisionAt = new Date(Date.now() - 30_000);
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true, now: () => decisionAt });
  const decisionId = await ledger.recordDecision({ decisionKey: "during-provider-incident", service: "comms_hub",
    channel: "email", proposedAction: "autonomous_reply" });
  const service = new CommsHubProviderHealthService({
    context: { config: { providerHealthStaleMs: 900_000, providerHealthFailureThreshold: 3,
      aiEnabled: false, zernioFamilies: {} }, intelligenceLedger: ledger,
      aiRepository: { async recordProviderHealthBatch() {} } },
    snapshotProvider: () => ({ providers: { degraded: { routeKey: "comms-hub:ai-live", provider: "openrouter",
      calls: 5, successes: 0, failures: 5, failureRate: 1, lastStatus: "500", lastAt: incidentAt } } }),
  });
  await service.capture();
  const event = d1.query(`SELECT event_type,attribution_status,outcome_status,metadata_json FROM comms_hub_outcome_events
    WHERE decision_id=? AND event_type='attribution_confounded'`, [decisionId]).results[0];
  assert.equal(event.attribution_status, "confounded");
  assert.equal(event.outcome_status, "confounded");
  assert.deepEqual(JSON.parse(event.metadata_json), { confounderType: "provider_incident" });
});

test("inbound signals attach to the latest sent decision, not a later held decision", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true, now: () => new Date("2026-12-14T00:00:00.000Z") });
  const sent = await ledger.recordDecision({ decisionKey: "sent", conversationId: "same-conversation", channel: "chat", proposedAction: "autonomous_reply" });
  await ledger.recordOutcome({ decisionId: sent, eventType: "auto_sent", sourceRef: "sent-message" });
  const held = await ledger.recordDecision({ decisionKey: "later-held", conversationId: "same-conversation", channel: "chat", proposedAction: "hold" });

  await ledger.recordConversationOutcome({ conversationId: "same-conversation", eventType: "visitor_continued", sourceRef: "message-id",
    occurredAt: "2026-12-14T00:01:00.000Z" });

  assert.equal(d1.query(`SELECT event_type FROM comms_hub_outcome_events WHERE decision_id=? AND event_type='visitor_continued'`, [held]).results.length, 0);
  const linked = d1.query(`SELECT decision_id,source_ref_sha256,metadata_json FROM comms_hub_outcome_events
    WHERE decision_id=? AND event_type='visitor_continued'`, [sent]).results[0];
  assert.ok(linked);
  assert.notEqual(linked.source_ref_sha256, "message-id");
  assert.equal(linked.metadata_json, "{}");
});

test("daily attribution expiry records silence only after the service window and is replay-safe", async () => {
  const d1 = new SqliteD1();
  let now = new Date("2026-12-06T00:00:00.000Z");
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true, now: () => new Date(now) });
  const oldComms = await ledger.recordDecision({ decisionKey: "old-comms", channel: "chat", proposedAction: "autonomous_reply" });
  await ledger.recordOutcome({ decisionId: oldComms, eventType: "auto_sent", sourceRef: "reply-sent-with-no-response" });
  now = new Date("2026-12-10T00:00:00.000Z");
  const recentComms = await ledger.recordDecision({ decisionKey: "recent-comms", channel: "chat" });
  now = new Date("2026-10-14T00:00:00.000Z");
  const oldOutreach = await ledger.recordDecision({ decisionKey: "old-outreach", service: "outreach_guest_article", channel: "email" });
  await ledger.recordOutcome({ decisionId: oldOutreach, eventType: "reply_received", sourceRef: "real-reply" });
  now = new Date("2026-12-14T00:00:00.000Z");

  const preview = await ledger.expirePendingAttributions({ at: "2026-12-14T00:00:00.000Z", dryRun: true });
  assert.equal(preview.candidates, 1);
  assert.equal((await ledger.expirePendingAttributions({ at: "2026-12-14T00:00:00.000Z" })).expired, 1);
  assert.equal((await ledger.expirePendingAttributions({ at: "2026-12-14T00:00:00.000Z" })).expired, 0);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE decision_id=? AND event_type='attribution_expired_no_signal'`, [oldComms]).results[0].count, 1);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE decision_id=? AND event_type='attribution_expired_no_signal'`, [recentComms]).results[0].count, 0);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE decision_id=? AND event_type='attribution_expired_no_signal'`, [oldOutreach]).results[0].count, 0);
});

test("metrics expose an observe-only digest skeleton and label incomplete coverage", async () => {
  const service = new CommsHubMetricsService({ context: {
    operationsRepository: { metrics: async () => ({}) },
    intelligenceLedger: { metrics: async () => ({ enabled: true, decisions: 2, unknownCostDecisions: 2,
      events: [{ event_type: "attribution_pending", count: 2 }] }) },
  } });
  const result = await service.get({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-08T00:00:00.000Z" });
  assert.equal(result.digestSkeleton.mode, "observe");
  assert.equal(result.digestSkeleton.coverage, "partial");
  assert.equal(result.digestSkeleton.decisionCount, 2);
  assert.equal(result.digestSkeleton.unknownCostDecisionCount, 2);
  assert.equal(result.digestSkeleton.learnedChangeCount, 0);
  assert.equal(result.digestSkeleton.unresolvedHumanItems, null);
});

test("phase-one route, qualification and moderation event taxonomy persists in D1", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true });
  const cases = [
    { action: "qualify", event: "qualification_rejected", intent: "outreach_qualification" },
    { action: "route", event: "routing_selected", intent: "content_routing" },
    { action: "moderate", event: "moderation_applied", intent: "moderation" },
    { action: "outreach_follow_up", event: "delivery_deferred", intent: "editor_reply" },
    { action: "outreach_follow_up", event: "follow_up_skipped", intent: "editor_reply" },
  ];
  for (const [index, item] of cases.entries()) {
    const decisionId = await ledger.recordDecision({ decisionKey: `taxonomy-${index}`, proposedAction: item.action, intent: item.intent });
    await ledger.recordOutcome({ decisionId, eventType: item.event, sourceRef: `taxonomy-${index}` });
  }
  const decisionCount = d1.query(`SELECT COUNT(*) AS count FROM comms_hub_decision_records
    WHERE proposed_action IN ('qualify','route','moderate','outreach_follow_up')`).results[0].count;
  const outcomeCount = d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events
    WHERE event_type IN ('qualification_rejected','routing_selected','moderation_applied','delivery_deferred','follow_up_skipped')`).results[0].count;
  assert.equal(decisionCount, 5);
  assert.equal(outcomeCount, 5);
});

test("Outreach suppression removes linked intelligence records in the same D1 batch", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true });
  const contactId = "contact-to-suppress";
  d1.query(`INSERT INTO comms_hub_contacts (id,primary_email,display_name,created_at,updated_at)
    VALUES (?,?,'Test','2026-12-01','2026-12-01')`, [contactId, "reader@example.com"]);
  d1.query(`INSERT INTO comms_hub_contact_aliases (id,contact_id,alias_type,alias_value,provider,confidence,verified,active,created_at,updated_at,metadata_json)
    VALUES ('alias-suppress',?,'email','reader@example.com','test',1,1,1,'2026-12-01','2026-12-01','{}')`, [contactId]);
  const decisionId = await ledger.recordDecision({ decisionKey: "decision-to-suppress", contactId, channel: "email", intent: "general_enquiry" });
  await ledger.recordOutcome({ decisionId, eventType: "auto_sent", sourceRef: "opaque" });

  await new OutreachRepository(d1).suppress({ email: "reader@example.com", reason: "opt_out" });

  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outreach_suppression WHERE email='reader@example.com'`).results[0].count, 1);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_decision_records WHERE contact_id=?`, [contactId]).results[0].count, 0);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE decision_id=?`, [decisionId]).results[0].count, 0);
});

test("contact erasure removes linked intelligence records before contact replacement", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true });
  const contactId = "contact-to-erase";
  d1.query(`INSERT INTO comms_hub_contacts (id,primary_email,display_name,created_at,updated_at)
    VALUES (?,?,'Test','2026-12-01','2026-12-01')`, [contactId, "erase@example.com"]);
  const decisionId = await ledger.recordDecision({ decisionKey: "decision-to-erase", contactId, channel: "email", intent: "general_enquiry" });
  await ledger.recordOutcome({ decisionId, eventType: "held_for_review", sourceRef: "opaque" });

  await new CommsIdentityArchiveRepository(d1).deleteContactPreservingConversations({
    contactId,
    replacementContactId: "replacement-contact",
    at: "2026-12-14T00:00:00.000Z",
  });

  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_decision_records WHERE contact_id=?`, [contactId]).results[0].count, 0);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE decision_id=?`, [decisionId]).results[0].count, 0);
});

test("daily database janitor expires ledger events before their decision records", async () => {
  const d1 = new SqliteD1();
  const ledger = new CommsHubIntelligenceLedger({ d1, enabled: true });
  const decisionId = "old-decision-id";
  d1.query(`INSERT INTO comms_hub_decision_records
    (id,decision_key,service,channel,decision_kind,decision_version,intent,proposed_action,eligible,feature_snapshot_json,created_at)
    VALUES (?,?,'comms_hub','chat','reply','test','unknown','hold',0,'{}','2025-01-01T00:00:00.000Z')`, [decisionId, decisionId]);
  d1.query(`INSERT INTO comms_hub_outcome_events
    (id,decision_id,event_type,source_type,source_ref_sha256,trust_class,attribution_status,outcome_status,occurred_at,metadata_json)
    VALUES ('old-event',?,'held_for_review','system','old-hash','system_observed','direct','observed','2025-01-01T00:00:00.000Z','{}')`, [decisionId]);
  d1.query(`INSERT INTO comms_hub_decision_records
    (id,decision_key,service,channel,decision_kind,decision_version,intent,proposed_action,eligible,feature_snapshot_json,created_at)
    VALUES ('new-decision','new-decision','comms_hub','chat','reply','test','unknown','hold',0,'{}','2026-11-01T00:00:00.000Z')`);
  d1.query(`INSERT INTO comms_hub_outcome_events
    (id,decision_id,event_type,source_type,source_ref_sha256,trust_class,attribution_status,outcome_status,occurred_at,metadata_json)
    VALUES ('old-event-new-decision','new-decision','held_for_review','system','old-hash-2','system_observed','direct','observed','2025-01-01T00:00:00.000Z','{}')`);

  const summary = await new CommsHousekeepingRepository(d1).runDatabaseJanitor({
    at: "2026-12-14T00:00:00.000Z",
    recordCutoff: "2026-01-01T00:00:00.000Z",
  });

  assert.equal(summary.intelligenceEventsDeleted, 2);
  assert.equal(summary.intelligenceDecisionsDeleted, 1);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_decision_records WHERE id='new-decision'`).results[0].count, 1);
  assert.equal(d1.query(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE id='old-event-new-decision'`).results[0].count, 0);
});

test("backup restore validation counts both intelligence ledger tables", async () => {
  const queried = [];
  const backup = new CommsHubBackupService({ context: { backupClient: {
    queryDatabase: async (_databaseId, sql) => { queried.push(sql); return [{ count: 1 }]; },
  } } });
  const counts = await backup.tableCounts("restore-db");
  assert.equal(counts.comms_hub_decision_records, 1);
  assert.equal(counts.comms_hub_outcome_events, 1);
  assert.ok(queried.some((sql) => sql.includes('"comms_hub_decision_records"')));
  assert.ok(queried.some((sql) => sql.includes('"comms_hub_outcome_events"')));
});
