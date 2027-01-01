import { checkCompetenceDeliveryGate } from "./intelligence/competenceControl.js";
import { checkAutonomousDeliveryBreaker, checkAutonomousInputPoison } from "./intelligence/autonomyCircuitBreaker.js";
import { CommsHubError } from "./errors.js";
import { stableId } from "./domain/ids.js";
import { requireApproval } from "./approvalService.js";
import { executeSocialAction } from "./socialActionsService.js";
import { buildFormRequestRecord } from "./formOrchestrationService.js";
import { isRetiredCommsChannel, isSocialChannel } from "./domain/channels.js";
import { assertConversationReplyAllowed, autonomousInboundTurn, inboundNoReplyRequested } from "./domain/replySafety.js";
import { businessHoursPolicy, conversationFirstInboundAt, timelyBusinessReplyAt, hasOutboundMessages, acceptanceTestReply } from "./domain/businessHours.js";
import { resolveConversationAutomationExclusion } from "./domain/automationScope.js";
import { assertFormAttachmentsSafe } from "./domain/attachmentReview.js";

function parseArray(value) { try { const parsed = JSON.parse(value || "[]"); return Array.isArray(parsed) ? parsed : []; } catch { return []; } }
function parseObject(value) { try { const parsed = JSON.parse(value || "{}"); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; } }

async function recordAutonomousReplyAudit(context, conversationId, draftId, audit) {
  if (!audit) return; // No backfilled historical receipt.
  const receipt = await context.operationsRepository.getAutonomousDeliveryReceipt({
    deliveryKey: audit.deliveryKey, conversationId, draftId, channel: audit.channel, policyKey: audit.policyKey,
  });
  if (receipt.id !== audit.providerReceiptId || receipt.completedAt !== audit.deliveryCompletedAt) {
    throw new CommsHubError(409, "autonomous_delivery_receipt_changed", "Exact autonomous provider receipt has changed.");
  }
  return context.auditService.record({
    actor: audit.actor, role: audit.role, action: "autonomous_reply_sent", objectType: "reply_draft",
    objectId: draftId, conversationId, idempotencyKey: audit.deliveryKey, idempotencySourceAt: audit.deliveryCompletedAt,
    details: { ...audit.details, policyKey: audit.policyKey, channel: audit.channel, deliveryKey: audit.deliveryKey,
      providerReceiptId: audit.providerReceiptId, deliveryCompletedAt: audit.deliveryCompletedAt, automated: true },
  });
}

