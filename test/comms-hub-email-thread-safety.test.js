import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { CommsOperationsRepository } from "../services/comms-hub/repositories/commsOperationsRepository.js";
import { CommsHubRepository } from "../services/comms-hub/repositories/commsRepository.js";
import { CommsHubEmailService } from "../services/comms-hub/emailService.js";
import { CommsHubDelayedActionWorker } from "../services/comms-hub/workers/delayedActionWorker.js";

import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";

function setup() {
  const db = new DatabaseSync(":memory:");
  for (const migration of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${migration}.sql`, import.meta.url), "utf8"));
  }
  const d1 = {
    query(sql, params = []) {
      const statement = validateStatement({ sql, params });
      return { success: true, results: db.prepare(statement.sql).all(...statement.params) };
    },
    batch(items) { return items.map(({ sql, params = [] }) => this.query(sql, params)); },
  };
  const sent = [];
  const workflows = [];
  const notifications = [];
  const context = {
    config: { emailEnabled: true, oneComEmailAddress: "info@example.com", oneComEmailAccountKey: "info", oneComMailbox: "INBOX" },
    repository: new CommsHubRepository(d1),
    operationsRepository: new CommsOperationsRepository(d1),
    workflowEngineService: { async evaluate(value) { workflows.push(value); } },
    notificationService: { async create(value) { notifications.push(value); } },
    oneComMail: { async sendMessage(value) { sent.push(value); return { messageId: "<smtp-receipt@example.com>" }; } },
  };
  return { db, context, sent, notifications, workflows, service: new CommsHubEmailService({ context }) };
}

function parsed({ sender = "owner@example.com", messageId = "<root@example.com>", inReplyTo = "", references = [] } = {}) {
  return {
    from: { address: sender }, to: [{ address: "info@example.com" }], cc: [], references, inReplyTo, messageId,
    subject: "Support request", text: "Example enquiry", html: null, receivedAt: "2026-11-30T10:00:00.000Z", rawSha256: "fixture", attachments: [],
  };
}

test("a new sender claiming the same References cannot replace or inherit the original email contact", async () => {
  const { service, context, workflows, notifications, sent } = setup();
  const first = await service.persistFetched({ uid: 10, parsed: parsed(), automationEnabled: true });
  const foreign = await service.persistFetched({ uid: 11, parsed: parsed({
    sender: "second@example.net", messageId: "<foreign@example.net>", inReplyTo: "<root@example.com>", references: ["<root@example.com>"],
  }), automationEnabled: true });

  assert.equal(foreign.threadIdentityReviewRequired, true);
  assert.notEqual(first.conversationId, foreign.conversationId);
  const original = await context.repository.getConversation(first.conversationId);
  const isolated = await context.repository.getConversation(foreign.conversationId);
  assert.equal(original.contact.primary_email, "owner@example.com");
  assert.equal(isolated.contact.primary_email, "second@example.net");
  assert.equal(original.messages.length, 1);
  assert.equal(isolated.messages.length, 1);
  assert.equal(workflows.length, 1);
  assert.equal(notifications[0].title, "Email thread identity needs review");
  const followUp = await service.persistFetched({ uid: 12, parsed: parsed({
    sender: "second@example.net", messageId: "<followup@example.net>", inReplyTo: "<foreign@example.net>", references: ["<root@example.com>", "<foreign@example.net>"],
  }), automationEnabled: true });
  assert.equal(followUp.conversationId, foreign.conversationId);
  assert.equal(followUp.threadIdentityReviewRequired, true);
  assert.equal(workflows.length, 1, "isolated follow-up must not re-enable automation");
  const olderReference = await service.persistFetched({ uid: 14, parsed: parsed({
    sender: "second@example.net", messageId: "<olderref@example.net>", inReplyTo: "<foreign@example.net>", references: ["<foreign@example.net>"],
  }), automationEnabled: true });
  assert.equal(olderReference.conversationId, foreign.conversationId);
  assert.equal(olderReference.threadIdentityReviewRequired, true);

  const legitimate = await service.persistFetched({ uid: 13, parsed: parsed({
    sender: "Owner@Example.com", messageId: "<legitimate@example.com>", inReplyTo: "<root@example.com>", references: ["<root@example.com>"],
  }), automationEnabled: true });
  assert.equal(legitimate.conversationId, first.conversationId, "case-insensitive author match preserves legitimate dialogue");
  assert.equal(workflows.length, 2);
  await assert.rejects(() => service.send({ conversationId: isolated.id, bodyText: "Draft", idempotencyKey: "test:isolated:send" }),
    { code: "email_thread_identity_review_required" });
  assert.equal(sent.length, 0);
});

for (const channel of ["email", "form"]) {
  test(`${channel}: SMTP accepted plus D1 write failure records an uncertain outcome with no resend`, async () => {
    const { service, context, db, sent } = setup();
    const input = await service.persistFetched({ uid: 10, parsed: parsed() });
    if (channel === "form") db.prepare("UPDATE comms_hub_conversations SET channel = 'form' WHERE id = ?").run(input.conversationId);
    context.operationsRepository.recordOutboundMessage = async () => { throw new Error("D1 unavailable after provider handoff"); };
    const method = channel === "email" ? "send" : "sendFormResponse";
    const request = { conversationId: input.conversationId, bodyText: "Fixture reply", idempotencyKey: "test:accepted:receipt", scheduledDelivery: true };
    await assert.rejects(() => service[method](request), (error) => {
      assert.equal(error.code, "email_success_persistence_failed");
      assert.equal(error.deliveryUncertain, true);
      return true;
    });
    const action = db.prepare("SELECT * FROM comms_hub_channel_outbound_actions WHERE idempotency_key = ?").get(request.idempotencyKey);
    assert.equal(action.status, "reconciliation_required");
    assert.equal(action.failure_class, "uncertain");
    assert.equal(action.provider_message_id, "<smtp-receipt@example.com>");
    await assert.rejects(() => service[method](request));
    assert.equal(sent.length, 1, "provider did not receive a blind resend");
  });
}

test("durable inbound worker cannot auto-retry work flagged uncertain", async () => {
  const failed = [];
  const context = {
    operationsRepository: { async failDelayedAction(value) { failed.push(value); } },
    quarantineService: { async quarantine() {} },
  };
  const worker = new CommsHubDelayedActionWorker({ context });
  worker.execute = async () => { throw Object.assign(new Error("Provider accepted; follow-up check needed"), {
    code: "email_success_persistence_failed", deliveryUncertain: true, failureClass: "uncertain",
  }); };
  const result = await worker.process({ id: "job-1", action_type: "recheck", attempts: 1, max_attempts: 8, payload_json: "{}" });
  assert.equal(result.status, "quarantined");
  assert.equal(failed[0].status, "quarantined");
  assert.equal(failed[0].failureClass, "uncertain");
});

test("an exact historical In-Reply-To outranks historical and direct References on another conversation", async () => {
  const { service, context, db } = setup();
  const threadA = await service.persistFetched({ uid: 1, parsed: parsed({ messageId: "<root-a@example.com>" }) });
  await service.persistFetched({ uid: 2, parsed: parsed({
    messageId: "<current-a@example.com>", inReplyTo: "<root-a@example.com>", references: ["<root-a@example.com>"],
  }) });
  const threadB = await service.persistFetched({ uid: 3, parsed: parsed({ messageId: "<root-b@example.com>" }) });
  await service.persistFetched({ uid: 4, parsed: parsed({
    messageId: "<current-b@example.com>", inReplyTo: "<root-b@example.com>", references: ["<root-b@example.com>"],
  }) });
  db.prepare("UPDATE comms_hub_email_threads SET updated_at=? WHERE conversation_id=?").run("2099-01-01", threadB.conversationId);
  const matched = await context.operationsRepository.findEmailThread({
    accountKey: "info", mailbox: "INBOX", providerThreadKey: "<root-b@example.com>", internetMessageId: "<root-a@example.com>",
  });
  assert.equal(matched.conversation_id, threadA.conversationId);
});
