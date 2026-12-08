import test from "node:test";
import assert from "node:assert/strict";
import { CommsHubFollowUpWorker } from "../services/comms-hub/workers/followUpWorker.js";
import { buildConversationalIntelligence } from "../services/comms-hub/conversationalIntelligenceService.js";
import { kickInboundConversationAutomation, runInboundConversationAutomation } from "../services/comms-hub/inboundAutomationService.js";

test("inbound automation analyses and sends only an eligible no-approval draft", async () => {
  const calls = [];
  const inbound = { id: "msg-1", direction: "inbound" };
  const context = {
    config: { aiEnabled: true, autonomousRepliesEnabled: true },
    repository: { async getConversation(id) { return { id, messages: [inbound] }; } },
    aiWorkflowService: {
      async analyseConversation(conversationId, options) {
        calls.push(["analyse", conversationId, options]);
        return { draft: { id: "draft-1", requiresApproval: false } };
      },
    },
    governanceService: {
      async attemptAutonomousReply(input, identity) {
        calls.push(["send", input, identity]);
        return { ok: true };
      },
    },
  };
  const result = await runInboundConversationAutomation({ context, conversationId: "cnv-1", actor: "test-automation" });
  assert.equal(result.sent, true);
  assert.equal(calls[0][0], "analyse");
  assert.equal(calls[1][0], "send");
  assert.equal(calls[1][2].actor, "test-automation");
});

test("inbound automation stops before send when the draft requires approval", async () => {
  let sent = false;
  const context = {
    config: { aiEnabled: true, autonomousRepliesEnabled: true },
    repository: { async getConversation(id) { return { id, messages: [{ id: "msg-2", direction: "inbound" }] }; } },
    aiWorkflowService: { async analyseConversation() { return { draft: { id: "draft-2", requiresApproval: true } }; } },
    governanceService: { async attemptAutonomousReply() { sent = true; } },
  };
  const result = await runInboundConversationAutomation({ context, conversationId: "cnv-2" });
  assert.equal(result.reason, "approval_required");
  assert.equal(sent, false);
});

test("email automation creates an internal warning when a draft requires human approval", async () => {
  const notifications = [];
  const context = {
    config: { aiEnabled: true, autonomousRepliesEnabled: true },
    repository: {
      async getConversation() {
        return { id: "cnv-email-approval", channel: "email", metadata: { accountKey: "info" }, messages: [{ id: "email-1", direction: "inbound" }] };
      },
    },
    aiWorkflowService: {
      async analyseConversation() {
        return { draft: { id: "draft-email-approval", requiresApproval: true } };
      },
    },
    governanceService: { async attemptAutonomousReply() { throw new Error("must not send"); } },
    notificationService: {
      async create(value) {
        notifications.push(value);
        return value;
      },
    },
  };

  const result = await runInboundConversationAutomation({ context, conversationId: "cnv-email-approval" });

  assert.equal(result.reason, "approval_required");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "Email reply approval required");
  assert.equal(notifications[0].severity, "warning");
  assert.equal(notifications[0].emailRequested, false);
  assert.match(notifications[0].idempotencySeed, /draft-email-approval/);
});


test("inbound automation skips legacy Admin/Newsletter email conversations before AI or governance", async () => {
  for (const accountKey of ["admin", "newsletter"]) {
    let analysed = false;
    let sent = false;
    const context = {
      config: { aiEnabled: true, autonomousRepliesEnabled: true },
      repository: {
        async getConversation() {
          return { id: `cnv-${accountKey}`, channel: "email", metadata: { accountKey } };
        },
      },
      aiWorkflowService: { async analyseConversation() { analysed = true; } },
      governanceService: { async attemptAutonomousReply() { sent = true; } },
    };
    const result = await runInboundConversationAutomation({ context, conversationId: `cnv-${accountKey}` });
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "email_account_outside_comms_hub_automation");
    assert.equal(result.accountKey, accountKey);
    assert.equal(analysed, false);
    assert.equal(sent, false);
  }
});


