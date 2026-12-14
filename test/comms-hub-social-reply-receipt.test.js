import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { CommsOperationsRepository } from "../services/comms-hub/repositories/commsOperationsRepository.js";
import { CommsHubRepository } from "../services/comms-hub/repositories/commsRepository.js";
import { normaliseZernioEvent } from "../services/comms-hub/domain/zernioWebhook.js";
import { processZernioWebhook } from "../services/comms-hub/socialService.js";
import { executeSocialAction } from "../services/comms-hub/socialActionsService.js";
import { CommsHubIntelligenceLedger } from "../services/comms-hub/intelligence/ledger.js";

const content = "Thanks for your question. Here is the verified explanation.";
const accountId = "account-1";
const rootCommentId = "root-comment-1";
const replyId = "confirmed-reply-1";

function database() {
  const db = new DatabaseSync(":memory:");
  for (const migration of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${migration}.sql`, import.meta.url), "utf8"));
  }
  return {
    db,
    query(sql, params = []) { return { success: true, results: db.prepare(sql).all(...params) }; },
    batch(items) { return items.map(({ sql, params = [] }) => this.query(sql, params)); },
  };
}

function makeEnvelope({ platform, type, outbound = false, status = null, mislabeled = false } = {}) {
  const author = outbound && !mislabeled;
  const sender = { id: author ? "business" : "reader", name: author ? "Business" : "Reader", isOwner: author };
  const account = { accountId, platform };
  const payload = type === "dm"
    ? { account, conversation: { platformConversationId: "thread-1", participantId: "reader" },
      message: { platformMessageId: outbound ? replyId : "customer-question-1", sender, text: status ? "" : mislabeled ? "Can I speak to a human?" : outbound ? content : "Can you explain this?" } }
    : { account, post: { platformPostId: "post-1" }, comment: { platformCommentId: outbound ? replyId : rootCommentId,
      message: outbound ? content : "Can you explain this?", from: sender, ...(outbound ? { parentId: rootCommentId } : {}) } };
  return {
    family: platform === "youtube" ? "video" : "meta", platform,
    eventId: `${platform}-${type}-${outbound ? "outbound" : "inbound"}-${status || "initial"}${mislabeled ? "-mislabeled" : ""}`,
    eventType: status || (type === "dm" ? (author ? "message.sent" : "message.received") : "comment.received"),
    receivedAt: new Date().toISOString(), payloadSha256: "fixture", payload,
  };
}

function event(options) {
  return normaliseZernioEvent(makeEnvelope(options), { correlationId: "fake-correlation", source: "webhook" });
}

async function setup({ platform, type, receipt }) {
  const d1 = database();
  const initial = event({ platform, type });
  const calls = [];
  const provider = async (value) => { calls.push(value); return receipt; };
  const context = {
    config: { socialMonitorOnly: false },
    repository: new CommsHubRepository(d1),
    operationsRepository: new CommsOperationsRepository(d1),
    zernio: { [initial.family]: { sendMessage: provider, replyToComment: provider, privateReplyToComment: provider } },
  };
  await context.repository.persistZernioEvent(initial);
  await context.operationsRepository.ensureConversationOperations(initial.conversationId, "fixture", initial.receivedAt);
  const key = "social-confirmed-reply-001";
  const reply = (body = { message: content }) => executeSocialAction({
    context, conversationId: initial.conversationId, action: "reply", body, idempotencyKey: key,
  });
  const outbound = async () => (await context.repository.getConversation(initial.conversationId)).messages.filter((row) => row.direction === "outbound");
  return { calls, context, reply, outbound, d1, key, initial };
}

for (const [platform, type] of [["facebook", "dm"], ["instagram", "dm"], ["facebook", "comment"], ["instagram", "comment"], ["youtube", "comment"]]) {
  test(`${platform} ${type}: confirmed response enters the correct transcript and its eventual echo deduplicates`, async () => {
    const receipt = { success: true, data: type === "dm" ? { messageId: replyId } : { commentId: replyId, isReply: true } };
    const { calls, context, outbound, reply } = await setup({ platform, type, receipt });
    assert.equal((await reply()).duplicate, false);
    const echo = event({ platform, type, outbound: true });
    const beforeEcho = await outbound();
    assert.equal(beforeEcho.length, 1);
    assert.equal(beforeEcho[0].id, echo.messageId);
    assert.equal(beforeEcho[0].provider_message_id, echo.providerMessageId);
    assert.equal(beforeEcho[0].body_text, content);
    assert.equal(JSON.parse(beforeEcho[0].metadata_json).deliveryStatus, "submitted");
    await context.repository.persistZernioEvent(echo);
    assert.equal((await outbound()).length, 1);
    assert.equal((await reply()).duplicate, true);
    assert.equal(calls.length, 1);
    if (type === "dm") {
      await context.repository.persistZernioEvent(event({ platform, type, outbound: true, status: "message.delivered", mislabeled: true }));
      assert.equal(JSON.parse((await outbound())[0].metadata_json).deliveryStatus, "delivered");
    }
  });
}

test("an ambiguous success never invents a social receipt or replays the provider request", async () => {
  const { calls, d1, key, outbound, reply } = await setup({ platform: "instagram", type: "dm", receipt: { success: true, data: {} } });
  await assert.rejects(() => reply(), (error) => error.code === "social_reply_receipt_unconfirmed" && error.deliveryUncertain === true);
  assert.deepEqual(await outbound(), []);
  const persisted = d1.db.prepare("SELECT status FROM comms_hub_social_outbound_actions WHERE idempotency_key = ?").get(key);
  assert.equal(persisted.status, "reconciliation_required");
  await assert.rejects(() => reply());
  assert.equal(calls.length, 1);
});

test("outbound provider delivery status reconciles against the hashed operator reply receipt", async () => {
  const { context, d1, initial, reply } = await setup({
    platform: "instagram", type: "dm", receipt: { success: true, data: { messageId: replyId } },
  });
  context.intelligenceLedger = new CommsHubIntelligenceLedger({ d1, enabled: true });
  await reply({ message: content, reasonCategory: "tone" });
  const sent = d1.db.prepare(`SELECT decision_id FROM comms_hub_outcome_events WHERE event_type='operator_sent'`).get();
  assert.ok(sent?.decision_id);
  const envelope = makeEnvelope({ platform: "instagram", type: "dm", outbound: true, status: "message.delivered", mislabeled: true });
  await processZernioWebhook({ envelope, correlationId: "delivery-status-fixture", context });
  const delivered = d1.db.prepare(`SELECT decision_id,event_type FROM comms_hub_outcome_events
    WHERE event_type='delivery_confirmed'`).get();
  assert.equal(delivered?.decision_id, sent.decision_id);
  assert.equal(delivered?.event_type, "delivery_confirmed");
  await processZernioWebhook({ envelope, correlationId: "delivery-status-replay", context });
  assert.equal(d1.db.prepare(`SELECT COUNT(*) AS count FROM comms_hub_outcome_events WHERE event_type='delivery_confirmed'`).get().count, 1);
  assert.equal((await context.operationsRepository.getConversationOperations(initial.conversationId)).operational_status, "open");
});

test("a private reply to a comment is never copied into the public comment transcript", async () => {
  const { outbound, reply } = await setup({ platform: "instagram", type: "comment", receipt: { success: true, data: { messageId: replyId } } });
  await reply({ message: content, private: true });
  assert.deepEqual(await outbound(), []);
});

test("an inbound-looking known outbound echo cannot reopen its archived conversation or schedule a human handoff", async () => {
  const { context, d1, initial, outbound, reply } = await setup({
    platform: "instagram", type: "dm", receipt: { success: true, data: { messageId: replyId } },
  });
  await reply();
  d1.db.prepare("UPDATE comms_hub_conversation_operations SET operational_status = 'archived' WHERE conversation_id = ?").run(initial.conversationId);
  let scheduled = 0;
  context.operationsRepository.scheduleDelayedAction = async () => { scheduled += 1; };
  context.config.aiEnabled = true;
  context.config.autonomousRepliesEnabled = true;
  const envelope = makeEnvelope({ platform: "instagram", type: "dm", outbound: true, mislabeled: true });
  const result = await processZernioWebhook({ envelope, correlationId: "echo-fixture", context });
  assert.equal(result.outboundEcho, true);
  assert.equal(result.event.direction, "outbound");
  assert.equal(scheduled, 0);
  assert.equal((await context.operationsRepository.getConversationOperations(initial.conversationId)).operational_status, "archived");
  assert.equal((await outbound())[0].body_text, content);
  const status = makeEnvelope({ platform: "instagram", type: "dm", outbound: true, status: "message.delivered", mislabeled: true });
  await processZernioWebhook({ envelope: status, correlationId: "status-fixture", context });
  assert.equal((await context.operationsRepository.getConversationOperations(initial.conversationId)).operational_status, "archived");
  assert.equal(JSON.parse((await outbound())[0].metadata_json).deliveryStatus, "delivered");
});

test("the exact receipt corrects a same-thread echo that arrived first", async () => {
  const { context, initial, outbound, reply } = await setup({
    platform: "instagram", type: "dm", receipt: { success: true, data: { messageId: replyId } },
  });
  const echo = event({ platform: "instagram", type: "dm", outbound: true, mislabeled: true });
  await context.repository.persistZernioEvent(echo);
  assert.equal((await outbound()).length, 0);
  await reply();
  const confirmed = await outbound();
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].id, echo.messageId);
  assert.equal(confirmed[0].body_text, content);
  assert.equal(JSON.parse(confirmed[0].metadata_json).verifiedProviderReceipt, true);
  await assert.rejects(() => context.repository.recordConfirmedSocialReply({
    conversationId: "another-conversation", id: echo.messageId, providerMessageId: echo.providerMessageId,
    subject: "Unrelated", bodyText: "Unrelated", at: new Date().toISOString(),
  }), { code: "social_reply_identity_conflict" });
  assert.equal((await context.repository.getConversation(initial.conversationId)).messages.find((message) => message.id === echo.messageId).body_text, content);
});
