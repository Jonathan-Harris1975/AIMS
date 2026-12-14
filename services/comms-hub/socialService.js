import { CommsHubError } from "./errors.js";
import { newCorrelationId, sha256Hex, stableId } from "./domain/ids.js";
import { normaliseZernioEvent, zernioWebhookEventsForFamily } from "./domain/zernioWebhook.js";
import { executeSocialAction } from './socialActionsService.js';
import { humanContactOffer, humanContactRequested, humanHandoffStatus, notifyHumanHandoff } from './humanContactService.js';
import { safeErrorLog } from './domain/redaction.js';
import { scheduleInboundConversationAutomation } from './inboundAutomationService.js';
import { log } from '../../logger.js';

function text(value) {
  return value === undefined || value === null ? "" : String(value).trim();
}

function iso(value, fallback = new Date().toISOString()) {
  const parsed = new Date(value || fallback);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : fallback;
}

function stablePayloadHash(payload) {
  return sha256Hex(JSON.stringify(payload));
}

function normalisedTimestamp(value) {
  const candidate = text(value);
  if (!candidate) return "";
  const parsed = new Date(candidate);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : "";
}

function firstTimestamp(...values) {
  for (const value of values) {
    const candidate = normalisedTimestamp(value);
    if (candidate) return candidate;
  }
  return "";
}

function isFreshAtOrAfter(timestamp, cutoff) {
  const floor = normalisedTimestamp(cutoff);
  if (!floor) return true;
  const occurredAt = normalisedTimestamp(timestamp);
  return Boolean(occurredAt) && occurredAt >= floor;
}

function polledMessageActivityAt(message) {
  if (message?.isDeleted) return firstTimestamp(message?.deletedAt, message?.createdAt, message?.sentAt, message?.timestamp);
  if (message?.isEdited) return firstTimestamp(message?.editedAt, message?.createdAt, message?.sentAt, message?.timestamp);
  return firstTimestamp(message?.createdAt, message?.sentAt, message?.timestamp);
}

function polledCommentActivityAt(comment) {
  return firstTimestamp(comment?.createdTime, comment?.createdAt, comment?.timestamp);
}

function syntheticEnvelope({ family, platform, eventType, eventId, timestamp, payload }) {
  const rawBody = Buffer.from(JSON.stringify(payload));
  return Object.freeze({
    family,
    platform,
    eventType,
    eventId,
    receivedAt: iso(timestamp),
    payload,
    rawBody,
    payloadSha256: sha256Hex(rawBody),
  });
}

export async function withZernioAcceptanceDeadline(operation, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new CommsHubError(
        503,
        "zernio_ack_deadline_exceeded",
        `Zernio webhook acceptance exceeded ${timeoutMs}ms.`,
        {
          retryable: true,
          failureClass: "temporary",
          publicMessage: "Webhook acceptance timed out; retry delivery.",
        }
      ));
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve(operation), timeout]);
  } finally {
    clearTimeout(timer);
  }
}


async function scheduleAttachmentIngestion(event, context) {
  if (!context.workflowEngineService || !Array.isArray(event.attachments) || !event.attachments.length || !event.conversationId || !event.messageId) return;
  const dueAt = new Date(Date.now() + 1_000).toISOString();
  for (const attachment of event.attachments) {
    if (!attachment?.url) continue;
    const attachmentId = `${event.messageId}:${attachment.id}`;
    await context.workflowEngineService.schedule({
      conversationId: event.conversationId,
      actionType: "attachment_ingest",
      dueAt,
      payload: {
        attachmentId,
        providerUrl: attachment.url,
        filename: attachment.name || attachment.type || "attachment",
        provider: "zernio",
        metadata: { conversationId: event.conversationId, channel: event.threadType === "dm" ? "social_dm" : "social_comment" },
      },
      idempotencyKey: `attachment-ingest:${attachmentId}`,
    }, { actor: "zernio-intake", role: "admin" });
  }
}