test("inbound automation failure is converted into a durable delayed retry", async () => {
  const scheduled = [];
  const context = {
    config: { aiEnabled: true, autonomousRepliesEnabled: true },
    repository: { async getConversation(id) { return { id, messages: [{ id: "msg-retry", direction: "inbound" }] }; } },
    aiWorkflowService: { async analyseConversation() { throw Object.assign(new Error("AI temporarily unavailable"), { code: "provider_timeout" }); } },
    governanceService: { async attemptAutonomousReply() { throw new Error("must not send"); } },
    operationsRepository: { async scheduleDelayedAction(value) { scheduled.push(value); return value; } },
  };
  const kicked = kickInboundConversationAutomation({ context, conversationId: "cnv-retry", actor: "email-inbound-automation", triggerMessageId: "msg-retry" });
  assert.equal(kicked, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].actionType, "recheck");
  assert.equal(scheduled[0].payload.inboundAutomationRetry, true);
  assert.equal(scheduled[0].payload.triggerMessageId, "msg-retry");
  assert.match(scheduled[0].idempotencyKey, /cnv-retry:msg-retry/);
});

test("explicit no-reply instruction stops automation before analysis and provider delivery", async () => {
  const context = {
    config: { aiEnabled: true, autonomousRepliesEnabled: true },
    repository: { async getConversation(id) { return { id, channel: "email", metadata: { accountKey: "info" },
      messages: [{ id: "no-reply", direction: "inbound", body_text: "This is a controlled test. Please do not send an automatic reply." }] }; } },
    aiWorkflowService: { async analyseConversation() { assert.fail("must not analyse or draft"); } },
    governanceService: { async attemptAutonomousReply() { assert.fail("must not send"); } },
  };
  const result = await runInboundConversationAutomation({ context, conversationId: "cnv-no-reply" });
  assert.equal(result.reason, "inbound_no_reply_requested");
  assert.equal(result.skipped, true);
});

test("scheduled follow-up yields to the latest inbound question and uses exact turn delivery", async () => {
  const calls = [];
  const conversation = { id: "cnv-follow", channel: "email", messages: [
    { id: "old-answer", direction: "outbound", body_text: "Here is the book." },
    { id: "new-question", direction: "inbound", body_text: "Is this book suitable for HR?" },
  ] };
  const context = {
    config: { aiEnabled: true, autonomousRepliesEnabled: true, followUpBatchSize: 1, followUpLeaseMs: 60000, followUpMaxAttempts: 3 },
    repository: { async getConversation() { return conversation; } },
    aiRepository: {
      async cancelResolvedFollowUps() { return 0; },
      async claimFollowUp() { return { id: "job-1", conversation_id: conversation.id, attempts: 1 }; },
      async completeFollowUp(data) { calls.push(["complete", data]); },
      async failFollowUp(data) { calls.push(["failed", data]); },
    },
    aiWorkflowService: { async analyseConversation(id, options) {
      calls.push(["analyse", options.operation]); return { draft: { id: "draft-1", requiresApproval: false } };
    } },
    governanceService: { async attemptAutonomousReply(data) { calls.push(["send", data]); return { ok: true }; } },
  };
  const result = await new CommsHubFollowUpWorker({ context }).runOnce();
  assert.equal(result.completed, 1);
  assert.deepEqual(calls[0], ["analyse", "analyse"]);
  assert.equal(calls[1][1].inboundMessageId, "new-question");
  assert.equal(calls[2][1].metadata.deliveryStatus, "inbound_answered");
});

test("vague involvement enquiry gets a focused clarification rather than a promotional fallback", () => {
  const result = buildConversationalIntelligence({ channel: "email", messages: [
    { direction: "inbound", subject: "Enquiry", body_text: "Hello, I would like to know how I can get involved with your work. Could you help me work out the right next step?" },
  ] });
  assert.equal(result.clarificationRequired, true);
  assert.equal(result.ambiguityKind, "vague_involvement");
  assert.match(result.clarificationQuestion, /case study.*podcast/);
});

test("book suitability follow-up resolves the prior recommendation and strips quoted history from the current request", () => {
  const result = buildConversationalIntelligence({ channel: "email", messages: [
    { direction: "outbound", body_text: "AI Literacy for the Modern Workplace is suitable for HR." },
    { direction: "inbound", subject: "Re: book enquiry", body_text: "Thanks. Is this book suitable for non-technical staff?\n\nOn Tue, 8 Dec wrote:\n> Old response" },
  ] });
  assert.equal(result.contextResolved, true);
  assert.match(result.resolvedQuery, /AI Literacy for the Modern Workplace/);
  assert.doesNotMatch(result.latestText, /Old response/);
});
