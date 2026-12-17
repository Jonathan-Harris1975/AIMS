import { safeErrorLog } from "./domain/redaction.js";
import { log } from "../../logger.js";
import { emailThreadIdentityReviewRequired, resolveConversationAutomationExclusion } from "./domain/automationScope.js";
import { stableId } from "./domain/ids.js";
import { ensureSocialPostContext } from "./socialPostContextService.js";
import { autonomousInboundTurn, conversationReplyState } from "./domain/replySafety.js";

import { isRetiredCommsChannel } from "./domain/channels.js";

const pending = new Set();

function nudgeDelayedActionWorker(context) {
  if (typeof context?.delayedActionWorker?.runOnce !== "function") return;
  queueMicrotask(() => {
    void context.delayedActionWorker.runOnce().catch((error) => {
      log.warn("commsHub.inboundAutomation.workerNudgeFailed", { error: safeErrorLog(error) });
    });
  });
}

async function scheduleInboundAutomationRetry(context, { conversationId, actor, scheduleFollowUp, triggerMessageId } = {}) {
  if (!context?.operationsRepository?.scheduleDelayedAction || !conversationId) return null;
  const messageId = String(triggerMessageId || "latest").slice(0, 200);
  const retryKey = `inbound-automation-retry:${conversationId}:${messageId}`;
  const now = context.now ? new Date(context.now()) : new Date();
  const dueAt = new Date(now.getTime() + 60_000).toISOString();
  return context.operationsRepository.scheduleDelayedAction({
    id: stableId("dla", retryKey),
    conversationId,
    actionType: "recheck",
    payload: {
      inboundAutomationRetry: true,
      actor: actor || "inbound-automation-retry",
      scheduleFollowUp: scheduleFollowUp !== false,
      triggerMessageId: messageId,
    },
    dueAt,
    maxAttempts: 8,
    idempotencyKey: retryKey,
    actor: "inbound-automation-retry",
    createdAt: now.toISOString(),
  });
}

async function scheduleSocialContextRetry(context, conversation, actor) {
  if (!context?.operationsRepository?.scheduleDelayedAction || !conversation?.id) return null;
  const latestInbound = (conversation.messages || []).filter((message) => message?.direction !== "outbound").at(-1);
  const messageId = String(latestInbound?.id || conversation.socialThread?.provider_post_id || "latest").slice(0, 200);
  const retryKey = `social-context-retry:${conversation.id}:${messageId}`;
  const now = context.now ? new Date(context.now()) : new Date();
  const dueAt = new Date(now.getTime() + 30_000).toISOString();
  return context.operationsRepository.scheduleDelayedAction({
    id: stableId("dla", retryKey),
    conversationId: conversation.id,
    actionType: "social_context_retry",
    payload: { triggerMessageId: messageId },
    dueAt,
    maxAttempts: 8,
    idempotencyKey: retryKey,
    actor: actor || "social-context-automation",
    createdAt: now.toISOString(),
  });
}

function enabled(context) {
  return Boolean(
    context?.config?.aiEnabled
    && context?.config?.autonomousRepliesEnabled
    && context?.aiWorkflowService
    && context?.governanceService
  );
}

export async function scheduleInboundConversationAutomation({
  context,
  conversationId,
  actor = "inbound-automation",
  scheduleFollowUp = true,
  triggerMessageId = "",
  blockedReason = "",
} = {}) {
  if (blockedReason) return { scheduled: false, reason: blockedReason };
  if (!conversationId || !enabled(context)) return { scheduled: false, reason: "automation_disabled" };
  if (!context?.operationsRepository?.scheduleDelayedAction) {
    return {
      scheduled: kickInboundConversationAutomation({ context, conversationId, actor, scheduleFollowUp, triggerMessageId }),
      fallback: true,
    };
  }

  const messageId = String(triggerMessageId || "latest").slice(0, 200);
  const idempotencyKey = `inbound-automation:${conversationId}:${messageId}`;
  const now = context.now ? new Date(context.now()) : new Date();
  const action = await context.operationsRepository.scheduleDelayedAction({
    id: stableId("dla", idempotencyKey),
    conversationId,
    actionType: "recheck",
    payload: {
      inboundAutomationRetry: true,
      actor,
      scheduleFollowUp: scheduleFollowUp !== false,
      triggerMessageId: messageId,
    },
    dueAt: now.toISOString(),
    maxAttempts: 8,
    idempotencyKey,
    actor,
    createdAt: now.toISOString(),
  });
  nudgeDelayedActionWorker(context);
  return { scheduled: Boolean(action), action };
}