export async function ingestSocialAttachments(event, context) {
  if (!context.attachmentService || !Array.isArray(event.attachments) || !event.attachments.length || !event.conversationId || !event.messageId) return;
  for (const attachment of event.attachments) {
    if (!attachment?.url) continue;
    const attachmentId = `${event.messageId}:${attachment.id}`;
    try {
      const existing = await context.operationsRepository?.getAttachmentObject?.(attachmentId);
      if (existing?.scan_status === "clean" && !existing?.deleted_at) continue;
      await context.repository.markAttachmentStatus?.(attachmentId, "pending");
      await context.attachmentService.ingestReference({
        attachmentId,
        providerUrl: attachment.url,
        filename: attachment.name || attachment.type || "attachment",
        provider: "zernio",
        metadata: {
          conversationId: event.conversationId,
          contactId: event.contactId || null,
          messageId: event.messageId,
          channel: event.threadType === "dm" ? "social_dm" : "social_comment",
          platform: event.platform,
          credentialFamily: event.family,
        },
      });
    } catch (error) {
      await context.repository.markAttachmentStatus?.(attachmentId, "ingest_failed", {
        code: error?.code || "attachment_ingest_failed",
        failureClass: error?.failureClass || null,
      }).catch?.(() => {});
    }
  }
}

function kickSocialAttachmentIngestion(event, context) {
  if (!Array.isArray(event?.attachments) || !event.attachments.length) return;
  queueMicrotask(() => { void ingestSocialAttachments(event, context); });
}


export async function handleSocialDmHumanContact(event, context) {
  if (!event || event.threadType !== 'dm' || event.direction !== 'inbound' || !event.bodyText || !event.conversationId) return;
  const conversation = context.repository?.getConversation
    ? await context.repository.getConversation(event.conversationId).catch(() => null)
    : null;
  if (conversation?.messages?.some((message) => message.id === event.messageId && message.direction === "outbound")) return;
  const priorMessages = (conversation?.messages || []).slice(0, -1);
  const priorOffer = priorMessages.some((message) => message?.direction === 'outbound' && /contact me form|available for (?:a )?(?:live )?hand-off/i.test(String(message?.body_text || '')));
  const requested = humanContactRequested(event.bodyText);
  if (!requested) return;

  const handoff = humanHandoffStatus(context.config, context.now ? new Date(context.now()) : new Date());
  if (handoff.available) {
    await notifyHumanHandoff({ context, conversationId: event.conversationId, reason: 'explicit_social_dm_human_request', idempotencySeed: `social-handoff:${event.messageId}` });
  }

  if (context.config.socialMonitorOnly === true || priorOffer) return;
  const message = humanContactOffer({ available: handoff.available, contactUrl: context.config.jotformForms?.contact?.url || '' });
  try {
    await executeSocialAction({
      conversationId: event.conversationId,
      action: 'reply',
      body: { message },
      idempotencyKey: `social-human-contact:${event.messageId}`,
      context,
    });
  } catch (error) {
    log.warn('commsHub.social.humanContactOfferFailed', { conversationId: event.conversationId, platform: event.platform, error: safeErrorLog(error) });
    throw error;
  }
}

function kickSocialDmHumanContact(event, context) {
  if (!event || event.threadType !== 'dm' || event.direction !== 'inbound') return;
  queueMicrotask(() => { void handleSocialDmHumanContact(event, context).catch((error) => log.warn('commsHub.social.humanContactHandlingFailed', { conversationId:
     event.conversationId, error: safeErrorLog(error) })); });
}

async function scheduleSocialDmHumanContact(event, context) {
  if (!event || event.kind !== 'message' || event.threadType !== 'dm' || event.direction !== 'inbound' || !event.conversationId || !event.messageId) return null;
  if (!humanContactRequested(event.bodyText)) return null;
  if (!context.operationsRepository?.scheduleDelayedAction) {
    kickSocialDmHumanContact(event, context);
    return null;
  }
  const idempotencyKey = `social-human-contact:${event.messageId}`;
  const now = context.now ? new Date(context.now()) : new Date();
  const action = await context.operationsRepository.scheduleDelayedAction({
    id: stableId('dla', idempotencyKey),
    conversationId: event.conversationId,
    actionType: 'recheck',
    payload: {
      socialHumanContact: true,
      event: {
        threadType: event.threadType,
        direction: event.direction,
        bodyText: String(event.bodyText || '').slice(0, 10_000),
        conversationId: event.conversationId,
        messageId: event.messageId,
        platform: event.platform,
      },
    },
    dueAt: now.toISOString(),
    maxAttempts: 6,
    idempotencyKey,
    actor: 'social-human-contact',
    createdAt: now.toISOString(),
  });
  if (typeof context.delayedActionWorker?.runOnce === 'function') {
    queueMicrotask(() => void context.delayedActionWorker.runOnce().catch((error) => {
      log.warn('commsHub.social.workerNudgeFailed', { conversationId: event.conversationId, error: safeErrorLog(error) });
    }));
  }
  return action;
}


