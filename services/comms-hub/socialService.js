import { CommsHubError } from "./errors.js";
import { newCorrelationId, sha256Hex, stableId } from "./domain/ids.js";
import { normaliseZernioEvent, zernioWebhookEventsForFamily } from "./domain/zernioWebhook.js";
import { executeSocialAction } from './socialActionsService.js';
import { humanContactOffer, humanContactRequested, humanHandoffStatus, notifyHumanHandoff } from './humanContactService.js';
import { safeErrorLog } from './domain/redaction.js';
import { scheduleInboundConversationAutomation } from './inboundAutomationService.js';
import { SAGE_AIMS_PUBLIC_BASE } from "../../config/aimsIngressContract.js";
import { inspectZernioRegistration } from "./domain/sageZernioRegistration.js";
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
  const offerText = /contact me form|available for (?:a )?(?:live )?hand-off|flag this conversation for Jonathan/i;
  const priorOffer = priorMessages.some((message) => message?.direction === 'outbound' && offerText.test(String(message?.body_text || '')));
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

export async function processZernioWebhook({ envelope, correlationId, context }) {
  const event = normaliseZernioEvent(envelope, { correlationId, source: "webhook" });
  if (event.kind === "test") return { test: true, duplicate: false, event };
  const persistence = await context.repository.persistZernioEvent(event);
  if (persistence.outboundEcho) return { test: false, ...persistence, event: { ...event, direction: "outbound" } };
  await scheduleAttachmentIngestion(event, context);
  await scheduleSocialDmHumanContact(event, context);
  await scheduleSocialConversationAutomation(event, context);
  if (!persistence.duplicate) kickSocialAttachmentIngestion(event, context);
  return { test: false, ...persistence, event };
}

// Only the poll adapter may isolate an individual malformed record. Keep the
// signed webhook validator strict. Evidence comes before cursor advancement.
async function retainMalformedPolledMessage({ family, platform, accountId, conversationId, message, context }) {
  if (!context.operationsRepository?.getQuarantineItem || !context.quarantineService?.quarantine) {
    throw new CommsHubError(503, "zernio_poll_evidence_unavailable", "Malformed-message disposition storage is unavailable.", {
      failureClass: "temporary", retryable: true,
    });
  }
  const raw = Buffer.from(JSON.stringify(message), "utf8");
  const digest = sha256Hex(raw);
  const sourceType = "social_poll_message";
  // Exact content identity deduplicates overlaps and restart. Never retain
  // untrusted provider fields, raw bodies, URLs, identifiers or credentials.
  const sourceId = stableId("spm", family, platform, accountId, conversationId, message.id, digest);
  const id = stableId("qua", sourceType, sourceId);
  const shape = value => value == null ? "absent" : Array.isArray(value) ? "array" : typeof value;
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const metadata = {
    family, platform, sha256: digest, byteLength: raw.length, disposition: "no_send_manual_review",
    contentFields: [message.message, message.text, message.body, message.caption].map(shape),
    attachmentsShape: shape(message.attachments), attachmentCount: attachments.length,
    attachmentShapes: attachments.slice(0, 8).map(value => ({
      shape: shape(value), url: shape(value?.url), imageUrl: shape(value?.imageUrl), mediaUrl: shape(value?.mediaUrl),
    })),
  };
  const prior = await context.operationsRepository.getQuarantineItem(id);
  if (!prior) {
    const receipt = await context.quarantineService.quarantine({
      sourceType, sourceId, failureClass: "permanent",
      errorCode: "zernio_message_content_missing",
      errorMessage: "Polled message has unusable content; redacted structural evidence retained; no reply sent.",
      attempts: 1, metadata,
    });
    if (receipt?.id !== id) {
      throw new CommsHubError(503, "zernio_poll_quarantine_unconfirmed", "Malformed-message quarantine was not confirmed.", {
        failureClass: "temporary", retryable: true,
      });
    }
  }
  // Preserve the existing operator disposition on overlap or restart and
  // use existing quarantine retention, without creating private raw objects.
  const confirmed = await context.operationsRepository.getQuarantineItem(id);
  if (confirmed?.source_type !== sourceType || confirmed.source_id !== sourceId
    || confirmed.payload_reference !== null || confirmed.metadata?.sha256 !== digest
    || confirmed.metadata?.byteLength !== raw.length
    || confirmed.metadata?.disposition !== "no_send_manual_review") {
    throw new CommsHubError(503, "zernio_poll_quarantine_unconfirmed", "Malformed-message quarantine readback failed.", {
      failureClass: "temporary", retryable: true,
    });
  }
}

