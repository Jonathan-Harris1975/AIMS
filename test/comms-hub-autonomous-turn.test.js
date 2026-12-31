import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { runInboundConversationAutomation, kickInboundConversationAutomation } from "../services/comms-hub/inboundAutomationService.js";
import { CommsHubDelayedActionWorker } from "../services/comms-hub/workers/delayedActionWorker.js";
import { sendReplyDraft } from "../services/comms-hub/replyDraftService.js";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { readCompetenceControl } from "../services/comms-hub/intelligence/competenceControl.js";
import CommsHubOperationsRepository from "../services/comms-hub/repositories/commsOperationsRepository.js";
import CommsHubNotificationService from "../services/comms-hub/notificationService.js";

const inbound = (id) => ({ id, direction: "inbound", received_at: "2026-11-30T10:00:00.000Z" });

function fixture(options = {}) {
  const conversation = { id: "cnv-1", channel: "email", status: "open", messages: [inbound("inbound-1")], metadata: { accountKey: "info" } };
  const calls = { ai: 0, governance: [], delivery: [], scheduled: [] };
  const seenDeliveryKeys = new Map();
  const context = {
    config: { aiEnabled: true, autonomousRepliesEnabled: true, emailInitialReplyDelayEnabled: options.delay === true },
    now: () => new Date("2026-11-30T10:01:00.000Z"),
    repository: { async getConversation() { return structuredClone(conversation); } },
    operationsRepository: { async getConversationOperations() { return { operational_status: "open" }; },
      async getAutonomousDeliveryReceipt({ deliveryKey, draftId }) {
        assert.equal(seenDeliveryKeys.get(deliveryKey), draftId);
        return { id: "send-1", completedAt: "2026-11-30T10:01:00.000Z" };
      } },
    auditService: { async record() {} },
    aiWorkflowService: { async analyseConversation() {
      calls.ai += 1;
      options.whileAnalysing?.(conversation);
      return { draft: { id: "draft-1", requiresApproval: false } };
    } },
    governanceService: { async attemptAutonomousReply(input) {
      calls.governance.push(input);
      return options.governanceResult || { providerMessageId: "send-1" };
    } },
    aiRepository: {
      async getDraft(id) { return { id, conversation_id: conversation.id, status: "draft", body_text: "Safe fixture" }; },
      async markDraftSent({ id }) { return { id, status: "sent" }; },
    },
    workflowEngineService: {
      async schedule(action) { calls.scheduled.push(action); return { id: "delayed-1", due_at: action.dueAt }; },
    },
    replyDelivery: {
      async send({ idempotencyKey, draft }) {
        if (seenDeliveryKeys.has(idempotencyKey)) {
          if (seenDeliveryKeys.get(idempotencyKey) !== draft.id) throw Object.assign(new Error("scope conflict"), { code: "autonomous_delivery_scope_conflict" });
          return { duplicate: true, providerMessageId: "send-1" };
        }
        seenDeliveryKeys.set(idempotencyKey, draft.id);
        calls.delivery.push({ idempotencyKey, draftId: draft.id });
        return { providerMessageId: "send-1" };
      },
    },
  };
  return { context, conversation, calls, worker: new CommsHubDelayedActionWorker({ context }) };
}

function delayedItem(conversation, actionType, payload) {
  return { id: "delayed-1", conversation_id: conversation.id, action_type: actionType, payload_json: JSON.stringify(payload) };
}

test("durable inbox retry skips older turns and an already answered turn before the AI call", async () => {
  const { worker, conversation, calls } = fixture();
  conversation.messages.push(inbound("inbound-2"));
  const action = (id) => delayedItem(conversation, "recheck", { inboundAutomationRetry: true, triggerMessageId: id });
  assert.equal((await worker.execute(action("inbound-1"))).reason, "inbound_turn_superseded");
  conversation.messages.push({ id: "answer-2", direction: "outbound" });
  assert.equal((await worker.execute(action("inbound-2"))).reason, "inbound_turn_already_answered");
  assert.equal(calls.ai, 0);
  assert.deepEqual(calls.governance, []);
});

test("a new inbound turn arriving mid-analysis cannot receive the preceding draft", async () => {
  const { context, conversation, calls } = fixture({ whileAnalysing(value) { value.messages.push(inbound("inbound-2")); } });
  const result = await runInboundConversationAutomation({ context, conversationId: conversation.id, triggerMessageId: "inbound-1" });
  assert.equal(result.reason, "inbound_turn_superseded");
  assert.equal(calls.ai, 1);
  assert.deepEqual(calls.governance, []);
});