async function scheduleSocialConversationAutomation(event, context) {
  if (!event || !['message', 'comment'].includes(event.kind) || event.direction !== 'inbound' || !event.bodyText || !event.conversationId) return false;
  if (event.threadType === 'dm' && humanContactRequested(event.bodyText)) return false;
  if (Array.isArray(event.attachments) && event.attachments.length) {
    await context.notificationService?.create?.({
      actor: 'admin',
      conversationId: event.conversationId,
      type: 'system',
      title: 'Social attachment requires review',
      bodyText: 'An inbound social message is preserved, but automatic reply generation is paused until its attachment has been reviewed.',
      severity: 'warning',
      emailRequested: false,
      idempotencySeed: `social-attachment-review:${event.messageId}`,
    });
    return false;
  }
  const scheduled = await scheduleInboundConversationAutomation({
    context,
    conversationId: event.conversationId,
    actor: `social-${event.platform || 'unknown'}-automation`,
    scheduleFollowUp: true,
    triggerMessageId: event.messageId,
  });
  return scheduled.scheduled;
}

async function recordSocialIntelligenceOutcome(event, context) {
  if (!event || event.direction !== 'inbound' || !event.conversationId || !event.messageId || !context.intelligenceLedger?.enabled) return;
  const eventType = event.threadType === 'dm' && humanContactRequested(event.bodyText) ? 'human_requested' : 'visitor_continued';
  try {
    await context.intelligenceLedger.recordConversationOutcome({ conversationId: event.conversationId, eventType,
      sourceType: `social_${event.platform || 'unknown'}`, sourceRef: event.messageId, trustClass: 'external_unverified',
      attributionStatus: 'attributed', occurredAt: event.receivedAt || null });
  } catch (error) {
    log.warn('commsHub.intelligenceLedger.outcomeFailed', { error: safeErrorLog(error), platform: event.platform || null });
  }
}

async function recordSocialDeliveryOutcome(event, context) {
  if (event?.kind !== "message_status" || !context.intelligenceLedger?.enabled) return false;
  const status = String(event.metadata?.deliveryStatus || "").toLowerCase();
  const eventType = status === "delivered" ? "delivery_confirmed" : status === "failed" ? "delivery_failed" : null;
  if (!eventType) return false;
  try {
    return await context.intelligenceLedger.recordProviderOutcome({ providerMessageId: event.providerMessageId,
      eventType, sourceType: `social_${event.platform || "unknown"}_provider_status`, occurredAt: event.occurredAt });
  } catch (error) {
    log.warn("commsHub.intelligenceLedger.deliveryOutcomeFailed", { error: safeErrorLog(error), platform: event.platform || null });
    return false;
  }
}

export async function processZernioWebhook({ envelope, correlationId, context }) {
  const event = normaliseZernioEvent(envelope, { correlationId, source: "webhook" });
  if (event.kind === "test") return { test: true, duplicate: false, event };
  const persistence = await context.repository.persistZernioEvent(event);
  await recordSocialDeliveryOutcome(persistence.outboundEcho ? { ...event, direction: "outbound" } : event, context);
  if (persistence.outboundEcho) return { test: false, ...persistence, event: { ...event, direction: "outbound" } };
  if (!persistence.duplicate) await recordSocialIntelligenceOutcome(event, context);
  await scheduleAttachmentIngestion(event, context);
  await scheduleSocialDmHumanContact(event, context);
  await scheduleSocialConversationAutomation(event, context);
  if (!persistence.duplicate) kickSocialAttachmentIngestion(event, context);
  return { test: false, ...persistence, event };
}

