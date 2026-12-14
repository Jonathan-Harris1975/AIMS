import test from "node:test";
import assert from "node:assert/strict";
import { runInboundConversationAutomation, kickInboundConversationAutomation } from "../services/comms-hub/inboundAutomationService.js";
import { CommsHubDelayedActionWorker } from "../services/comms-hub/workers/delayedActionWorker.js";
import { sendReplyDraft } from "../services/comms-hub/replyDraftService.js";

const inbound = (id) => ({ id, direction: "inbound", received_at: "2026-11-30T10:00:00.000Z" });

function fixture(options = {}) {
  const conversation = { id: "cnv-1", channel: "email", status: "open", messages: [inbound("inbound-1")], metadata: { accountKey: "info" } };
  const calls = { ai: 0, governance: [], delivery: [], scheduled: [] };
  const seenDeliveryKeys = new Set();
  const context = {
    config: { aiEnabled: true, autonomousRepliesEnabled: true, emailInitialReplyDelayEnabled: options.delay === true },
    now: () => new Date("2026-11-30T10:01:00.000Z"),
    repository: { async getConversation() { return structuredClone(conversation); } },
    operationsRepository: { async getConversationOperations() { return { operational_status: "open" }; } },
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
        if (seenDeliveryKeys.has(idempotencyKey)) return { duplicate: true, providerMessageId: "send-1" };
        seenDeliveryKeys.add(idempotencyKey);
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
  const send = (draftId, inboundMessageId) => sendReplyDraft({ context, draftId, autonomous: true, inboundMessageId, scheduledDelivery: true });
  assert.equal((await send("first", "inbound-1")).duplicate, false);
  assert.equal((await send("retried", "inbound-1")).duplicate, true);
  assert.deepEqual(calls.delivery.map(({ draftId }) => draftId), ["first"]);

  conversation.messages.push({ id: "answer-1", direction: "outbound" }, inbound("inbound-2"));
  assert.equal((await send("next", "inbound-2")).duplicate, false);
  assert.equal(calls.delivery.length, 2);
  assert.notEqual(calls.delivery[0].idempotencyKey, calls.delivery[1].idempotencyKey);
});

test("operator send is recorded against the linked intelligence decision", async () => {
  const { context, calls } = fixture();
  const outcomes = [];
  context.intelligenceLedger = { enabled: true, async recordOutcome(event) { outcomes.push(event); } };
  context.aiRepository.getDraft = async (id) => ({ id, conversation_id: "cnv-1", status: "draft", body_text: "Reviewed fixture",
    metadata_json: JSON.stringify({ smartLayers: { intelligenceDecisionId: "ind_fixture" } }) });

  await sendReplyDraft({ context, draftId: "draft-operator", reasonCategory: "tone" });

  assert.equal(calls.delivery.length, 1);
  assert.equal(outcomes.length, 2);
  assert.deepEqual(outcomes.map(({ eventType }) => eventType), ["delivery_accepted", "human_override"]);
  assert.ok(outcomes.every(({ decisionId }) => decisionId === "ind_fixture"));
  assert.equal(outcomes[0].trustClass, "system_observed");
  assert.equal(outcomes[1].trustClass, "operator_verified");
  assert.deepEqual(outcomes[1].metadata, { reasonCategory: "tone" });
});