async function notifyEmailApprovalRequired(context, { conversation, conversationId, draftId, approvalReasons = [] } = {}) {
  if (conversation?.channel !== "email" || !context?.notificationService?.create) return null;
  const reasonLabels = {
    moderation_risk: "moderation risk",
    priority_risk: "high priority",
    destructive_or_moderation_action: "a moderation action",
    evidence_missing: "missing supporting evidence",
    workflow_mismatch: "a workflow mismatch",
    spam_intent: "a possible spam classification",
    prompt_injection_or_poisoned_context: "a security review",
    abusive_or_hostile_conversation: "a conduct review",
    smart_context_human_escalation: "a conversation context escalation",
  };
  const reasons = [...new Set((Array.isArray(approvalReasons) ? approvalReasons : []).map((reason) => reasonLabels[reason]).filter(Boolean))];
  return context.notificationService.create({
    actor: "admin",
    conversationId,
    type: "system",
    title: "Email reply approval required",
    bodyText: reasons.length
      ? `The draft is held before sending because it triggered ${reasons.join(", ")}. Review the original message and draft before approving.`
      : "An automated email reply draft is held before sending and requires human approval.",
    severity: "warning",
    emailRequested: false,
    metadata: { requires_action: true },
    idempotencySeed: `email-approval-required:${draftId || conversationId}`,
  }).catch((error) => {
    log.warn("commsHub.inboundAutomation.approvalNotificationFailed", {
      conversationId,
      draftId: draftId || null,
      error: safeErrorLog(error),
    });
    return null;
  });
}

