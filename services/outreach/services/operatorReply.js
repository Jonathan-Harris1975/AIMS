import { randomUUID } from "node:crypto";
import { warn } from "../../../logger.js";
import { booleanValue } from "../../comms-hub/config.js";
import { roleAllows } from "../../comms-hub/domain/rbac.js";
import { stableId } from "../../comms-hub/domain/ids.js";
import { CommsHubError } from "../../comms-hub/errors.js";
import { BookFeatureRepository } from "../bookFeature/repository.js";
import { checkCurrentContactAssessment } from "../bookFeature/contactEligibility.js";
import { currentOutreachReplyText, describeOutreachInboundTurn } from "../bookFeature/inboundLifecycle.js";
import { OutreachRepository } from "./outreachRepository.js";

const value = (input) => String(input || "").trim().toLowerCase();
const metadata = (row) => {
  if (row?.metadata && typeof row.metadata === "object") return row.metadata;
  try { return JSON.parse(row?.metadata_json || "{}") || {}; } catch { return {}; }
};

const deny = (code, message) => new CommsHubError(409, code, message, { failureClass: "permanent", publicMessage: message });

export function outreachExactTurnKey(conversationId, messageId) {
  return `outreach-turn:${stableId("msg", conversationId, messageId)}`;
}

function outreachPilotReplyEnabled(mode, env) {
  return mode?.effective === "pilot" && !mode.killSwitch && Boolean(mode.approvalActor) &&
    booleanValue(env.OUTREACH_SEND_ENABLED, false) && booleanValue(env.OUTREACH_AUTOMATION_ENABLED, true);
}

// A composer hint only. Submitting still rechecks the full durable policy,
// lawful basis, exact recipient, latest turn, identity and suppression.
export async function describeOutreachOperatorComposer({ context, conversation, env = process.env }) {
  if (conversation?.channel !== "email" || !String(conversation.workflow || "").startsWith("outreach_")) return null;
  if (!["outreach_guest_article", "outreach_book_feature"].includes(conversation.workflow)) return { messageId: null };
  const mode = await new BookFeatureRepository(context.d1).mode(env).catch(() => null);
  if (!outreachPilotReplyEnabled(mode, env)) return { messageId: null };
  const latest = (conversation.messages || []).filter((item) => ["inbound", "outbound"].includes(item.direction)).at(-1);
  return { messageId: latest?.direction === "inbound" && latest.id ? latest.id : null };
}

export async function prepareOutreachOperatorReply({ verifiedOperator, ...options }) {
  if (verifiedOperator?.strategy !== "delegated-hmac" || !verifiedOperator.actor || !roleAllows(verifiedOperator.role, "send_reply")) {
    throw new CommsHubError(403, "outreach_operator_identity_required", "Outreach replies require a verified operator identity.");
  }
  return prepareOutreachReplyAdmission({ ...options, actor: verifiedOperator.actor, actorRole: verifiedOperator.role,
    action: "outreach_operator_reply_handoff" });
}

