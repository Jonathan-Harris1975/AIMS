import test from "node:test";
import assert from "node:assert/strict";
import { CommsHubEmailService } from "../services/comms-hub/emailService.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";

function parsed(overrides = {}) {
  return {
    from: { address: "sender@example.com", name: "Sender" },
    to: [{ address: "info@jonathan-harris.online" }],
    cc: [],
    subject: "Customer enquiry",
    text: "Hello",
    html: "",
    messageId: "<m1@example.com>",
    inReplyTo: "",
    references: [],
    receivedAt: "2026-08-14T12:00:00.000Z",
    rawSha256: "abc",
    attachments: [{
      filename: "document.pdf",
      contentType: "application/pdf",
      buffer: Buffer.from("safe-test"),
      size: 9,
      sha256: "def",
    }],
    ...overrides,
  };
}

function context() {
  return {
    config: {
      emailEnabled: true,
      oneComEmailAccountKey: "info",
      oneComEmailAddress: "info@jonathan-harris.online",
      emailAddressRoles: {
        admin: { address: "admin@jonathan-harris.online", purpose: "service_admin", commsHubManaged: false },
        info: { address: "info@jonathan-harris.online", purpose: "customer_facing", commsHubManaged: true },
        newsletter: { address: "newsletter@jonathan-harris.online", purpose: "newsletter_delivery", commsHubManaged: false },
      },
      emailWorkflowEvaluationEnabled: false,
    },
    operationsRepository: {
      async findEmailThread() { return null; },
      async persistChannelMessage() { return { duplicate: false }; },
      async ensureConversationOperations() {},
      async upsertEmailThread() {},
      async addContactAlias() {},
      async indexSearchDocument() {},
    },
    repository: {
      async getConversation() { return null; },
      async markAttachmentStatus() {},
    },
    attachmentService: {
      async ingest() { return { quarantined: false }; },
    },
    workflowEngineService: {
      async evaluate() { throw new Error("workflow evaluation must remain off during channel setup"); },
    },
  };
}

test("info@ is the managed customer-facing Comms Hub mailbox", async () => {
  const c = context();
  let saved;
  c.operationsRepository.persistChannelMessage = async (value) => { saved = value; return { duplicate: false }; };
  const result = await new CommsHubEmailService({ context: c }).persistFetched({ uid: 501, parsed: parsed(), mailbox: "INBOX" });
  assert.equal(result.workflow, "email_inbox");
  assert.equal(result.managedAddress, "info@jonathan-harris.online");
  assert.equal(saved.conversation.metadata.mailboxRole, "customer_facing");
  assert.equal(result.attachments[0].status, "stored");
});

test("inbound email records an opaque continuation outcome when ledger capture is enabled", async () => {
  const c = context();
  const outcomes = [];
  c.intelligenceLedger = { enabled: true, recordConversationOutcome: async (event) => { outcomes.push(event); return true; } };
  const result = await new CommsHubEmailService({ context: c }).persistFetched({ uid: 505, parsed: parsed(), mailbox: "INBOX" });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].conversationId, result.conversationId);
  assert.equal(outcomes[0].eventType, "visitor_continued");
  assert.equal(outcomes[0].sourceRef, result.messageId);
  assert.equal(Object.hasOwn(outcomes[0], "bodyText"), false);
});

test("quarantined attachment does not discard the parent info@ email", async () => {
  const c = context();
  c.attachmentService.ingest = async () => {
    throw Object.assign(new Error("infected"), { code: "attachment_infected", failureClass: "permanent" });
  };
  const result = await new CommsHubEmailService({ context: c }).persistFetched({ uid: 502, parsed: parsed(), mailbox: "INBOX" });
  assert.equal(result.workflow, "email_inbox");
  assert.equal(result.attachments[0].status, "quarantined");
  assert.equal(result.attachments[0].error, "attachment_infected");
});

