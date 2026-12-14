import { CommsHubError } from './errors.js';
import { warn } from '../../logger.js';
import { emailThreadKey } from './domain/email.js';
import { sha256Hex, stableId } from './domain/ids.js';
import { scanOutboundLanguagePolicy } from './conversationConductService.js';
import { assertConversationReplyAllowed } from './domain/replySafety.js';
import { businessHoursPolicy, conversationFirstInboundAt, delayedBusinessReplyAt, ensureFutureBusinessTime, hasOutboundMessages, acceptanceTestReply } from './domain/businessHours.js';
import { scheduleInboundConversationAutomation } from "./inboundAutomationService.js";
import { emailThreadIdentityReviewRequired, isAutomationExcludedEmailAccountKey } from './domain/automationScope.js';
import { captureOperatorUiReply } from './intelligence/operatorReplyCapture.js';

function address(value) { return String(value || '').trim().toLowerCase(); }
function establishedConversationMetadata(conversation) {
  const supplied = conversation?.metadata;
  if (supplied && typeof supplied === 'object' && !Array.isArray(supplied)) return supplied;
  try { return JSON.parse(conversation?.metadata_json || '{}') || {}; } catch { return {}; }
}


function resolveEmailAccount(context, accountKey = 'info') {
  const key = String(accountKey || 'info').trim().toLowerCase();
  if (isAutomationExcludedEmailAccountKey(key)) {
    throw new CommsHubError(409, 'email_mailbox_automation_excluded', `${key} is outside Comms Hub automation.`, {
      failureClass: 'permanent',
      publicMessage: 'This mailbox is intentionally outside AIMS Communications Hub automation.',
    });
  }
  const accounts = context?.config?.emailAccounts || null;
  if (accounts && Object.keys(accounts).length) {
    const account = accounts[key];
    if (account) return account;
    throw new CommsHubError(404, 'email_account_not_configured', `Email account ${key || 'unknown'} is not configured for Comms Hub.`);
  }
  if (key !== String(context.config.oneComEmailAccountKey || 'info').trim().toLowerCase()) {
    throw new CommsHubError(404, 'email_account_not_configured', `Email account ${key || 'unknown'} is not configured for Comms Hub.`);
  }
  return {
    key: context.config.oneComEmailAccountKey || 'info',
    enabled: context.config.emailEnabled,
    address: context.config.oneComEmailAddress,
    username: context.config.oneComEmailUsername,
    password: context.config.oneComEmailPassword,
    mailbox: context.config.oneComMailbox,
    mailboxRole: 'customer_facing',
    manualOnly: false,
    workflowEvaluationEnabled: context.config.emailWorkflowEvaluationEnabled,
  };
}

function emailClientFor(context, account) {
  return context.oneComMailAccounts?.[account.key] || context.oneComMail;
}

async function persistOutboundFailure(repository, { error, idempotencyKey, providerAccepted, providerMessageId }) {
  const failure = providerAccepted
    ? new CommsHubError(503, 'email_success_persistence_failed', 'SMTP accepted the message but its delivery receipt could not be saved.', {
        cause: error, failureClass: 'uncertain', publicMessage: 'Email delivery requires reconciliation; it was not retried.',
      })
    : error;
  if (providerAccepted) failure.deliveryUncertain = true;
  try {
    await repository.failChannelOutboundAction({
      idempotencyKey, failureClass: failure.failureClass || 'temporary', error: failure.message,
      providerMessageId, reconciliationRequired: Boolean(failure.deliveryUncertain),
    });
  } catch (persistError) {
    // The already-persisted processing claim still prevents replay if D1
    // itself is unavailable; do not drop the uncertainty signal to the caller.
    if (!failure.deliveryUncertain) throw persistError;
  }
  return failure;
}

function validateReplyBody(context, bodyText, bodyHtml) {
  const text = String(bodyText ?? '').trim();
  const html = String(bodyHtml ?? '').trim();
  if (!text && !html) throw new CommsHubError(422, 'email_reply_empty', 'Email reply cannot be empty.');
  const maximum = Number(context?.config?.emailMaxReplyChars || 20_000);
  if (text.length > maximum || html.length > maximum * 4) {
    throw new CommsHubError(413, 'email_reply_too_long', 'Email reply exceeds the configured character limit.');
  }
  if (context?.config?.badLanguageBlockEnabled) {
    const language = scanOutboundLanguagePolicy(`${text}\n${html}`);
    if (language.detected) throw new CommsHubError(422, 'email_reply_language_policy_rejected', 'Email reply contains blocked language.', {
      failureClass: 'permanent',
      publicMessage: 'That reply contains language blocked by the Communications Hub policy.',
    });
  }
}