export async function persistPolledConversation({ family, platform, conversation, messages, context, freshSince = "" }) {
  const accountId = text(conversation?.accountId);
  const conversationId = text(conversation?.id);
  if (!accountId || !conversationId) return { processed: 0, duplicates: 0 };

  let processed = 0;
  let duplicates = 0;
  for (const message of messages || []) {
    const providerMessageId = text(message?.id);
    if (!providerMessageId) continue;
    const activityAt = polledMessageActivityAt(message);
    if (!isFreshAtOrAfter(activityAt, freshSince)) continue;
    const direction = text(message?.direction).toLowerCase();
    const messageText = text(message?.message);
    const messageAttachments = Array.isArray(message?.attachments) ? message.attachments : [];
    const eventType = message?.isDeleted
      ? "message.deleted"
      : message?.isEdited
        ? "message.edited"
        : ["outgoing", "outbound", "sent"].includes(direction) ? "message.sent" : "message.received";
    // Zernio can return historical/system inbox records that have an ID and
    // lifecycle metadata but no user-visible text or attachment. They are not
    // actionable messages and must not abort the entire Facebook/Instagram
    // polling job.
    if (!message?.isDeleted && !message?.isEdited && !messageText && messageAttachments.length === 0) continue;
    const fingerprint = stablePayloadHash({
      message: messageText,
      attachments: messageAttachments,
      isEdited: Boolean(message?.isEdited),
      isDeleted: Boolean(message?.isDeleted),
      deliveryStatus: message?.deliveryStatus || null,
      editedAt: message?.editedAt || null,
      deletedAt: message?.deletedAt || null,
      readAt: message?.readAt || null,
    }).slice(0, 16);
    const payload = {
      id: `poll:${family}:${platform}:message:${accountId}:${providerMessageId}:${fingerprint}`,
      event: eventType,
      timestamp: activityAt || conversation?.updatedTime || conversation?.updatedAt || new Date().toISOString(),
      account: { accountId, platform, username: conversation?.accountUsername || null },
      conversation: {
        id: conversationId,
        platformConversationId: conversationId,
        platform,
        accountId,
        status: conversation?.status || "active",
        participantId: conversation?.participantId || message?.senderId || null,
        participantName: conversation?.participantName || message?.senderName || null,
        participantPicture: conversation?.participantPicture || null,
      },
      message: {
        id: providerMessageId,
        platformMessageId: providerMessageId,
        conversationId,
        accountId,
        platform,
        text: messageText,
        direction,
        sender: {
          id: message?.senderId || conversation?.participantId || null,
          name: message?.senderName || conversation?.participantName || null,
          isOwner: ["outgoing", "outbound", "sent"].includes(direction),
        },
        attachments: messageAttachments,
        createdAt: activityAt || null,
        deliveryStatus: message?.deliveryStatus || null,
        metadata: {
          storyReply: Boolean(message?.storyReply),
          isStoryMention: Boolean(message?.isStoryMention),
          ...(message?.postContext ? { postContext: message.postContext } : {}),
          ...(message?.sourcePost ? { sourcePost: message.sourcePost } : {}),
          ...(message?.post ? { post: message.post } : {}),
          ...(message?.story ? { story: message.story } : {}),
        },
      },
    };
    const envelope = syntheticEnvelope({
      family,
      platform,
      eventType,
      eventId: payload.id,
      timestamp: payload.timestamp,
      payload,
    });
    const event = normaliseZernioEvent(envelope, { correlationId: newCorrelationId(), source: "poll" });
    const result = await context.repository.persistZernioEvent(event);
    await recordSocialDeliveryOutcome(result.outboundEcho ? { ...event, direction: "outbound" } : event, context);
    if (result.outboundEcho) continue;
    if (!result.duplicate) await recordSocialIntelligenceOutcome(event, context);
    await scheduleAttachmentIngestion(event, context);
    await scheduleSocialDmHumanContact(event, context);
    await scheduleSocialConversationAutomation(event, context);
    if (!result.duplicate) kickSocialAttachmentIngestion(event, context);
    processed += result.duplicate ? 0 : 1;
    duplicates += result.duplicate ? 1 : 0;
  }
  return { processed, duplicates };
}

function flattenComments(comments) {
  const output = [];
  const visit = (comment) => {
    if (!comment || typeof comment !== "object") return;
    output.push(comment);
    for (const reply of Array.isArray(comment.replies) ? comment.replies : []) visit(reply);
  };
  for (const comment of comments || []) visit(comment);
  return output;
}

