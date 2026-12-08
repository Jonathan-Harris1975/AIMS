import { CommsHubError } from "../errors.js";

const BLOCKED_OPERATIONAL_STATUSES = new Set([
  "snoozed",
  "resolved",
  "blocked",
  "quarantined",
  "archived",
]);

const BLOCKED_CONVERSATION_STATUSES = new Set([
  "closed",
  "quarantined",
]);

function clean(value) {
  return String(value || "").trim().toLowerCase();
}

export function conversationReplyState({ conversation, operations } = {}) {
  const operationalStatus = clean(operations?.operational_status);
  const conversationStatus = clean(conversation?.status);
  const blockedByOperationalStatus = BLOCKED_OPERATIONAL_STATUSES.has(operationalStatus);
  const blockedByConversationStatus = BLOCKED_CONVERSATION_STATUSES.has(conversationStatus);
  return Object.freeze({
    allowed: !(blockedByOperationalStatus || blockedByConversationStatus),
    operationalStatus: operationalStatus || null,
    conversationStatus: conversationStatus || null,
    blockedByOperationalStatus,
    blockedByConversationStatus,
  });
}

export function assertConversationReplyAllowed({ conversation, operations } = {}) {
  const state = conversationReplyState({ conversation, operations });
  if (state.allowed) return state;
  const status = state.blockedByOperationalStatus ? state.operationalStatus : state.conversationStatus;
  throw new CommsHubError(409, "conversation_reply_blocked", `Conversation is not sendable while status is '${status || "closed"}'.`, {
    failureClass: "permanent",
    publicMessage: "Reopen this conversation before sending a reply.",
    details: state,
  });
}

// getConversation returns messages oldest first. A newer burst is one turn;
// after an outbound message, an old delivery job must not answer that turn again.
export function autonomousInboundTurn(conversation, expectedMessageId = "") {
  const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
  const latest = messages.findLast((message) => message?.direction === "inbound" || message?.direction === "outbound");
  if (!latest) return { messageId: null, reason: "no_inbound_turn" };
  if (latest.direction === "outbound") return { messageId: null, reason: "inbound_turn_already_answered" };
  // A direct no-reply request is a safe no-send outcome, not a question.
  // Ignore quoted history: only the sender's current unquoted turn is relevant.
  const currentText = String(latest.body_text || latest.body || "").split(/\r?\
/).filter(line => !/^\s*>/.test(line)).join("\
").split(/\
(?:On .{0,250}wrote:|-----Original Message-----)/i)[0];
  if (/\b(?:(?:please\s+)?(?:do not|don[’']t|dont)\s+(?:send\s+(?:me\s+)?(?:an?\s+)?(?:automatic\s+|automated\s+)?reply|reply(?:\s+to\s+(?:me|this(?:\s+message)?))?|respond(?:\s+to\s+(?:me|this(?:\s+message)?))?)|no\s+(?:automatic\s+|automated\s+)?reply\s+(?:needed|required|necessary))\b/i.test(currentText)) {
    return { messageId: null, reason: "inbound_no_reply_requested" };
  }
  const messageId = String(latest.id || "");
  if (!messageId || (expectedMessageId && expectedMessageId !== "latest" && expectedMessageId !== messageId)) {
    return { messageId: null, reason: "inbound_turn_superseded" };
  }
  return { messageId, reason: null };
}

export default assertConversationReplyAllowed;