function businessReplyDueAt(context, conversation, seed) {
  const policy = businessHoursPolicy(context.config);
  const target = delayedBusinessReplyAt({
    receivedAt: conversationFirstInboundAt(conversation),
    seed,
    ...policy,
    minimumDays: context.config.replyDelayMinDays,
    maximumDays: context.config.replyDelayMaxDays,
  });
  const now = typeof context.now === 'function' ? context.now() : new Date();
  return ensureFutureBusinessTime(target, policy, now).toISOString();
}

async function scheduleBusinessReply(context, { conversation, actionType, payload, idempotencyKey, seed }) {
  const dueAt = businessReplyDueAt(context, conversation, seed || idempotencyKey);
  const action = await context.workflowEngineService.schedule({
    conversationId: conversation.id,
    actionType,
    dueAt,
    payload,
    idempotencyKey: `business-reply:${idempotencyKey}`,
    maxAttempts: 8,
  }, { actor: 'business-reply-scheduler', role: 'admin' });
  return { scheduled: true, dueAt: action?.due_at || dueAt, delayedActionId: action?.id || null };
}

function assertConversationReplyRecipients(context, conversation, recipients = [], cc = []) {
  const primary = address(conversation?.contact?.primary_email);
  const requestedTo = [...new Set((recipients || []).map(address).filter(Boolean))];
  const requestedCc = [...new Set((cc || []).map(address).filter(Boolean))];
  if (context?.config?.emailExternalRecipientsEnabled === true) {
    return { to: requestedTo.length ? requestedTo : [primary].filter(Boolean), cc: requestedCc };
  }
  if (requestedCc.length) {
    throw new CommsHubError(403, 'email_external_recipient_blocked', 'Conversation replies cannot add CC recipients while external-recipient mode is disabled.', {
      failureClass: 'permanent',
      publicMessage: 'Additional recipients are disabled for conversation replies.',
    });
  }
  if (requestedTo.some((item) => item !== primary)) {
    throw new CommsHubError(403, 'email_external_recipient_blocked', 'Conversation replies may only be sent to the verified conversation email address.', {
      failureClass: 'permanent',
      publicMessage: 'This reply can only be sent to the conversation contact.',
    });
  }
  return { to: [primary].filter(Boolean), cc: [] };
}

export class CommsHubEmailService {
  constructor({ context }) { this.context = context; }