async function prepareOutreachReplyAdmission({ context, conversation, actor, actorRole, action, messageId,
  env = process.env, now = () => new Date(), checkAssessment = checkCurrentContactAssessment }) {
  if (!messageId) throw deny("outreach_reply_message_required", "Confirm the latest inbound message before replying.");
  if (!["outreach_guest_article", "outreach_book_feature"].includes(conversation.workflow)) {
    throw deny("outreach_controlled_reply_blocked", "Controlled test mailboxes do not permit an extra outbound reply.");
  }
  const controls = new BookFeatureRepository(context.d1, { now });
  const outreach = new OutreachRepository(context.d1);
  const currentMode = await controls.mode(env);
  const canSend = (mode) => outreachPilotReplyEnabled(mode, env);
  if (!canSend(currentMode)) throw deny("outreach_operator_dispatch_disabled", "Outreach reply delivery is not enabled in the current mode.");

  function currentTurnRecipient(current) {
    if (current?.channel !== "email" || current.workflow !== conversation.workflow) return null;
    const recipient = value(current.contact?.primary_email);
    const messages = Array.isArray(current.messages) ? current.messages : [];
    const latest = messages.filter((item) => ["inbound", "outbound"].includes(item.direction)).at(-1);
    if (!recipient || latest?.id !== messageId || latest.direction !== "inbound" || value(latest.sender) !== recipient ||
        current.attachments?.some((item) => item.message_id === messageId && item.status !== "stored")) return null;
    const turn = describeOutreachInboundTurn(latest.body_text);
    if (["opt_out", "decline", "bounce", "out_of_office", "malformed"].includes(turn.category)) return null;
    return recipient;
  }

  async function admissible(current) {
    const recipient = currentTurnRecipient(current);
    if (!recipient) return null;
    let domain;
    let recipientType;
    let assessmentKey;
    let campaign;
    if (current.workflow === "outreach_guest_article") {
      const target = await outreach.getTargetByConversation(current.id);
      if (!target || value(target.email) !== recipient || !target.last_sent_at ||
          ["opt_out", "decline", "bounce", "paid_placement_declined"].includes(target.state)) return null;
      domain = value(target.domain);
      recipientType = target.recipient_type === "role" ? "role_address" : target.recipient_type === "named_business" ? "named_person" : null;
      campaign = "guest_article";
      assessmentKey = env.BOOK_FEATURE_LAWFUL_BASIS_ASSESSMENT_KEY;
    } else {
      const earlierIds = current.messages.filter((item) => item.direction === "outbound" && item.provider_message_id)
        .slice(-30).map(({ provider_message_id }) => provider_message_id);
      if (!earlierIds.length || !metadata(current).opportunityId) return null;
      const placeholders = earlierIds.map(() => "?").join(",");
      const result = await context.d1.query(`SELECT b.delivery_recipient,c.email,c.validation_expires_at,c.validation_result,c.eligibility_status,
        c.assessment_key,c.recipient_type,g.official_domain,o.state FROM book_feature_outbox b
        JOIN book_feature_opportunities o ON o.id=b.opportunity_id JOIN book_feature_contacts c ON c.id=b.contact_id
        JOIN book_feature_organisations g ON g.id=o.organisation_id
        WHERE b.opportunity_id=? AND b.status IN ('accepted','delivered') AND b.provider_message_id IN (${placeholders})
          AND lower(b.delivery_recipient)=? AND lower(c.email)=? LIMIT 1`,
      [metadata(current).opportunityId, ...earlierIds, recipient, recipient]);
      const linked = result?.results?.[0];
      if (!linked || ["suppressed", "declined", "blocked", "expired"].includes(linked.state) ||
          linked.eligibility_status !== "eligible" || linked.validation_result !== "valid" ||
          !(Date.parse(linked.validation_expires_at) > now().getTime())) return null;
      domain = value(linked.official_domain);
      recipientType = linked.recipient_type;
      assessmentKey = linked.assessment_key;
      campaign = "book_feature";
    }
    if (!domain || (await outreach.isSuppressed(recipient, domain)) ||
        !await checkAssessment({ domain, email: recipient, recipientType, campaign, assessmentKey, now: now() })) return null;
    return { recipient, domain };
  }

  const admitted = await admissible(conversation);
  if (!admitted) throw deny("outreach_operator_reply_ineligible", "This Outreach reply is no longer eligible or the recipient cannot be verified.");
  return {
    recipient: admitted.recipient,
    beforeProviderHandoff: async () => {
      const mode = await controls.mode(env);
      if (!canSend(mode) || mode.version !== currentMode.version ||
          (await admissible(await context.repository.getConversation(conversation.id)))?.recipient !== admitted.recipient) return false;
      await context.operationsRepository.recordAuditEvent({
        // Audit rows record each permitted attempt. Delivery deduplication
        // remains keyed to the original inbound turn, not this audit ID.
        id: randomUUID(),
        actor, actorRole, action,
        objectType: "message", objectId: messageId, conversationId: conversation.id, occurredAt: now().toISOString(),
        outcome: "success", details: { configurationVersion: mode.version, stage: "authorization_checked_not_delivered" },
      });
      // Assessment and audit use external storage. A stop or new turn during
      // those reads must still take effect before transport receives the body.
      const finalMode = await controls.mode(env);
      return canSend(finalMode) && finalMode.version === currentMode.version &&
        currentTurnRecipient(await context.repository.getConversation(conversation.id)) === admitted.recipient &&
        !await outreach.isSuppressed(admitted.recipient, admitted.domain);
    },
  };
}