export async function persistPolledConversation({ family, platform, conversation, messages, context, freshSince = "" }) {
  const accountId = text(conversation?.accountId);
  const conversationId = text(conversation?.id);
  if (!accountId || !conversationId) return { processed: 0, duplicates: 0 };

  let processed = 0;
  let duplicates = 0;
  let noMessageRecords = 0;
  let quarantinedRecords = 0;
  for (const message of messages || []) {
    const providerMessageId = text(message?.id);
    if (!providerMessageId) continue;
    const activityAt = polledMessageActivityAt(message);
    if (!isFreshAtOrAfter(activityAt, freshSince)) continue;
    const direction = text(message?.direction).toLowerCase();
    // The inbox endpoint uses message; the normalizer already supports these
    // alternate string fields. Never coerce structured content into fake text.
    const textCandidates = [message?.message, message?.text, message?.body, message?.caption];
    const messageText = textCandidates.find(value => typeof value === "string" && value.trim())?.trim() || "";
    const rawAttachments = Array.isArray(message?.attachments) ? message.attachments : [];
    // Match the domain's supported URL fields, but refuse object-to-string
    // coercion. Keep the original nonempty shape for quarantine decisions.
    const messageAttachments = rawAttachments.filter(attachment => attachment && typeof attachment === "object"
      && [attachment.url, attachment.imageUrl, attachment.mediaUrl].some(value => typeof value === "string" && value.trim()))
      .map(attachment => Object.fromEntries(Object.entries(attachment).filter(([key, value]) =>
        !["url", "imageUrl", "mediaUrl"].includes(key) || typeof value === "string")));
    const eventType = message?.isDeleted
      ? "message.deleted"
      : message?.isEdited
        ? "message.edited"
        : ["outgoing", "outbound", "sent"].includes(direction) ? "message.sent" : "message.received";
    // Zernio can return historical/system inbox records that have an ID and
    // lifecycle metadata but no user-visible text or attachment. They are not
    // actionable messages and must not abort the entire Facebook/Instagram
    // polling job.
    if (!message?.isDeleted && !message?.isEdited && !messageText && rawAttachments.length === 0
      && textCandidates.every(value => value == null || typeof value === "string")
      && (message?.attachments == null || Array.isArray(message.attachments))) {
      noMessageRecords += 1;
      continue;
    }
    const fingerprint = stablePayloadHash({
      message: messageText,
      attachments: rawAttachments,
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
    let event;
    try {
      event = normaliseZernioEvent(envelope, { correlationId: newCorrelationId(), source: "poll" });
    } catch (error) {
      // Only this exact known content-validation error is record-local.
      // Identity, authentication, R2 and D1 errors still stop the job.
      if (error?.code !== "zernio_message_content_missing" || error.statusCode !== 422) throw error;
      await retainMalformedPolledMessage({ family, platform, accountId, conversationId, message, context });
      quarantinedRecords += 1;
      continue;
    }
    const result = await context.repository.persistZernioEvent(event);
    if (result.outboundEcho) continue;
    await scheduleAttachmentIngestion(event, context);
    await scheduleSocialDmHumanContact(event, context);
    await scheduleSocialConversationAutomation(event, context);
    if (!result.duplicate) kickSocialAttachmentIngestion(event, context);
    processed += result.duplicate ? 0 : 1;
    duplicates += result.duplicate ? 1 : 0;
  }
  return { processed, duplicates,
    ...(noMessageRecords ? { noMessageRecords } : {}),
    ...(quarantinedRecords ? { quarantinedRecords } : {}) };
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
  const sageTarget = context.config.publicBaseUrl === SAGE_AIMS_PUBLIC_BASE;
  if (context.config.sagePrivateIngressEnabled && !sageTarget) {
    throw new CommsHubError(503, "zernio_registration_origin_invalid", "Selected SAGE ingress requires its exact canonical origin.");
  }
  const listing = await client.listWebhooks();
  const webhooks = Array.isArray(listing?.webhooks) ? listing.webhooks : [];
  let existing, unrelatedBefore;
  if (sageTarget || context.config.sagePrivateIngressEnabled) {
    const { candidate, projection, unrelated } = inspectZernioRegistration(family, listing);
    unrelatedBefore = unrelated;
    if (!context.config.sagePrivateIngressEnabled) return { family, operation: "held_pending_sage_cutover", registrationPlan: projection };
    if (projection.ambiguous || familyConfig.webhookName !== projection.name) {
      throw new CommsHubError(409, "zernio_registration_ambiguous", "Named Zernio registration requires operator review before cutover.");
    }
    existing = candidate;
  } else {
    existing = webhooks.find((entry) => text(entry?.name) === familyConfig.webhookName)
      || webhooks.find((entry) => text(entry?.url) === url);
  }

  const desired = {
    name: familyConfig.webhookName,
    url,
    secret: familyConfig.webhookSecret,
    events,
    isActive: true,
  };
  if (sageTarget && context.config.sagePrivateIngressEnabled) {
    if (existing) await client.updateWebhook({ _id: existing._id || existing.id, ...desired });
    else await client.createWebhook(desired);
    const verified = inspectZernioRegistration(family, await client.listWebhooks());
    const receipt = verified.projection;
    if (receipt.ambiguous || receipt.sageCanonicalCount !== 1 || receipt.oldCanonicalCount !== 0 || !receipt.namedActive ||
        JSON.stringify(verified.unrelated) !== JSON.stringify(unrelatedBefore)) {
      throw new CommsHubError(409, "zernio_registration_readback_required", "Zernio SAGE registration must be reconciled before another mutation.");
    }
    return { family, operation: existing ? "updated" : "created", registrationReceipt: receipt };
  }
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