  async persistFetched({ uid, parsed, mailbox = 'INBOX', accountKey = 'info', managedAddress = '', mailboxRole = '', automationEnabled = null }) {
    if (!this.context.config.emailEnabled) throw new CommsHubError(409, 'email_channel_disabled', 'Email channel is disabled.');
    const sender = address(parsed.from?.address);
    if (!sender) throw new CommsHubError(422, 'email_sender_missing', 'Inbound email has no valid sender.');
    const account = resolveEmailAccount(this.context, accountKey);
    if (!account.enabled) throw new CommsHubError(409, 'email_mailbox_disabled', `Email mailbox ${account.key} is disabled.`);
    const effectiveManagedAddress = address(managedAddress) || account.address;
    const effectiveMailboxRole = String(mailboxRole || account.mailboxRole || 'customer_facing');
    const evaluateWorkflow = automationEnabled === null ? account.workflowEvaluationEnabled === true : automationEnabled === true;
    const incomingThreadKey = emailThreadKey(parsed);
    const matched = await this.context.operationsRepository.findEmailThread({ accountKey: account.key, mailbox, providerThreadKey: incomingThreadKey,
      internetMessageId: parsed.inReplyTo || parsed.messageId });
    const matchedConversation = matched?.conversation_id ? await this.context.repository.getConversation(matched.conversation_id) : null;
    const expectedSender = address(matchedConversation?.contact?.primary_email);
    const identityMismatch = Boolean(matched?.conversation_id && (!expectedSender || expectedSender !== sender));
    // Message-ID and References are sender-controlled. They may locate a thread,
    // but cannot replace its verified contact or give a new sender its history.
    const threadKey = identityMismatch
      ? stableId('etr', 'isolated-participant', account.key, mailbox, incomingThreadKey, sender)
      : matched?.provider_thread_key || incomingThreadKey;
    const existingConversation = identityMismatch ? null : matchedConversation;
    const threadIdentityReviewRequired = identityMismatch || emailThreadIdentityReviewRequired(existingConversation);
    const canonicalContactId = stableId('con', 'email', sender);
    const contactId = existingConversation?.contact_id ||
      (await this.context.repository.resolvePrimaryEmailContactId?.(sender, canonicalContactId)) || canonicalContactId;
    const conversationId = existingConversation?.id || stableId('cnv', 'email', account.key, threadKey);
    const messageId = stableId('msg', 'email', parsed.messageId);
    const now = new Date().toISOString();
    const outreachWorkflow = String(existingConversation?.workflow || '');
    const outreachReply = outreachWorkflow.startsWith('outreach_');
    const attachmentRows = parsed.attachments.map((item, index) => ({ id: stableId('att', messageId, index, item.filename, item.sha256), filename: item.filename, contentType:
       item.contentType, status: 'pending', metadata: { size: item.size } }));
    const persistence = await this.context.operationsRepository.persistChannelMessage({
      contact: { id: contactId, primaryEmail: sender, displayName: parsed.from?.name || sender, phone: '' },
      conversation: { id: conversationId, channel: 'email', provider: 'one.com', workflow: outreachReply ? outreachWorkflow : 'email_inbox', status: 'open', contactId,
         subject: parsed.subject, sourceReference: parsed.messageId, metadata: outreachReply ? { ...establishedConversationMetadata(existingConversation), accountKey: account.key, mailbox,
            threadKey, managedAddress: effectiveManagedAddress, mailboxRole: effectiveMailboxRole, manualOnly: account.manualOnly === true, outreachReply: true } : {
               accountKey: account.key, mailbox, threadKey, managedAddress: effectiveManagedAddress, mailboxRole: effectiveMailboxRole, manualOnly: account.manualOnly === true,
               ...(threadIdentityReviewRequired ? { threadIdentityReviewRequired: true } : {}) } },
      message: { id: messageId, direction: 'inbound', sender, recipients: [...parsed.to, ...parsed.cc].map((item) => item.address), subject: parsed.subject, bodyText:
         parsed.text, bodyHtml: parsed.html, providerMessageId: parsed.messageId, receivedAt: parsed.receivedAt, metadata: { uid, rawSha256: parsed.rawSha256, inReplyTo:
            parsed.inReplyTo, references: parsed.references, managedAddress: effectiveManagedAddress, mailboxRole: effectiveMailboxRole, manualOnly: account.manualOnly === true } },
      attachments: attachmentRows,
      at: now,
    });
    if (!persistence.duplicate && !outreachReply && this.context.intelligenceLedger?.enabled) {
      const previousInbound = (existingConversation?.messages || []).filter((item) => item.direction === 'inbound').at(-1);
      const normaliseBody = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const eventType = previousInbound && normaliseBody(parsed.text).includes('?') &&
        normaliseBody(previousInbound.body_text) === normaliseBody(parsed.text)
        ? 'visitor_repeated_question' : 'visitor_continued';
      try {
        await this.context.intelligenceLedger.recordConversationOutcome({ conversationId, eventType, sourceType: 'email_inbound',
          sourceRef: messageId, trustClass: 'external_unverified', attributionStatus: 'attributed', occurredAt: now });
      } catch (error) {
        warn('commsHub.intelligenceLedger.outcomeFailed', { code: String(error?.code || error?.name || 'ledger_error').slice(0, 80) });
      }
    }
    await this.context.operationsRepository.ensureConversationOperations(conversationId, 'email-adapter', now);
    await this.context.operationsRepository.upsertEmailThread({ id: stableId('eth', account.key, mailbox, threadKey), conversationId, accountKey: account.key, mailbox,
       providerThreadKey: threadKey, internetMessageId: parsed.messageId,
       references: threadIdentityReviewRequired ? [parsed.messageId] : [...parsed.references, parsed.messageId],
       lastUid: uid, createdAt: now, metadata: { subject: parsed.subject } });
    await this.context.operationsRepository.addContactAlias({ id: stableId('als', 'email', sender), contactId, type: 'email', value: sender, provider: 'one.com', confidence: 1,
       verified: true, createdAt: now, metadata: {} });
    const attachmentResults = [];
    for (let index = 0; index < parsed.attachments.length; index += 1) {
      const source = parsed.attachments[index];
      const attachmentId = attachmentRows[index].id;
      try {
        const stored = await this.context.attachmentService.ingest({
          attachmentId,
          filename: source.filename,
          contentType: source.contentType,
          buffer: source.buffer,
          provider: 'one.com',
          metadata: { messageId, conversationId, contactId, channel: 'email', mailbox, managedAddress: effectiveManagedAddress, accountKey: account.key, mailboxRole: effectiveMailboxRole },
        });
        attachmentResults.push({ attachmentId, status: stored?.quarantined ? 'quarantined' : 'stored' });
      } catch (error) {
        // Preserve the parent email. The attachment service has already written
        // the file to private quarantine before scanning/promotion.
        attachmentResults.push({ attachmentId, status: 'quarantined', error: error?.code || 'attachment_ingest_failed' });
        await this.context.repository.markAttachmentStatus?.(attachmentId, 'quarantined', {
          code: error?.code || 'attachment_ingest_failed',
          failureClass: error?.failureClass || null,
        }).catch?.(() => {});
      }
    }
    await this.context.operationsRepository.indexSearchDocument({
      id: stableId('srch', 'message', messageId),
      objectType: 'message',
      objectId: messageId,
      conversationId,
      contactId,
      channel: 'email',
      searchableText: `${parsed.subject}\n${parsed.text}\n${sender}`,
      metadata: { managedAddress: effectiveManagedAddress, mailboxRole: effectiveMailboxRole, accountKey: account.key },
      updatedAt: now,
    });
    const attachmentReviewRequired = attachmentResults.some((item) => item.status !== 'stored');
    if (threadIdentityReviewRequired) {
      await this.context.notificationService?.create({
        actor: 'admin', conversationId, type: 'system', title: 'Email thread identity needs review',
        bodyText: 'An incoming reply did not match the established thread contact. It was stored separately and automation was blocked.',
        severity: 'warning', emailRequested: false, idempotencySeed: `email-thread-identity:${conversationId}`,
      });
    } else if (outreachReply) {
      let outcome;
      let automaticReply;
      if (outreachWorkflow === 'outreach_guest_article_test') {
        const { ControlledGuestOutbox } = await import('../outreach/services/controlledGuestOutbox.js');
        outcome = await new ControlledGuestOutbox(this.context.d1).inbound({ providerMessageId: parsed.inReplyTo,
          eventId: parsed.messageId, sender, text: parsed.text });
      } else if (outreachWorkflow === 'outreach_book_feature') {
        const { BookFeatureRepository } = await import('../outreach/bookFeature/repository.js');
        const { handleBookFeatureMailboxInbound } = await import('../outreach/bookFeature/inboundLifecycle.js');
        const repository = new BookFeatureRepository(this.context.d1);
        const establishedOpportunityId = establishedConversationMetadata(existingConversation).opportunityId;
        const priorOutbound = (existingConversation?.messages || []).filter((item) => item.direction === 'outbound' && item.provider_message_id);
        const knownOutboundProviderIds = new Set(priorOutbound.map((item) => item.provider_message_id));
        outcome = await handleBookFeatureMailboxInbound({ providerMessageId: parsed.inReplyTo, eventId: parsed.messageId,
          sender, text: parsed.text, occurredAt: now, referenceMessageIds: parsed.references, establishedOpportunityId,
          knownOutboundProviderIds }, { repository });
        const intelligenceDecisionId = establishedConversationMetadata(existingConversation).intelligenceDecisionId;
        if (outcome?.matched && !outcome.duplicate && intelligenceDecisionId && this.context.intelligenceLedger?.enabled &&
            !["opt_out", "decline", "bounce"].includes(outcome.category)) {
          const eventType = outcome.category === "positive" ? "positive_reply" : "reply_received";
          try {
            await this.context.intelligenceLedger.recordOutcome({ decisionId: intelligenceDecisionId, eventType,
              sourceType: "inbound_editor_reply", sourceRef: parsed.messageId, trustClass: "external_unverified", attributionStatus: "direct" });
          } catch (error) {
            warn("outreach.intelligenceLedger.outcomeFailed", { code: String(error?.code || error?.name || "ledger_error").slice(0, 80) });
          }
        }
        if (outcome?.matched && !outcome.duplicate && !attachmentReviewRequired && !account.manualOnly && evaluateWorkflow) {
          const { processAutomaticBookFeatureTurn } = await import('../outreach/services/operatorReply.js');
          try {
            automaticReply = await processAutomaticBookFeatureTurn({ context: this.context, conversationId, messageId, eventId: parsed.messageId });
          } catch {
            // Preserve the inbound event and hand off the uncertain outcome rather than attempt a blind resend.
            automaticReply = { accepted: false };
          }
        }
      } else if (!persistence.duplicate) {
        await this.context.outreachAutomationService?.scheduleReplyProcessing(conversationId, messageId);
      }
      if (outcome?.matched && !automaticReply?.accepted) {
        const { outreachInboundNeedsOperator } = await import('../outreach/bookFeature/inboundLifecycle.js');
        if (outreachInboundNeedsOperator(outcome, attachmentReviewRequired)) {
          await this.context.notificationService?.create({
            actor: 'admin', conversationId, type: 'system', title: 'Outreach reply needs review',
            bodyText: 'A matched Outreach reply needs an operator decision. Controlled inbox tests do not send a second message.',
            severity: 'warning', emailRequested: false, idempotencySeed: `outreach-inbound-review:${messageId}`,
          });
        }
      }
    } else {
      if (evaluateWorkflow) {
        await this.context.workflowEngineService.evaluate({ conversationId, event: { type: 'message_received', channel: 'email', sender, text: parsed.text, occurredAt: now } });
      }
      if (evaluateWorkflow) {
        if (attachmentReviewRequired) {
          await this.context.notificationService?.create({
            actor: 'admin',
            conversationId,
            type: 'system',
            title: 'Email attachment requires review',
            bodyText: 'An inbound email is preserved, but automatic reply generation is paused because one or more attachments did not complete clean malware scanning.',
            severity: 'warning',
            emailRequested: false,
            idempotencySeed: `email-attachment-review:${messageId}`,
          });
        } else {
          await scheduleInboundConversationAutomation({
            context: this.context,
            conversationId,
            actor: 'email-inbound-automation',
            scheduleFollowUp: true,
            triggerMessageId: messageId,
          });
        }
      }
    }
    return { duplicate: persistence.duplicate, conversationId, messageId, workflow: outreachReply ? outreachWorkflow : 'email_inbox', accountKey: account.key,
       managedAddress: effectiveManagedAddress, mailboxRole: effectiveMailboxRole, manualOnly: account.manualOnly === true,
       ...(threadIdentityReviewRequired ? { threadIdentityReviewRequired: true } : {}), attachments: attachmentResults };
  }