const PRESS_MATERIAL = /\b(?:press kit|media kit|press materials|media materials)\b/i;
const EXACT_PRESS_QUESTION = /^(?:hi[,!.]?\s+)?(?:could|would|can) you (?:please )?(?:share|send|provide) (?:a |the |your )?(?:press kit|media kit|press materials|media materials)\?$/i;

export async function processAutomaticBookFeatureTurn({ context, conversationId, messageId, eventId, env = process.env,
  now = () => new Date(), checkAssessment = checkCurrentContactAssessment }) {
  const conversation = await context.repository.getConversation(conversationId);
  const message = conversation?.messages?.find((item) => item.id === messageId && item.direction === "inbound");
  if (conversation?.workflow !== "outreach_book_feature" || !message || !eventId || message.provider_message_id !== eventId) return { sent: false, reason: "not_matching_book_feature_turn" };
  const text = currentOutreachReplyText(message.body_text);
  if (!PRESS_MATERIAL.test(text) || !EXACT_PRESS_QUESTION.test(text) || describeOutreachInboundTurn(text).category !== "question") {
    return { sent: false, reason: "not_a_safe_automatic_book_reply" };
  }
  let admission;
  try {
    admission = await prepareOutreachReplyAdmission({ context, conversation, messageId, env, now, checkAssessment,
      actor: "outreach-book-feature", actorRole: "automation", action: "outreach_automatic_reply_handoff" });
  } catch (error) {
    if (error?.statusCode === 409) return { sent: false, reason: error.code };
    throw error;
  }
  const intelligenceDecisionId = stableId("outdec", conversationId, `book-feature-auto-reply:${messageId}`);
  const beforeProviderHandoff = async () => {
    const allowed = await admission.beforeProviderHandoff();
    if (!allowed || !context.intelligenceLedger?.enabled) return allowed;
    try {
      await context.intelligenceLedger.recordDecision({
        decisionKey: intelligenceDecisionId,
        service: "outreach_book_feature",
        conversationId,
        contactId: conversation.contact_id || null,
        channel: "email",
        decisionKind: "automatic_reply",
        decisionVersion: "book-feature-press-material-v1",
        policyVersion: "exact-press-question-v1",
        intent: "book_feature",
        proposedAction: "outreach_reply",
        confidence: 1,
        eligible: true,
        featureSnapshot: { clarificationRequired: false, recipientEligible: true, lawfulBasisApproved: true, policyMatched: true },
      });
    } catch (error) {
      // Ledger capture is observational and must not change the established dispatch decision.
      // Provider and message content are deliberately excluded from this diagnostic.
      warn("outreach.intelligenceLedger.captureFailed", { code: String(error?.code || error?.name || "ledger_error").slice(0, 80) });
    }
    return allowed;
  };
  const receipt = await context.emailService.send({
    conversationId, bodyText: "Thanks for asking. Which would be most useful for your feature: a cover image, a short synopsis or an author bio?",
    recipients: [admission.recipient], idempotencyKey: outreachExactTurnKey(conversationId, messageId),
    scheduledDelivery: true, beforeProviderHandoff,
  });
  if (context.intelligenceLedger?.enabled) {
    try {
      await context.intelligenceLedger.recordOutcome({ decisionId: intelligenceDecisionId,
        eventType: receipt?.providerMessageId ? "auto_sent" : "delivery_unknown",
        sourceType: "provider_handoff", sourceRef: receipt?.providerMessageId || messageId });
    } catch (error) {
      warn("outreach.intelligenceLedger.outcomeFailed", { code: String(error?.code || error?.name || "ledger_error").slice(0, 80) });
    }
  }
  if (receipt?.providerMessageId) {
    await context.d1.query(`UPDATE outreach_inbound_events SET action_json=json_patch(action_json, ?)
      WHERE provider_event_id=? AND authenticated=1 AND category='question'`,
    [JSON.stringify({ automaticReply: true, action: "automatic_reply_provider_accepted" }), eventId]);
  }
  return { sent: receipt?.duplicate !== true && Boolean(receipt?.providerMessageId), duplicate: receipt?.duplicate === true,
    accepted: Boolean(receipt?.providerMessageId) };
}