export async function runInboundConversationAutomation({
  context, conversationId, actor = "inbound-automation", scheduleFollowUp = true, scheduleContextRetry = true, triggerMessageId = "",
} = {}) {
  if (!conversationId || !enabled(context)) return { skipped: true, reason: "automation_disabled" };
  const conversation = await context.repository.getConversation(conversationId);
  if (!conversation) return { skipped: true, reason: "conversation_not_found" };
  if (isRetiredCommsChannel(conversation.channel)) return { skipped: true, reason: "unsupported_comms_channel" };
  if (emailThreadIdentityReviewRequired(conversation)) {
    return { skipped: true, reason: "email_thread_identity_review_required" };
  }
  const automationExclusion = conversation ? await resolveConversationAutomationExclusion(context, conversation) : null;
  if (automationExclusion) return { skipped: true, reason: automationExclusion.reason, accountKey: automationExclusion.accountKey };
  const operations = await context.operationsRepository?.getConversationOperations?.(conversationId);
  if (operations?.owner_type === "person") return { skipped: true, reason: "human_assigned" };
  if (!conversationReplyState({ conversation, operations }).allowed) return { skipped: true, reason: "conversation_reply_blocked" };
  const turn = autonomousInboundTurn(conversation, triggerMessageId);
  if (turn.reason) return { skipped: true, reason: turn.reason };
  if (conversation?.provider === "zernio" && conversation?.socialThread) {
    const sourceContext = await ensureSocialPostContext({ context, conversation });
    if (sourceContext.required && !sourceContext.available) {
      const retry = scheduleContextRetry ? await scheduleSocialContextRetry(context, conversation, actor).catch(() => null) : null;
      return { skipped: true, reason: "social_post_context_unavailable", sourceContext, retryScheduled: Boolean(retry), retry };
    }
  }
  const analysis = await context.aiWorkflowService.analyseConversation(conversationId, { operation: "analyse", scheduleFollowUp });
  const current = await context.repository.getConversation(conversationId);
  const currentTurn = autonomousInboundTurn(current, turn.messageId);
  if (currentTurn.reason) return { skipped: true, reason: currentTurn.reason };
  if (!analysis?.draft?.id) return { skipped: true, reason: analysis?.suppressed ? "spam_suppressed" : "no_draft", analysis };
  if (analysis.draft.requiresApproval) {
    await notifyEmailApprovalRequired(context, { conversation, conversationId, draftId: analysis.draft.id, approvalReasons: analysis.approvalReasons });
    return { skipped: true, reason: "approval_required", analysis };
  }
  try {
    const delivery = await context.governanceService.attemptAutonomousReply(
      { conversationId, draftId: analysis.draft.id, inboundMessageId: turn.messageId },
      { actor, role: "admin" },
    );
    return {
      skipped: Boolean(delivery?.skipped || delivery?.duplicate),
      sent: !delivery?.skipped && !delivery?.duplicate && !delivery?.scheduled,
      scheduled: delivery?.scheduled === true,
      reason: delivery?.reason || null,
      analysis,
      delivery,
    };
  } catch (error) {
    const expected = new Set([
      "autonomous_policy_not_found",
      "autonomous_reply_policy_rejected",
      "autonomous_reply_response_intelligence_blocked",
      "autonomous_reply_security_blocked",
      "autonomous_reply_requires_approval",
      "autonomous_reply_rate_limited",
      "autonomous_replies_disabled",
      "autonomous_reply_human_assigned",
    ]);
    if (!expected.has(error?.code)) throw error;
    if (error?.code === "autonomous_reply_requires_approval") {
      await notifyEmailApprovalRequired(context, { conversation, conversationId, draftId: analysis.draft.id, approvalReasons: analysis.approvalReasons });
    }
    return { skipped: true, reason: error.code, analysis };
  }
}

export function kickInboundConversationAutomation({ context, conversationId, actor = "inbound-automation", scheduleFollowUp = true, triggerMessageId = "", blockedReason = "" } = {}) {
  if (blockedReason) return false;
  const pendingKey = `${conversationId}:${triggerMessageId || "latest"}`;
  if (!conversationId || !enabled(context) || pending.has(pendingKey)) return false;
  pending.add(pendingKey);
  queueMicrotask(() => {
    void runInboundConversationAutomation({ context, conversationId, actor, scheduleFollowUp, triggerMessageId })
      .then((result) => log.info("commsHub.inboundAutomation.complete", {
        conversationId,
        actor,
        sent: Boolean(result?.sent),
        scheduled: Boolean(result?.scheduled),
        skipped: Boolean(result?.skipped),
        reason: result?.reason || null,
      }))
      .catch(async (error) => {
        log.warn("commsHub.inboundAutomation.failed", { conversationId, actor, error: safeErrorLog(error) });
        if (error?.deliveryUncertain === true) return;
        try {
          const retry = await scheduleInboundAutomationRetry(context, { conversationId, actor, scheduleFollowUp, triggerMessageId });
          log.warn("commsHub.inboundAutomation.retryScheduled", {
            conversationId,
            actor,
            scheduled: Boolean(retry),
            triggerMessageId: triggerMessageId || null,
          });
        } catch (retryError) {
          log.error("commsHub.inboundAutomation.retryScheduleFailed", {
            conversationId,
            actor,
            error: safeErrorLog(retryError),
          });
        }
      })
      .finally(() => pending.delete(pendingKey));
  });
  return true;
}

export default kickInboundConversationAutomation;