  async send({ conversationId, bodyText, bodyHtml = null, subject = '', recipients = [], cc = [], attachments = [], attachmentIds = [], idempotencyKey, scheduledDelivery =
     false, manualReply = false, beforeProviderHandoff = null, outreachOperator = null, operatorAction = false,
     sourceDraftId = '', reasonCategory = 'unspecified' }) {
    if (!this.context.config.emailEnabled) throw new CommsHubError(409, 'email_channel_disabled', 'Email channel is disabled.');
    if (!idempotencyKey) throw new CommsHubError(400, 'idempotency_key_required', 'Idempotency-Key is required.');
    const conversation = await this.context.repository.getConversation(conversationId);
    if (!conversation || conversation.channel !== 'email') throw new CommsHubError(404, 'email_conversation_not_found', 'Email conversation was not found.');
    if (emailThreadIdentityReviewRequired(conversation) && !manualReply) {
      throw new CommsHubError(409, 'email_thread_identity_review_required', 'This thread requires a deliberate operator reply.', {
        failureClass: 'permanent', publicMessage: 'Confirm the contact before replying to this isolated email thread.',
      });
    }
    let outreachDecisionId = null;
    let outreachLinkedDecisionId = establishedConversationMetadata(conversation).intelligenceDecisionId || null;
    if (String(conversation.workflow || '').startsWith('outreach_') && typeof beforeProviderHandoff !== 'function') {
      if (!manualReply || !outreachOperator) {
        throw new CommsHubError(409, 'outreach_handoff_required', 'Outreach delivery requires authorised controlled dispatch.');
      }
      if (cc.length) throw new CommsHubError(422, 'outreach_reply_cc_forbidden', 'An Outreach reply may only target the verified contact.');
      const { prepareOutreachOperatorReply, outreachExactTurnKey } = await import('../outreach/services/operatorReply.js');
      const admission = await prepareOutreachOperatorReply({ context: this.context, conversation, verifiedOperator: outreachOperator.identity,
        messageId: outreachOperator.messageId });
      if (recipients.some((item) => address(item) !== admission.recipient)) {
        throw new CommsHubError(422, 'outreach_reply_recipient_mismatch', 'An Outreach reply may only target the verified contact.');
      }
      recipients = [admission.recipient];
      idempotencyKey = outreachExactTurnKey(conversationId, outreachOperator.messageId);
      outreachDecisionId = stableId('outdec', conversationId, idempotencyKey);
      beforeProviderHandoff = async () => {
        const allowed = await admission.beforeProviderHandoff();
        if (!allowed || !this.context.intelligenceLedger?.enabled) return allowed;
        try {
          await this.context.intelligenceLedger.recordDecision({
            decisionKey: outreachDecisionId,
            service: conversation.workflow === 'outreach_book_feature' ? 'outreach_book_feature' : 'outreach_guest_article',
            conversationId,
            contactId: conversation.contact_id || null,
            channel: 'email',
            decisionKind: 'operator_reply',
            decisionVersion: 'outreach-operator-reply-v1',
            policyVersion: 'outreach-pilot-policy-v1',
            intent: conversation.workflow === 'outreach_book_feature' ? 'book_feature' : 'editor_reply',
            proposedAction: 'outreach_reply',
            eligible: true,
            featureSnapshot: { recipientEligible: true, lawfulBasisApproved: true, humanReviewRequired: false },
          });
          if (conversation.workflow === 'outreach_guest_article') {
            const target = await this.context.outreachAutomationService?.repository?.getTargetByConversation?.(conversationId);
            try { outreachLinkedDecisionId = JSON.parse(target?.metadata_json || '{}').intelligenceDecisionId || outreachLinkedDecisionId; } catch {}
          }
          if (outreachLinkedDecisionId) await this.context.intelligenceLedger.recordOutcome({ decisionId: outreachLinkedDecisionId,
            eventType: 'human_override', sourceType: 'verified_operator', sourceRef: outreachOperator.messageId, trustClass: 'operator_verified',
            metadata: { reasonCategory } });
        } catch (error) {
          warn('outreach.intelligenceLedger.captureFailed', { code: String(error?.code || error?.name || 'ledger_error').slice(0, 80) });
        }
        return allowed;
      };
      scheduledDelivery = true; // Never move the explicitly confirmed turn to a generic delayed action.
    }
    validateReplyBody(this.context, bodyText, bodyHtml);
    const workspace = await this.context.operationsRepository.getConversationWorkspace(conversationId);
    assertConversationReplyAllowed({ conversation, operations: workspace.operations });
    const thread = workspace.emailThread;
    const account = resolveEmailAccount(this.context, thread?.account_key || 'info');
    if (!account.enabled) throw new CommsHubError(409, 'email_mailbox_disabled', `Email mailbox ${account.key} is disabled.`);
    if (account.manualOnly && manualReply !== true) {
      throw new CommsHubError(409, 'email_mailbox_manual_only', `${account.address} is a manual-reply-only inbox.`, {
        failureClass: 'permanent',
        publicMessage: 'This inbox only allows an operator to send replies manually.',
      });
    }
    const mailClient = emailClientFor(this.context, account);
    const { to, cc: safeCc } = assertConversationReplyRecipients(this.context, conversation, recipients, cc);
    if (!to.length) throw new CommsHubError(422, 'email_recipient_missing', 'Email recipient is missing.');
    if (!scheduledDelivery && !acceptanceTestReply(conversation, this.context.now?.() || new Date()) && this.context.config.emailInitialReplyDelayEnabled && !hasOutboundMessages(conversation)) {
      if ((attachments || []).length) {
        throw new CommsHubError(422, 'email_initial_reply_inline_attachment_requires_storage', 'Delayed initial email replies require stored attachment IDs rather than inline attachment buffers.', {
          failureClass: 'permanent',
          publicMessage: 'Upload reply attachments to Comms Hub before scheduling the initial response.',
        });
      }
      return scheduleBusinessReply(this.context, {
        conversation,
        actionType: 'email_reply',
        idempotencyKey,
        seed: `${conversation.id}:initial-email-reply`,
        payload: { conversationId, bodyText, bodyHtml, subject, recipients: to, cc: safeCc, attachmentIds, idempotencyKey, manualReply,
          operatorAction, sourceDraftId, reasonCategory },
      });
    }
    const storedAttachments = [];
    for (const attachmentId of [...new Set((attachmentIds || []).map(String))].slice(0, 10)) {
      const item = await this.context.attachmentService.get(attachmentId);
      storedAttachments.push({ filename: item.record.filename, contentType: item.record.content_type, buffer: item.buffer });
    }
    const allAttachments = [...attachments, ...storedAttachments];
    const request = { conversationId, bodyText, bodyHtml, subject: subject || `Re: ${conversation.subject || ''}`, to, cc: safeCc };
    const attachmentFingerprints = allAttachments.map((item) => ({ filename: item.filename, contentType: item.contentType, sha256: sha256Hex(item.buffer) }));
    const requestSha256 = sha256Hex(JSON.stringify({ ...request, attachments: attachmentFingerprints }));
    const claim = await this.context.operationsRepository.claimChannelOutboundAction({ id: stableId('coa', idempotencyKey), idempotencyKey, conversationId, channel: 'email',
       actionType: 'reply', requestSha256 });
    if (!claim.acquired) {
      if (claim.duplicate) return { duplicate: true, providerMessageId: claim.existing.provider_message_id };
      throw new CommsHubError(409, 'email_send_in_progress', 'Email send is already in progress.');
    }
    let providerAccepted = false;
    let providerMessageId = null;
    try {
      const references = JSON.parse(thread?.references_json || '[]');
      if (beforeProviderHandoff && !await beforeProviderHandoff()) {
        throw new CommsHubError(409, 'outreach_handoff_denied', 'Controlled dispatch admission was denied.', { failureClass: 'permanent' });
      }
      const sent = await mailClient.sendMessage({ to, cc: safeCc, subject: request.subject, bodyText, bodyHtml, inReplyTo: thread?.internet_message_id || '', references,
         attachments: allAttachments });
      providerAccepted = true;
      providerMessageId = sent?.messageId || null;
      const at = new Date().toISOString();
      if (outreachDecisionId && this.context.intelligenceLedger?.enabled) {
        try {
          await this.context.intelligenceLedger.recordOutcome({ decisionId: outreachDecisionId,
            eventType: providerMessageId ? 'delivery_accepted' : 'delivery_unknown', sourceType: 'provider_handoff',
            sourceRef: providerMessageId || idempotencyKey, occurredAt: at });
        } catch (error) {
          warn('outreach.intelligenceLedger.outcomeFailed', { code: String(error?.code || error?.name || 'ledger_error').slice(0, 80) });
        }
      }
      await this.context.operationsRepository.recordOutboundMessage({ id: stableId('msg', 'email-out', sent.messageId), conversationId, sender: account.address, recipients: [
        ...to, ...safeCc], subject: request.subject, bodyText, bodyHtml, providerMessageId: sent.messageId, receivedAt: at, metadata: { inReplyTo: thread?.internet_message_id || null, references } });
      await this.context.operationsRepository.upsertEmailThread({ id: thread?.id || stableId('eth', conversationId), conversationId, accountKey: account.key, mailbox:
         account.mailbox, providerThreadKey: thread?.provider_thread_key || conversationId, internetMessageId: sent.messageId, references: [...references, sent.messageId],
            lastUid: thread?.last_uid || null, createdAt: thread?.created_at || at, metadata: {} });
      await this.context.operationsRepository.completeChannelOutboundAction({ idempotencyKey, providerMessageId: sent.messageId, response: sent, at });
      if (outreachDecisionId && this.context.intelligenceLedger?.enabled) {
        try { await this.context.intelligenceLedger.recordOutcome({ decisionId: outreachDecisionId, eventType: 'operator_sent',
          sourceType: 'verified_operator', sourceRef: sent.messageId || idempotencyKey, trustClass: 'operator_verified', occurredAt: at,
          metadata: { reasonCategory } }); }
        catch (error) { warn('outreach.intelligenceLedger.outcomeFailed', { code: String(error?.code || error?.name || 'ledger_error').slice(0, 80) }); }
      } else if (operatorAction) await captureOperatorUiReply(this.context, { conversationId, channel: 'email', idempotencyKey,
        sourceDraftId, bodyText, reasonCategory, providerMessageId: sent.messageId || '', occurredAt: at });
      return { duplicate: false, providerMessageId: sent.messageId };
    } catch (error) {
      throw await persistOutboundFailure(this.context.operationsRepository, { error, idempotencyKey, providerAccepted, providerMessageId });
    }
  }