test("the in-process fallback does not drop newer turns in the same conversation", async () => {
  const { context, conversation, calls } = fixture();
  assert.equal(kickInboundConversationAutomation({ context, conversationId: conversation.id, triggerMessageId: "inbound-1" }), true);
  assert.equal(kickInboundConversationAutomation({ context, conversationId: conversation.id, triggerMessageId: "inbound-1" }), false);
  conversation.messages.push(inbound("inbound-2"));
  assert.equal(kickInboundConversationAutomation({ context, conversationId: conversation.id, triggerMessageId: "inbound-2" }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.governance.map((input) => input.inboundMessageId), ["inbound-2"]);
});

test("a queued reply is not reported as sent and the delay worker never delivers it to a newer turn", async () => {
  const { context, conversation, calls, worker } = fixture({ delay: true, governanceResult: { scheduled: true } });
  const result = await runInboundConversationAutomation({ context, conversationId: conversation.id, triggerMessageId: "inbound-1" });
  assert.equal(result.scheduled, true);
  assert.equal(result.sent, false);
  assert.equal(calls.governance[0].inboundMessageId, "inbound-1");

  const scheduled = await sendReplyDraft({ context, draftId: "draft-1", autonomous: true, inboundMessageId: "inbound-1" });
  assert.equal(scheduled.scheduled, true);
  assert.equal(calls.scheduled[0].payload.inboundMessageId, "inbound-1");
  conversation.messages.push(inbound("inbound-2"));
  const skipped = await worker.execute(delayedItem(conversation, "reply_draft", calls.scheduled[0].payload));
  assert.equal(skipped.reason, "inbound_turn_superseded");
  assert.deepEqual(calls.delivery, []);
});

test("separate drafts for one turn share one provider idempotency key, but a subsequent turn can reply normally", async () => {
  const { context, conversation, calls } = fixture();
  const send = (draftId, inboundMessageId) => sendReplyDraft({ context, draftId, autonomous: true, inboundMessageId, scheduledDelivery: true, autonomousAudit: { policyKey: "full-email-low-risk" } });
  assert.equal((await send("first", "inbound-1")).duplicate, false);
  await assert.rejects(send("retried", "inbound-1"), { code: "autonomous_delivery_scope_conflict" });
  assert.deepEqual(calls.delivery.map(({ draftId }) => draftId), ["first"]);

  conversation.messages.push({ id: "answer-1", direction: "outbound" }, inbound("inbound-2"));
  assert.equal((await send("next", "inbound-2")).duplicate, false);
  assert.equal(calls.delivery.length, 2);
  assert.notEqual(calls.delivery[0].idempotencyKey, calls.delivery[1].idempotencyKey);
});

test("critical intelligence breaker holds an autonomous draft without reaching the provider and deduplicates the channel alert", async () => {
  const { context, calls } = fixture();
  const alerts = new Set(), holds = [];
  context.config.intelligenceCircuitBreakerEnabled = true;
  context.config.intelligenceLedgerEnabled = true;
  context.config.intelligenceShadowEnabled = true;
  context.operationsRepository.intelligenceCriticalHarm = async () => ({available:true,critical:"privacy_incident"});
  context.operationsRepository.recordAutonomyOutcome = async outcome => holds.push(outcome);
  context.notificationService = { async create(notification) { alerts.add(notification.idempotencySeed); } };
  for (const draftId of ["draft-1","draft-2"]) {
    const result = await sendReplyDraft({context,draftId,autonomous:true,scheduledDelivery:true});
    assert.equal(result.skipped,true);
    assert.equal(result.sent,false);
    assert.equal(result.breaker.tier,"T0");
    assert.equal(result.breaker.freeze,true);
  }
  assert.equal(calls.delivery.length,0);
  assert.equal(alerts.size,1);
  assert.ok(holds.every(hold => hold.outcome === "held_for_review" && hold.reason === "safety_or_conduct"));
  // Manual/reviewed delivery still passes only the existing policy.
  await sendReplyDraft({context,draftId:"reviewed",autonomous:false,scheduledDelivery:true});
  assert.equal(calls.delivery.length,1);
});

test("enabled breaker fails closed on unavailable evidence; disabled breaker never reads the ledger", async () => {
  const { context, calls } = fixture();
  let reads = 0;
  context.operationsRepository.intelligenceCriticalHarm = async () => { reads += 1; throw new Error("D1 unavailable"); };
  await sendReplyDraft({context,draftId:"baseline",autonomous:true,scheduledDelivery:true,autonomousAudit:{policyKey:"full-email-low-risk"}});
  assert.equal(reads,0);
  assert.equal(calls.delivery.length,1);
  context.config.intelligenceCircuitBreakerEnabled = true;
  let result = await sendReplyDraft({context,draftId:"missing-flags",autonomous:true,scheduledDelivery:true});
  assert.equal(result.breaker.reason,"evidence_unavailable");
  assert.equal(reads,0);
  context.config.intelligenceLedgerEnabled = true;
  context.config.intelligenceShadowEnabled = true;
  result = await sendReplyDraft({context,draftId:"failed-read",autonomous:true,scheduledDelivery:true});
  assert.equal(result.breaker.reason,"evidence_unavailable");
  assert.equal(reads,1);
  assert.equal(calls.delivery.length,1);
});

test("Optional competence control holds an exact autonomous cell at delivery without affecting manual delivery",async()=>{
  const {context,calls}=fixture();
  Object.assign(context.config,{intelligenceCircuitBreakerEnabled:true,intelligenceLedgerEnabled:true,
    intelligenceShadowEnabled:true,intelligenceCompetenceGateEnabled:true});
  context.operationsRepository.intelligenceCriticalHarm=async()=>({available:true,critical:null});
  context.aiRepository.getDraft=async id=>({id,conversation_id:"cnv-1",status:"draft",body_text:"Safe reply",risk_level:"low",
    metadata:{smartLayers:{responseIntelligence:{intentCode:"general_enquiry",version:"smart-response/v3"}}}});
  context.d1={query:async sql=>({results:sql.includes("COUNT(DISTINCT")?[{count:0}]:[]})};
  const result=await sendReplyDraft({context,draftId:"competence-held",autonomous:true,scheduledDelivery:true});
  assert.equal(result.sent,false);
  assert.equal(result.breaker.tier,"T1");
  assert.equal(result.breaker.reason,"competence_not_established");
  assert.equal(calls.delivery.length,0);
  await sendReplyDraft({context,draftId:"manual",autonomous:false,scheduledDelivery:true});
  assert.equal(calls.delivery.length,1);
});


test("delivery drill fails closed on broken evidence and cannot override opt-out, review or a critical latch", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const version of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${version}.sql`, import.meta.url), "utf8"));
  }
  const at = new Date("2026-12-16T09:00:00.000Z");
  const cell = { channel: "email", intent: "general_enquiry", risk: "low", policyVersion: "smart-response/v3" };
  const sqlQuery = (sql, params = []) => ({ success: true, results: db.prepare(validateStatement({ sql, params }).sql).all(...params) });
  function seed(phase, monthDay, count) {
    const day = `2026-${monthDay}T09:00:00.000Z`;
    const dueAt = new Date(Date.parse(day) + 14 * 86400000).toISOString();
    for (let i = 0; i < count; i += 1) {
      const id = `${phase}-${i}`;
      const outcome = i < 10 ? "complaint" : "resolved";
      sqlQuery(`INSERT INTO comms_hub_decision_records (decision_id,service_key,channel,intent_code,action_class,decision_code,
        risk_band,confidence_band,policy_version,confidence_score,occurred_at)
        VALUES (?,'comms_hub','email','general_enquiry','autonomous','auto_sent','low','high',?,?,?)`,
      [id, cell.policyVersion, outcome === "resolved" ? 1 : 0, day]);
      sqlQuery(`INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_contact',?,?),(?,'source_action',?,?)`,
      [id, `contact-${id}-0`, day, id, `source-${id}`, day]);
      sqlQuery("INSERT INTO comms_hub_attribution_projection VALUES (?,'observed',?,?)", [id, dueAt, day]);
      sqlQuery("INSERT INTO comms_hub_outcome_events VALUES (?,?,?,'operator','authoritative',?)", [`event-${id}`, id, outcome, day]);
    }
  }
  seed("reference", "10-25", 250);
  seed("recent", "11-20", 250);

  let fault, competenceReads = 0, owner = null, requiresReview = false;
  const d1 = { async query(sql, params) {
    if (sql.includes("WITH candidate AS") && sql.includes("FROM ranked WHERE rank=1")) {
      competenceReads += 1;
      if (fault === "outage") throw new Error("simulated SQLite transport outage");
      const result = sqlQuery(sql, params);
      if (fault === "truncated") return { results: Array.from({ length: 5001 }, (_, i) => result.results[i % result.results.length]) };
      if (fault === "row") result.results[0].outcome = { ignored: "unexpected type" };
      return result;
    }
    if (fault === "count" && sql.startsWith("SELECT COUNT(DISTINCT d.decision_id)")) return { results: [{ count: false }] };
    return sqlQuery(sql, params);
  } };
  const { context, conversation, calls } = fixture();
  context.now = () => at;
  Object.assign(context.config, { intelligenceCircuitBreakerEnabled: true, intelligenceLedgerEnabled: true,
    intelligenceShadowEnabled: true, intelligenceCompetenceGateEnabled: true });
  context.d1 = d1;
  context.operationsRepository = new CommsHubOperationsRepository(d1);
  context.operationsRepository.getConversationOperations = async () => ({ operational_status: "open", owner_type: owner });
  context.operationsRepository.recordAutonomyOutcome = async () => {};
  context.notificationService = new CommsHubNotificationService({ context });
  context.aiRepository.getDraft = async id => ({ id, conversation_id: conversation.id, status: requiresReview ? "pending_approval" : "draft",
    body_text: "private rehearsal draft", risk_level: "low",
    metadata: { smartLayers: { responseIntelligence: { intentCode: cell.intent, version: cell.policyVersion } } } });
  const send = id => sendReplyDraft({ context, draftId: id, autonomous: true, scheduledDelivery: true });
  const baseline = await readCompetenceControl(d1, cell, at);
  assert.equal(baseline.state, "within_control_limits");
  assert.equal(baseline.promotionEligible, false);

  for (const [mode, reason] of [["count", "competence_evidence_unavailable"], ["row", "competence_evidence_unavailable"],
    ["outage", "competence_evidence_unavailable"], ["truncated", "competence_evidence_truncated"]]) {
    fault = mode;
    const readsBefore = competenceReads;
    const result = await send(`fault-${mode}`);
    assert.ok(competenceReads > readsBefore, `competence query was fault-injected for ${mode}`);
    assert.equal(result.sent, false, mode);
    assert.deepEqual(result.breaker, { tier: "T0", freeze: true, reason });
  }
  const alerts = sqlQuery(`SELECT conversation_id,body_text,email_requested,metadata_json FROM comms_hub_notifications
    WHERE title='Comms Hub competence hold'`).results;
  assert.equal(alerts.length, 2);
  for (const alert of alerts) {
    assert.equal(alert.conversation_id, null);
    assert.equal(alert.email_requested, 0);
    assert.doesNotMatch(JSON.stringify(alert), /private rehearsal draft|cnv-1|contact-|fault-/);
    assert.deepEqual(Object.keys(JSON.parse(alert.metadata_json)).sort(), ["reason", "scope", "tier"]);
  }

  fault = null;
  const reads = competenceReads;
  conversation.messages[0].body_text = "Please do not reply";
  assert.equal((await send("opt-out")).reason, "inbound_no_reply_requested");
  conversation.messages[0].body_text = "";
  requiresReview = true;
  await assert.rejects(() => send("needs-review"), { code: "reply_draft_not_sendable" });
  requiresReview = false;
  owner = "person";
  await assert.rejects(() => send("human-owner"), { code: "autonomous_reply_human_assigned" });
  owner = null;
  sqlQuery(`INSERT INTO comms_hub_outcome_events VALUES ('critical-latch','reference-0','privacy_incident',
    'operator','authoritative','2026-10-26T09:00:00.000Z')`);
  const latched = await send("latched");
  assert.deepEqual(latched.breaker, { tier: "T0", freeze: true, reason: "critical_guardrail_breach" });
  assert.equal(competenceReads, reads);
  assert.deepEqual(calls.delivery, []);
});

test("retired Comms channels cannot run AI or deliver retained drafts", async () => {
  for (const channel of ["tiktok", "threads", "x", "linkedin"]) {
    const { context, conversation, calls, worker } = fixture();
    conversation.channel = channel;
    const result = await runInboundConversationAutomation({ context, conversationId: conversation.id });
    assert.equal(result.reason, "unsupported_comms_channel", channel);
    const replyAction = delayedItem(conversation, "reply_draft", { draftId: "draft-1", autonomous: true });
    assert.equal((await worker.execute(replyAction)).reason, "unsupported_comms_channel", channel);
    assert.equal((await sendReplyDraft({ draftId: "draft-1", context })).sent, false, channel);
    assert.deepEqual(calls, { ai: 0, governance: [], delivery: [], scheduled: [] });
  }
});