export async function persistPolledComments({ family, platform, post, comments, context, freshSince = "" }) {
  const accountId = text(post?.accountId);
  const postId = text(post?.id);
  if (!accountId || !postId) return { processed: 0, duplicates: 0 };

  let processed = 0;
  let duplicates = 0;
  for (const comment of flattenComments(comments)) {
    const commentId = text(comment?.id);
    if (!commentId) continue;
    const activityAt = polledCommentActivityAt(comment);
    if (!isFreshAtOrAfter(activityAt, freshSince)) continue;
    const fingerprint = stablePayloadHash({
      message: comment?.message || "",
      from: comment?.from || {},
      parentId: comment?.parentId || null,
      isHidden: Boolean(comment?.isHidden),
      likeCount: Number(comment?.likeCount || 0),
    }).slice(0, 16);
    const timestamp = activityAt || post?.createdTime || post?.createdAt || new Date().toISOString();
    const payload = {
      id: `poll:${family}:${platform}:comment:${accountId}:${postId}:${commentId}:${fingerprint}`,
      event: "comment.received",
      timestamp,
      account: { accountId, platform, username: post?.accountUsername || null },
      post: {
        id: postId,
        platformPostId: postId,
        platform,
        permalink: post?.permalink || post?.url || null,
        title: post?.title || post?.name || null,
        content: post?.content || post?.message || post?.caption || post?.description || null,
        createdTime: post?.createdTime || post?.createdAt || null,
      },
      comment: {
        ...comment,
        id: commentId,
        platformCommentId: commentId,
        postId,
        platformPostId: postId,
        accountId,
        platform,
      },
    };
    const envelope = syntheticEnvelope({
      family,
      platform,
      eventType: "comment.received",
      eventId: payload.id,
      timestamp,
      payload,
    });
    const event = normaliseZernioEvent(envelope, { correlationId: newCorrelationId(), source: "poll" });
    const result = await context.repository.persistZernioEvent(event);
    if (result.outboundEcho) continue;
    await scheduleAttachmentIngestion(event, context);
    await scheduleSocialDmHumanContact(event, context);
    await scheduleSocialConversationAutomation(event, context);
    if (!result.duplicate) kickSocialAttachmentIngestion(event, context);
    processed += result.duplicate ? 0 : 1;
    duplicates += result.duplicate ? 1 : 0;
  }
  return { processed, duplicates };
}

export async function reconcileZernioWebhook({ family, context }) {
  const client = context.zernio?.[family];
  const familyConfig = context.config.zernioFamilies?.[family];
  if (!client || !familyConfig?.enabled) {
    throw new CommsHubError(503, "zernio_family_disabled", `Zernio ${family} channel is disabled.`, {
      publicMessage: "Social channel is not enabled.",
    });
  }
  if (!context.config.publicBaseUrl) {
    throw new CommsHubError(503, "comms_hub_public_url_missing", "COMMS_HUB_PUBLIC_BASE_URL is required for webhook registration.", {
      publicMessage: "Comms Hub public URL is not configured.",
    });
  }

  const url = `${context.config.publicBaseUrl}/comms-hub/intake/zernio/${family}`;
  const events = zernioWebhookEventsForFamily(family).filter((event) => event !== "webhook.test");
  const listing = await client.listWebhooks();
  const webhooks = Array.isArray(listing?.webhooks) ? listing.webhooks : [];
  const existing = webhooks.find((entry) => text(entry?.name) === familyConfig.webhookName)
    || webhooks.find((entry) => text(entry?.url) === url);

  const desired = {
    name: familyConfig.webhookName,
    url,
    secret: familyConfig.webhookSecret,
    events,
    isActive: true,
  };
  if (!existing) {
    const created = await client.createWebhook(desired);
    return { family, operation: "created", webhook: created?.webhook || null, desired: { name: desired.name, url, events } };
  }

  // Zernio's list response does not expose the configured secret. Always update
  // an existing webhook so secret rotation is applied even when the visible
  // name, URL, event list and active state are unchanged.
  const updated = await client.updateWebhook({ _id: existing._id || existing.id, ...desired });
  return { family, operation: "updated", webhook: updated?.webhook || null, desired: { name: desired.name, url, events } };
}


export async function reconcileEnabledZernioWebhooks({ context }) {
  const enabledFamilies = Object.entries(context?.config?.zernioFamilies || {})
    .filter(([, family]) => family?.enabled)
    .map(([family]) => family);
  if (!enabledFamilies.length) {
    throw new CommsHubError(503, "zernio_no_enabled_families", "No Zernio social channel families are enabled.", {
      publicMessage: "No social channels are enabled.",
    });
  }
  const families = {};
  for (const family of enabledFamilies) {
    families[family] = await reconcileZernioWebhook({ family, context });
  }
  return { enabledFamilies, families };
}
