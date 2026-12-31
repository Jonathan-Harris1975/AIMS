import { randomUUID } from 'node:crypto';
import { log } from '../../../logger.js';
import { safeErrorLog } from '../domain/redaction.js';
import { CommsHubError } from '../errors.js';
import { businessHoursPolicy, isWithinBusinessHours, nextBusinessOpening, acceptanceTestReply } from '../domain/businessHours.js';
import { isRetiredCommsChannel } from '../domain/channels.js';
import { autonomousInboundTurn } from '../domain/replySafety.js';
import { sendReplyDraft } from '../replyDraftService.js';
import { runInboundConversationAutomation } from '../inboundAutomationService.js';
import { handleSocialDmHumanContact } from '../socialService.js';
import { isAuthorisedOutreachSession, nextAuthorisedOutreachSession } from '../../outreach/utils/schedule.js';

function parse(value) {
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

const CHAT_AI_RETRY_DELAYS_MS = Object.freeze([15_000, 45_000, 120_000, 300_000]);

function retryDelayMs(item, attempts) {
  if (item.action_type === 'chat_ai_retry') {
    return CHAT_AI_RETRY_DELAYS_MS[Math.min(Math.max(0, attempts - 1), CHAT_AI_RETRY_DELAYS_MS.length - 1)];
  }
  return Math.min(3_600_000, 30_000 * 2 ** attempts);
}

function quarantineReason(error, { exhausted, deliveryUncertain } = {}) {
  if (deliveryUncertain) return 'the provider delivery outcome is uncertain, so retrying could duplicate a reply';
  if (error?.code === 'reply_evidence_reference_invalid') return 'the generated reply still had an invalid evidence reference after its repair attempt';
  if (error?.code === 'social_post_context_unavailable') return 'the source post could not be verified';
  if (exhausted) return 'it exhausted its retry budget';
  if (error?.failureClass === 'permanent' || error?.retryable === false) return 'a permanent processing failure occurred';
  return 'it could not be completed safely';
}

export class CommsHubDelayedActionWorker {
  constructor({ context }) {
    this.context = context;
    this.workerId = `delay-${randomUUID()}`;
    this.timer = null;
    this.running = false;
    this.stopping = false;
  }

  start() {
    if (!this.context.config.delayedActionWorkerEnabled || this.timer || this.stopping) return false;
    this.timer = setInterval(
      () => void this.runOnce().catch((error) => log.error('commsHub.delayed.failed', { error: safeErrorLog(error) })),
      this.context.config.delayedActionPollMs
    );
    this.timer.unref?.();
    void this.runOnce().catch((error) => log.error('commsHub.delayed.initialFailed', { error: safeErrorLog(error) }));
    return true;
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  async execute(item) {
    const payload = parse(item.payload_json);
    if (item.action_type === 'notification' || item.action_type === 'reminder') {
      return this.context.notificationService.create({
        actor: payload.actor || 'admin',
        conversationId: item.conversation_id,
        type: payload.type || 'system',
        title: payload.title || 'Comms Hub reminder',
        bodyText: payload.bodyText || 'A scheduled Comms Hub action is due.',
        severity: payload.severity || 'info',
        emailRequested: Boolean(payload.emailRequested),
        idempotencySeed: item.id,
      });
    }
    if (item.action_type === 'notification_email') {
      const notificationId = String(payload.notificationId || '').trim();
      if (!notificationId) {
        throw new CommsHubError(422, 'notification_email_id_missing', 'Notification email action is missing its notification ID.', { failureClass: 'permanent' });
      }
      const notification = await this.context.operationsRepository.getNotification(notificationId);
      if (!notification) {
        throw new CommsHubError(404, 'notification_email_record_missing', 'Notification email record no longer exists.', { failureClass: 'permanent' });
      }
      if (!notification.email_requested) return { duplicate: true, skipped: true, reason: 'email_not_requested' };
      if (notification.email_delivery_status === 'sent' && notification.email_sent_at) {
        return { duplicate: true, providerMessageId: notification.email_provider_message_id || null };
      }
      if (notification.email_delivery_status === 'reconciliation_required') {
        const error = new CommsHubError(409, 'notification_email_reconciliation_required', 'Notification email requires reconciliation before it can be retried.', { failureClass: 'temporary' });
        error.deliveryUncertain = true;
        throw error;
      }
      if (notification.email_delivery_status === 'sending') {
        await this.context.operationsRepository.markNotificationEmailState({
          id: notificationId,
          status: 'reconciliation_required',
          failureClass: 'uncertain',
          error: 'Previous worker stopped while delivery was in progress.',
        });
        const error = new CommsHubError(
          409,
          'notification_email_previous_send_uncertain',
          'A previous notification email attempt ended while delivery was in progress.',
          { failureClass: 'temporary' },
        );
        error.deliveryUncertain = true;
        throw error;
      }
      await this.context.operationsRepository.markNotificationEmailState({ id: notificationId, status: 'sending' });
      const sent = await this.context.emailService.sendSystemNotification(notification);
      try {
        await this.context.operationsRepository.markNotificationEmailState({
          id: notificationId,
          status: 'sent',
          providerMessageId: sent?.messageId || sent?.providerMessageId || null,
        });
      } catch (cause) {
        const error = new CommsHubError(503, 'notification_email_success_persistence_failed', 'Notification email was accepted by the provider but its success state could not be persisted.', {
          cause,
          failureClass: 'temporary',
        });
        error.deliveryUncertain = true;
        throw error;
      }
      return sent;
    }
    if (item.action_type === 'sla_warning' || item.action_type === 'sla_breach') {
      return this.context.notificationService.create({
        actor: payload.actor || 'admin',
        conversationId: item.conversation_id,
        type: item.action_type,
        title: item.action_type === 'sla_breach' ? 'SLA breached' : 'SLA warning',
        bodyText: `Conversation ${item.conversation_id} ${item.action_type === 'sla_breach' ? 'is overdue' : 'is approaching its response deadline'}.`,
        severity: item.action_type === 'sla_breach' ? 'critical' : 'warning',
        emailRequested: item.action_type === 'sla_breach',
        metadata: { requires_action: true },
        idempotencySeed: item.id,
      });
    }
    if (item.action_type === 'recheck') {
      if (payload.formProcessing === true) {
        return this.context.formProcessingService.processConversation(item.conversation_id);
      }
      if (payload.socialHumanContact === true) {
        return handleSocialDmHumanContact(payload.event || {}, this.context);
      }
      if (payload.inboundAutomationRetry === true) {
        return runInboundConversationAutomation({
          context: this.context,
          conversationId: item.conversation_id,
          actor: payload.actor || 'inbound-automation-retry',
          scheduleFollowUp: payload.scheduleFollowUp !== false,
          triggerMessageId: payload.triggerMessageId || '',
        });
      }
      return this.context.workflowEngineService.evaluate({
        conversationId: item.conversation_id,
        trigger: 'delayed_recheck',
        event: payload,
      });
    }
    if (item.action_type === 'reply') {
      return this.context.replyDelivery.send({
        conversation: await this.context.repository.getConversation(item.conversation_id),
        draft: payload.draft,
        idempotencyKey: item.idempotency_key,
        scheduledDelivery: true,
      });
    }
    if (item.action_type === 'reply_draft') {
      const input = { draftId: payload.draftId, context: this.context, scheduledDelivery: true,
        autonomous: payload.autonomous === true, inboundMessageId: payload.inboundMessageId || '' };
      if (input.autonomous) {
        const draft = await this.context.aiRepository.getDraft(input.draftId);
        const conversation = draft && await this.context.repository.getConversation(draft.conversation_id);
        if (payload.auditReceiptRepair === true && (draft?.status !== 'sent' ||
            draft.conversation_id !== item.conversation_id || !(draft.metadata || parse(draft.metadata_json)).autonomousReceiptAudit)) {
          throw new CommsHubError(409, 'autonomous_audit_repair_scope_invalid', 'Receipt recovery requires an exact already-sent draft.', { failureClass: 'permanent' });
        }
        // Already-sent retries reconcile only the exact persisted receipt/audit.
        // A fresh governed dispatch must re-evaluate the current policy.
        if (draft?.status !== 'sent' && conversation && conversation.channel !== 'form' && !isRetiredCommsChannel(conversation.channel)) {
          if (input.inboundMessageId) {
            const turn = autonomousInboundTurn(conversation, input.inboundMessageId);
            if (turn.reason) return { skipped: true, reason: turn.reason, draft };
          }
          return this.context.governanceService.attemptAutonomousReply({
            conversationId: conversation.id, draftId: input.draftId, inboundMessageId: input.inboundMessageId, scheduledDelivery: true,
          }, { actor: 'delayed-action-worker', role: 'admin' });
        }
      }
      return sendReplyDraft(input);
    }
    if (item.action_type === 'email_reply') {
      return this.context.emailService.send({ ...payload, scheduledDelivery: true });
    }
    if (item.action_type === 'form_reply') {
      return this.context.emailService.sendFormResponse({ ...payload, scheduledDelivery: true });
    }
    if (item.action_type === 'outreach_follow_up') {
      return this.context.outreachAutomationService.processFollowUp(payload);
    }
    if (item.action_type === 'outreach_reply_process') {
      return this.context.outreachAutomationService.processReply(payload);
    }
    if (item.action_type === 'content_automation') {
      return this.context.contentAutomationService.process({ conversationId: item.conversation_id, payload });
    }
    if (item.action_type === 'chat_ai_retry') {
      return this.context.chatService.runOptionalAutomation(item.conversation_id, {
        triggerMessageId: payload.triggerMessageId || '',
        scheduleRetry: false,
        rethrowRecoverable: true,
      });
    }
    if (item.action_type === 'social_context_retry') {
      const result = await runInboundConversationAutomation({
        context: this.context,
        conversationId: item.conversation_id,
        actor: 'social-context-retry',
        scheduleFollowUp: true,
        scheduleContextRetry: false,
        triggerMessageId: payload.triggerMessageId || '',
      });
      if (result?.reason === 'social_post_context_unavailable') {
        throw new CommsHubError(503, 'social_post_context_unavailable', 'Social source-post context is still unavailable.', { failureClass: 'temporary' });
      }
      return result;
    }
    if (item.action_type === 'retention') {
      return this.context.retentionWorker.runOnce({
        conversationId: item.conversation_id,
        action: payload.action || 'anonymise',
      });
    }
    if (item.action_type === 'attachment_ingest') {
      const existing = await this.context.operationsRepository.getAttachmentObject?.(payload.attachmentId);
      if (existing?.scan_status === 'clean' && !existing?.deleted_at) return { duplicate: true, attachmentId: payload.attachmentId, status: 'clean' };
      return this.context.attachmentService.ingestReference(payload);
    }
    throw new CommsHubError(400, 'delayed_action_type_unsupported', `Unsupported delayed action ${item.action_type}.`);
  }

  async process(item) {
    const payload = parse(item.payload_json);
    try {
      const businessReplyTypes = new Set(['reply_draft', 'email_reply', 'form_reply', 'outreach_follow_up', 'outreach_reply_process']);
      if (businessReplyTypes.has(item.action_type)) {
        const policy = businessHoursPolicy(this.context.config);
        const now = new Date();
        const acceptanceConversation = !item.action_type.startsWith('outreach_') && item.conversation_id &&
          await this.context.repository?.getConversation?.(item.conversation_id);
        if (!acceptanceTestReply(acceptanceConversation, now) && !isWithinBusinessHours(now, policy)) {
          const dueAt = nextBusinessOpening(now, policy).toISOString();
          await this.context.operationsRepository.deferDelayedAction({ id: item.id, workerId: this.workerId, dueAt, at: now.toISOString() });
          return { id: item.id, status: 'deferred_business_hours', dueAt };
        }
      }
      if (item.action_type === 'outreach_follow_up' && !isAuthorisedOutreachSession(new Date())) {
        const now = new Date();
        const dueAt = nextAuthorisedOutreachSession(now).toISOString();
        await this.context.operationsRepository.deferDelayedAction({ id: item.id, workerId: this.workerId, dueAt, at: now.toISOString() });
        return { id: item.id, status: 'deferred_outreach_session', dueAt };
      }
      const result = await this.execute(item);
      if (result?.deferred && result.dueAt) {
        await this.context.operationsRepository.deferDelayedAction({
          id: item.id,
          workerId: this.workerId,
          dueAt: new Date(result.dueAt).toISOString(),
          at: new Date().toISOString(),
        });
        return { id: item.id, status: 'deferred', dueAt: result.dueAt, result };
      }
      await this.context.operationsRepository.completeDelayedAction({
        id: item.id,
        workerId: this.workerId,
        completedAt: new Date().toISOString(),
      });
      return { id: item.id, status: 'complete', result };
    } catch (error) {
      const attempts = Number(item.attempts || 1);
      const notificationEmail = item.action_type === 'notification_email';
      const deliveryUncertain = error.deliveryUncertain === true;
      const permanentFailure = notificationEmail && (error.failureClass === 'permanent' || error.retryable === false);
      const exhausted = attempts >= Number(item.max_attempts || 8);
      const final = deliveryUncertain || permanentFailure || exhausted || error.code === 'reply_evidence_reference_invalid';
      const reason = quarantineReason(error, { exhausted, deliveryUncertain });
      if (notificationEmail) {
        const notificationId = String(payload.notificationId || '').trim();
        if (notificationId) {
          const emailStatus = deliveryUncertain ? 'reconciliation_required' : final ? 'quarantined' : 'retry_pending';
          await this.context.operationsRepository.markNotificationEmailState({
            id: notificationId,
            status: emailStatus,
            failureClass: deliveryUncertain ? 'uncertain' : (error.failureClass || (final ? 'recoverable' : 'temporary')),
            error: error.message,
          }).catch((stateError) => {
            log.error('commsHub.notification.emailStateFailed', { notificationId, error: safeErrorLog(stateError) });
          });
        }
      }
      await this.context.operationsRepository.failDelayedAction({
        id: item.id,
        workerId: this.workerId,
        status: final ? 'quarantined' : 'scheduled',
        failureClass: deliveryUncertain ? 'uncertain' : (error.failureClass || (final ? 'recoverable' : 'temporary')),
        error: error.message,
        nextAttemptAt: new Date(Date.now() + retryDelayMs(item, attempts)).toISOString(),
        failedAt: new Date().toISOString(),
      });
      if (final) {
        await this.context.quarantineService.quarantine({
          sourceType: 'delayed_action',
          sourceId: item.id,
          conversationId: item.conversation_id,
          failureClass: error.failureClass || 'recoverable',
          errorCode: error.code || 'delayed_action_failed',
          errorMessage: error.message,
          attempts,
          metadata: { actionType: item.action_type },
        });
        if (item.action_type === 'chat_ai_retry') {
          await this.context.notificationService.create({
            actor: 'admin',
            conversationId: item.conversation_id,
            type: 'system',
            title: 'CogniPal automation needs attention',
            bodyText: `Automatic web-chat reply generation was quarantined because ${reason}. The visitor message is preserved for manual follow-up.`,
            severity: 'warning',
            emailRequested: false,
            idempotencySeed: `chat-ai-retry-exhausted:${item.id}`,
          }).catch((notificationError) => {
            log.error('commsHub.chat.automationRetryNotificationFailed', { itemId: item.id, error: safeErrorLog(notificationError) });
          });
        }

        const inboundAutomationRetry = item.action_type === 'recheck' && payload.inboundAutomationRetry === true;
        const formProcessing = item.action_type === 'recheck' && payload.formProcessing === true;
        const socialHumanContact = item.action_type === 'recheck' && payload.socialHumanContact === true;
        let conversation = null;
        if (item.action_type === 'reply_draft' || inboundAutomationRetry || formProcessing || socialHumanContact) {
          conversation = await this.context.repository?.getConversation?.(item.conversation_id).catch(() => null);
        }
        const emailAutomationFailure = item.action_type === 'email_reply'
          || item.action_type === 'form_reply'
          || (item.action_type === 'reply_draft' && ['email', 'form'].includes(String(conversation?.channel || '').toLowerCase()))
          || (inboundAutomationRetry && ['email', 'form'].includes(String(conversation?.channel || '').toLowerCase()));
        if (emailAutomationFailure) {
          await this.context.notificationService.create({
            actor: 'admin',
            conversationId: item.conversation_id,
            type: 'system',
            title: 'Automated email reply needs attention',
            bodyText: `An automated email action was quarantined because ${reason}. The conversation is preserved for manual follow-up.`,
            severity: 'critical',
            emailRequested: false,
            idempotencySeed: `email-automation-exhausted:${item.id}`,
          }).catch((notificationError) => {
            log.error('commsHub.email.automationRetryNotificationFailed', { itemId: item.id, error: safeErrorLog(notificationError) });
          });
        }
        const socialContextRetry = item.action_type === 'social_context_retry';
        const otherInboundAutomationFailure = !emailAutomationFailure
          && (inboundAutomationRetry || formProcessing || socialHumanContact || socialContextRetry);
        if (otherInboundAutomationFailure) {
          const channel = String(conversation?.channel || (formProcessing ? 'form' : 'social')).toLowerCase();
          await this.context.notificationService.create({
            actor: 'admin',
            conversationId: item.conversation_id,
            type: 'system',
            title: 'Inbound automation needs attention',
            bodyText: `Automatic ${channel} processing was quarantined because ${reason}. The inbound message is preserved for manual follow-up.`,
            severity: 'critical',
            emailRequested: false,
            idempotencySeed: `inbound-automation-exhausted:${item.id}`,
          }).catch((notificationError) => {
            log.error('commsHub.inboundAutomation.retryNotificationFailed', { itemId: item.id, error: safeErrorLog(notificationError) });
          });
        }
      }
      return { id: item.id, status: final ? 'quarantined' : 'retry', error: error.message };
    }
  }

  async replay(id) {
    const now = new Date();
    const item = await this.context.operationsRepository.claimDelayedActionForReplay({
      id,
      workerId: this.workerId,
      now: now.toISOString(),
      leaseExpiresAt: new Date(now.getTime() + this.context.config.delayedActionLeaseMs).toISOString(),
    });
    if (!item) throw new CommsHubError(409, 'delayed_action_not_replayable',
      'This action is missing, already scheduled, running, completed, cancelled or awaiting delivery reconciliation. Refresh its status.');
    const result = await this.process(item);
    if (result.status !== 'complete') throw new CommsHubError(502, 'delayed_action_replay_failed', result.error || 'Delayed action replay failed.');
    return result;
  }

  async runOnce({ limit } = {}) {
    if (this.running || this.stopping) return { skipped: true, reason: this.stopping ? "stopping" : "already_running" };
    this.running = true;
    const output = [];
    try {
      await this.context.operationsRepository.ensurePendingNotificationEmailActions?.({ at: new Date().toISOString() });
      const tick = new Date();
      if (isWithinBusinessHours(tick, businessHoursPolicy(this.context.config))) {
        await this.context.operationsRepository.expediteLegacyFirstReplies?.({
          at: tick.toISOString(),
          before: new Date(tick.getTime() - 60 * 60_000).toISOString(),
        });
      }
      for (let i = 0; i < (limit || this.context.config.delayedActionBatchSize); i += 1) {
        const now = new Date();
        const item = await this.context.operationsRepository.claimDelayedAction({
          workerId: this.workerId,
          now: now.toISOString(),
          leaseExpiresAt: new Date(now.getTime() + this.context.config.delayedActionLeaseMs).toISOString(),
        });
        if (!item) break;
        output.push(await this.process(item));
      }
      return { processed: output.length, results: output };
    } finally {
      this.running = false;
    }
  }
}

export default CommsHubDelayedActionWorker;