test("email role map manages only info and marks admin/newsletter outside automation", () => {
  const env = {
    COMMS_HUB_ENABLED: "false",
    COMMS_HUB_EMAIL_PRIMARY_ADDRESS: "info@jonathan-harris.online",
    COMMS_HUB_EMAIL_ADMIN_ADDRESS: "admin@jonathan-harris.online",
    COMMS_HUB_EMAIL_NEWSLETTER_ADDRESS: "newsletter@jonathan-harris.online",
  };
  const cfg = loadCommsHubConfig(env);
  assert.equal(cfg.emailAddressRoles.info.commsHubManaged, true);
  assert.equal(cfg.emailAddressRoles.admin.commsHubManaged, false);
  assert.equal(cfg.emailAddressRoles.admin.automationExcluded, true);
  assert.equal(cfg.emailAddressRoles.newsletter.commsHubManaged, false);
  assert.equal(cfg.emailAddressRoles.newsletter.automationExcluded, true);
  assert.equal(cfg.emailAddressRoles.newsletter.purpose, "newsletter_delivery");
});

test("clean scanned attachment does not block automated email reply generation", async () => {
  const c = context();
  let analysed = 0;
  let sent = 0;
  c.config.emailWorkflowEvaluationEnabled = true;
  c.config.aiEnabled = true;
  c.config.autonomousRepliesEnabled = true;
  c.workflowEngineService.evaluate = async () => ({ ok: true });
  const messages = [];
  c.operationsRepository.persistChannelMessage = async ({ message }) => {
    messages.push({ id: message.id, direction: "inbound" });
    return { duplicate: false };
  };
  c.repository.getConversation = async (id) => ({ id, channel: "email", status: "open", metadata: { accountKey: "info" }, messages });
  c.operationsRepository.getConversationOperations = async () => ({ operational_status: "open", owner_type: null });
  c.aiWorkflowService = { async analyseConversation() { analysed += 1; return { draft: { id: "draft-clean", requiresApproval: false } }; } };
  c.governanceService = { async attemptAutonomousReply() { sent += 1; return { ok: true }; } };
  c.notificationService = { async create() { throw new Error("clean attachment must not create review warning"); } };

  const result = await new CommsHubEmailService({ context: c }).persistFetched({ uid: 503, parsed: parsed({ messageId: "<clean@example.com>" }), mailbox: "INBOX" });
  assert.equal(result.attachments[0].status, "stored");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(analysed, 1);
  assert.equal(sent, 1);
});

test("attachment that cannot be cleanly scanned pauses automation and creates an internal warning", async () => {
  const c = context();
  let analysed = 0;
  const notifications = [];
  c.config.emailWorkflowEvaluationEnabled = true;
  c.config.aiEnabled = true;
  c.config.autonomousRepliesEnabled = true;
  c.workflowEngineService.evaluate = async () => ({ ok: true });
  c.repository.getConversation = async (id) => ({ id, channel: "email", status: "open", metadata: { accountKey: "info" }, messages: [] });
  c.operationsRepository.getConversationOperations = async () => ({ operational_status: "open", owner_type: null });
  c.aiWorkflowService = { async analyseConversation() { analysed += 1; return { draft: { id: "draft-blocked", requiresApproval: false } }; } };
  c.governanceService = { async attemptAutonomousReply() { throw new Error("must not send"); } };
  c.notificationService = { async create(value) { notifications.push(value); return value; } };
  c.attachmentService.ingest = async () => { throw Object.assign(new Error("scan unavailable"), { code: "attachment_scan_unavailable", failureClass: "temporary" }); };

  const result = await new CommsHubEmailService({ context: c }).persistFetched({ uid: 504, parsed: parsed({ messageId: "<blocked@example.com>" }), mailbox: "INBOX" });
  assert.equal(result.attachments[0].status, "quarantined");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(analysed, 0);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].title, /attachment requires review/i);
});