export async function sendReplyDraft({ draftId, context, scheduledDelivery = false, autonomous = false, inboundMessageId = "", autonomousAudit = null }) {
  const draft = await context.aiRepository.getDraft(draftId);
  if (!draft) throw new CommsHubError(404, "reply_draft_not_found", "Reply draft was not found.");
  if (draft.status === "sent") {
    const metadata = draft.metadata || parseObject(draft.metadata_json);
    if (metadata.autonomous === true) {
      const sentConversation = await context.repository.getConversation(draft.conversation_id);
      await context.operationsRepository?.recordAutonomyOutcome?.({ conversationId: draft.conversation_id, channel: sentConversation?.channel, outcome: 'auto_sent',
        ledgerEnabled: context.config?.intelligenceLedgerEnabled === true,
        confidenceBand: metadata.smartLayers?.responseIntelligence?.confidenceBand,
        policyVersion: metadata.smartLayers?.responseIntelligence?.version,
        intentCode: metadata.smartLayers?.responseIntelligence?.intentCode,
        riskBand: draft.risk_level,
        confidenceScore: context.config?.intelligenceShadowEnabled === true ? metadata.smartLayers?.responseIntelligence?.confidence : null,
        sourceRef: stableId("src", "comms-send", draft.conversation_id, inboundMessageId || draft.id, "sent") });
    }
    if (metadata.autonomousReceiptAudit) {
      await recordAutonomousReplyAudit(context, draft.conversation_id, draft.id, metadata.autonomousReceiptAudit);
    }
    return { duplicate: true, draft };
  }
  if (["rejected", "quarantined", "pending_approval"].includes(draft.status)) {
    throw new CommsHubError(409, "reply_draft_not_sendable", `Reply draft is ${draft.status}.`, {
      publicMessage: "Reply draft is not ready to send.",
    });
  }
  const evidenceIds = parseArray(draft.evidence_ids_json);
  const draftMetadata = draft.metadata || parseObject(draft.metadata_json);
  if (draftMetadata?.security?.promptInjectionDetected && Number(draft.requires_approval) !== 1) {
    throw new CommsHubError(409, "reply_draft_security_approval_required", "A security-flagged AI draft cannot be sent without a scope-matched human approval.", {
      publicMessage: "This reply requires security review before it can be sent.",
    });
  }
  if (Number(draft.requires_approval) === 1) {
    await requireApproval({
      repository: context.aiRepository,
      approvalId: draft.approval_id,
      conversationId: draft.conversation_id,
      targetType: "reply_draft",
      targetId: draft.id,
      actionType: "send_reply",
      payload: { bodyText: draft.body_text, evidenceIds },
    });
  }
  const conversation = await context.repository.getConversation(draft.conversation_id);
  if (!conversation) throw new CommsHubError(404, "conversation_not_found", "Conversation was not found.");
  if (isRetiredCommsChannel(conversation.channel)) {
    return { skipped: true, sent: false, reason: "unsupported_comms_channel", draft };
  }
  const automationExclusion = await resolveConversationAutomationExclusion(context, conversation);
  if (automationExclusion) {
    throw new CommsHubError(409, "conversation_automation_excluded", `Email account ${automationExclusion.accountKey} is outside Comms Hub automation.`, {
      failureClass: "permanent",
      publicMessage: "This conversation belongs to a mailbox that is intentionally outside AIMS automation.",
    });
  }
  const operations = await context.operationsRepository.getConversationOperations(conversation.id);
  assertConversationReplyAllowed({ conversation, operations });
  // Scheduled drafts must honour current disablement/takeover, rather than the
  // configuration and ownership that were assessed when the draft was queued.
  const recordHold = async (reason) => context.operationsRepository?.recordAutonomyOutcome?.({
    conversationId: conversation.id, channel: conversation.channel, outcome: 'held_for_review', reason,
    ledgerEnabled: context.config?.intelligenceLedgerEnabled === true,
    sourceRef: stableId("src", "comms-send", draft.id, "hold", reason),
  });
  if (autonomous) {
    const disabled = context.config?.autonomousRepliesEnabled === false || context.config?.aiEnabled === false;
    if (disabled || operations?.owner_type === 'person') {
      await recordHold(disabled ? 'automation_disabled' : 'approval_required');
      throw new CommsHubError(409, disabled ? 'autonomous_replies_disabled' : 'autonomous_reply_human_assigned',
        disabled ? 'Autonomous replies are disabled.' : 'Autonomous replies are paused while a person owns this conversation.', {
          failureClass: 'recoverable', publicMessage: 'This conversation requires operator review before autonomous delivery.',
        });
    }
  }

  if (autonomous && inboundNoReplyRequested(conversation)) return { skipped: true, reason: 'inbound_no_reply_requested', draft };
  if (autonomous && inboundMessageId) {
    const turn = autonomousInboundTurn(conversation, inboundMessageId);
    if (turn.reason) return { skipped: true, reason: turn.reason, draft };
  }
  // A retry can build a new AI draft. Deduplicate at provider handoff by
  // conversation turn, not by whichever draft attempt happened to win.
  const deliveryKey = autonomous && inboundMessageId
    ? `auto-inbound-reply:${conversation.id}:${inboundMessageId}`
    : `ai-draft:${draft.id}`;

  const immediateAcceptanceTest = acceptanceTestReply(conversation, typeof context.now === 'function' ? context.now() : new Date());
  const shouldDelayInitialEmail = !immediateAcceptanceTest && !scheduledDelivery && conversation.channel === 'email' &&
    context.config?.emailInitialReplyDelayEnabled && !hasOutboundMessages(conversation);
  const shouldDelayFormReply = !immediateAcceptanceTest && !scheduledDelivery && conversation.channel === 'form' && context.config?.formReplyDelayEnabled && !hasOutboundMessages(conversation);
  if (shouldDelayInitialEmail || shouldDelayFormReply) {
    const policy = businessHoursPolicy(context.config);
    const now = typeof context.now === 'function' ? context.now() : new Date();
    const dueAt = timelyBusinessReplyAt({
      receivedAt: conversationFirstInboundAt(conversation),
      seed: `${conversation.id}:${conversation.channel === 'form' ? 'jotform-processed-reply' : 'initial-email-reply'}`,
      ...policy,
      now,
    }).toISOString();
    const delayed = await context.workflowEngineService.schedule({
      conversationId: conversation.id,
      actionType: 'reply_draft',
      dueAt,
      payload: { draftId: draft.id, autonomous, ...(inboundMessageId ? { inboundMessageId } : {}) },
      idempotencyKey: autonomous && inboundMessageId ? `business:${deliveryKey}` : `business-reply-draft:${draft.id}`,
      maxAttempts: 8,
    }, { actor: 'business-reply-scheduler', role: 'admin' });
    return { duplicate: false, scheduled: true, dueAt: delayed?.due_at || dueAt, delayedActionId: delayed?.id || null, draft };
  }

  let delivery;
  // Re-read the current lifecycle at dispatch, including delayed dispatch. A
  // reviewed/approved manual draft still follows its scope-matched approval.
  if (Number(draft.requires_approval) !== 1) await assertFormAttachmentsSafe(context, conversation);
  const cell = draftMetadata.smartLayers?.responseIntelligence || {};
  const breaker = autonomous ? await checkAutonomousDeliveryBreaker(context, conversation.channel)
    || await checkAutonomousInputPoison(context, {channel:conversation.channel,messages:conversation.messages,security:draftMetadata.security})
    || await checkCompetenceDeliveryGate(context,{channel:conversation.channel,intent:cell.intentCode,risk:draft.risk_level,policyVersion:cell.version}) : null;
  if (breaker) {
    await recordHold("safety_or_conduct");
    return { skipped:true, sent:false, reason:"intelligence_circuit_breaker", breaker, draft };
  }
  let custody = null;
  if (autonomous) {
    if (!context.auditService?.record || !context.operationsRepository?.getAutonomousDeliveryReceipt) {
      throw new CommsHubError(503, "autonomous_delivery_custody_unavailable", "Durable autonomous delivery custody is unavailable.");
    }
    if (conversation.channel !== "form" && !autonomousAudit?.policyKey) {
      throw new CommsHubError(409, "autonomous_delivery_policy_missing", "Current autonomous policy must admit a governed provider handoff.");
    }
    custody = { draftId: draft.id, policyKey: autonomousAudit?.policyKey || null };
  }
  if (isSocialChannel(conversation.channel)) {
    delivery = await executeSocialAction({
      conversationId: conversation.id,
      action: "reply",
      body: { message: draft.body_text },
      idempotencyKey: deliveryKey,
      context, autonomousCustody: custody,
    });
  } else if (context.replyDelivery?.send) {
    delivery = await context.replyDelivery.send({ conversation, draft, idempotencyKey: deliveryKey, scheduledDelivery, autonomousCustody: custody });
  } else {
    throw new CommsHubError(501, "reply_delivery_adapter_unavailable", "No delivery adapter is configured for this conversation channel.", {
      failureClass: "permanent",
      publicMessage: "This reply is drafted but its channel delivery adapter is not configured.",
    });
  }

  const sentAt = new Date().toISOString();
  let receiptAudit = null;
  if (custody) {
    const receipt = await context.operationsRepository.getAutonomousDeliveryReceipt({
      deliveryKey, conversationId: conversation.id, draftId: custody.draftId, channel: conversation.channel, policyKey: custody.policyKey,
    });
    receiptAudit = { deliveryKey, providerReceiptId: receipt.id, deliveryCompletedAt: receipt.completedAt,
      channel: conversation.channel, policyKey: custody.policyKey,
      actor: autonomousAudit?.actor || "form-processing-worker", role: autonomousAudit?.role || "admin",
      details: autonomousAudit?.details || { authority: "verified_form_processing" } };
  }
  const sent = await context.aiRepository.markDraftSent({
    id: draft.id,
    sentAt,
    metadata: { ...draftMetadata, delivery: delivery?.response || delivery || {}, evidenceIds, autonomous,
      ...(receiptAudit ? { autonomousReceiptAudit: receiptAudit } : {}) },
  });
  let formRequest = null;
  try {
    if (autonomous) await context.operationsRepository?.recordAutonomyOutcome?.({ conversationId: conversation.id, channel: conversation.channel, outcome: 'auto_sent', at: sentAt,
      ledgerEnabled: context.config?.intelligenceLedgerEnabled === true,
      confidenceBand: draftMetadata.smartLayers?.responseIntelligence?.confidenceBand,
      policyVersion: draftMetadata.smartLayers?.responseIntelligence?.version,
      intentCode: draftMetadata.smartLayers?.responseIntelligence?.intentCode,
      riskBand: draft.risk_level,
      confidenceScore: context.config?.intelligenceShadowEnabled === true ? draftMetadata.smartLayers?.responseIntelligence?.confidence : null,
      confidenceCandidateDecision: context.config?.intelligenceShadowEnabled === true ? cell.confidenceCandidateDecision : null,
      sourceRef: stableId("src", "comms-send", conversation.id, inboundMessageId || draft.id, "sent") });
    const formDecision = draftMetadata?.smartLayers?.formDecision || null;
    if (formDecision?.selected && !formDecision?.withholdUrl && conversation.channel !== "form" && context.operationsRepository?.upsertFormRequestSent) {
      const request = buildFormRequestRecord({
        conversation,
        draftId: draft.id,
        decision: formDecision,
        sentAt,
        expiryHours: context.config?.formRequestExpiryHours || 336,
      });
      if (request) formRequest = await context.operationsRepository.upsertFormRequestSent(request);
    }
    if (conversation.channel === "form" && context.operationsRepository?.updateFormProcessing) {
      await context.operationsRepository.updateFormProcessing({ conversationId: conversation.id, status: "replied", replyDraftId: draft.id, replySentAt: sentAt }).catch(() => null);
    }
    await recordAutonomousReplyAudit(context, conversation.id, draft.id, receiptAudit);
  } catch (cause) {
    if (receiptAudit && context.operationsRepository?.scheduleDelayedAction) {
      const createdAt = new Date().toISOString();
      const key = `autonomous-audit-repair:${draft.id}`;
      await context.operationsRepository.scheduleDelayedAction({
        id: stableId("dla", key), conversationId: conversation.id, actionType: "reply_draft",
        payload: { draftId: draft.id, autonomous: true, inboundMessageId, auditReceiptRepair: true },
        dueAt: new Date(Date.parse(createdAt) + 30_000).toISOString(), maxAttempts: 8,
        idempotencyKey: key, actor: "autonomous-receipt-recovery", createdAt,
      }).catch(() => null);
    }
    throw cause;
  }
  return { duplicate: delivery?.duplicate === true, draft: sent, delivery: delivery?.response || delivery, formRequest };
}

export default sendReplyDraft;