  async sendFormResponse({ conversationId, bodyText, bodyHtml = null, subject = '', idempotencyKey, scheduledDelivery = false }) {
    if (!this.context.config.emailEnabled) throw new CommsHubError(409, 'email_channel_disabled', 'Email channel is disabled.');
    if (!idempotencyKey) throw new CommsHubError(400, 'idempotency_key_required', 'Idempotency-Key is required.');
    const conversation = await this.context.repository.getConversation(conversationId);
    if (!conversation || conversation.channel !== 'form') throw new CommsHubError(404, 'form_conversation_not_found', 'Form conversation was not found.');
    validateReplyBody(this.context, bodyText, bodyHtml);
    const operations = await this.context.operationsRepository.getConversationOperations(conversationId);
    assertConversationReplyAllowed({ conversation, operations });
    const recipient = address(conversation.contact?.primary_email);
    if (!recipient) throw new CommsHubError(422, 'form_reply_recipient_missing', 'Verified form submission has no reply email address.');
    if (!scheduledDelivery && !acceptanceTestReply(conversation, this.context.now?.() || new Date()) && this.context.config.formReplyDelayEnabled && !hasOutboundMessages(conversation)) {
      return scheduleBusinessReply(this.context, {
        conversation,
        actionType: 'form_reply',
        idempotencyKey,
        seed: `${conversation.id}:jotform-processed-reply`,
        payload: { conversationId, bodyText, bodyHtml, subject, idempotencyKey },
      });
    }
    const request = { conversationId, bodyText, bodyHtml, subject: subject || `Re: ${conversation.subject || 'your submission'}`, to: [recipient] };
    const requestSha256 = sha256Hex(JSON.stringify(request));
    const claim = await this.context.operationsRepository.claimChannelOutboundAction({
      id: stableId('coa', idempotencyKey), idempotencyKey, conversationId, channel: 'form', actionType: 'processed_reply', requestSha256,
    });
    if (!claim.acquired) {
      if (claim.duplicate) return { duplicate: true, providerMessageId: claim.existing.provider_message_id };
      throw new CommsHubError(409, 'form_reply_in_progress', 'Processed form reply is already in progress.');
    }
    let providerAccepted = false;
    let providerMessageId = null;
    try {
      const sent = await this.context.oneComMail.sendMessage({
        to: [recipient],
        subject: request.subject,
        bodyText,
        bodyHtml,
      });
      providerAccepted = true;
      providerMessageId = sent?.messageId || null;
      const at = new Date().toISOString();
      await this.context.operationsRepository.recordOutboundMessage({
        id: stableId('msg', 'form-email-out', sent.messageId),
        conversationId,
        sender: this.context.config.oneComEmailAddress,
        recipients: [recipient],
        subject: request.subject,
        bodyText,
        bodyHtml,
        providerMessageId: sent.messageId,
        receivedAt: at,
        metadata: { deliveryChannel: 'email', sourceChannel: 'form', processedSubmissionReply: true },
      });
      await this.context.operationsRepository.completeChannelOutboundAction({ idempotencyKey, providerMessageId: sent.messageId, response: sent, at });
      return { duplicate: false, providerMessageId: sent.messageId };
    } catch (error) {
      throw await persistOutboundFailure(this.context.operationsRepository, { error, idempotencyKey, providerAccepted, providerMessageId });
    }
  }

  async sendSystemNotification(notification) {
    const recipient = this.context.config.notificationEmailMap?.[notification.actor] || this.context.config.notificationDefaultEmail;
    if (!recipient) {
      throw new CommsHubError(503, 'notification_email_recipient_unconfigured', 'Notification email was requested but no recipient is configured.', {
        failureClass: 'permanent',
        publicMessage: 'Notification email delivery is not configured.',
      });
    }
    return this.context.oneComMail.sendMessage({
      to: [recipient],
      subject: `[AIMS Comms Hub] ${notification.title}`,
      bodyText: notification.body_text,
      messageId: `${notification.id}@aims.local`,
    });
  }
}
export default CommsHubEmailService;
