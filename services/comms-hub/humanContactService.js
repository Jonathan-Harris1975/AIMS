import { sha256Hex, stableId } from './domain/ids.js';
import { businessHoursPolicy, isWithinBusinessHours, nextBusinessOpening } from './domain/businessHours.js';

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,63}\b/i;
const HUMAN_RE = /\b(?:talk|speak|chat|connect)\s+(?:to|with)\s+(?:jonathan|a\s+human|a\s+person)|\bhuman\s+(?:help|support|assistance)|\bcontact\s+jonathan\b/i;
const CALLBACK_RE = /\b(?:email\s+(?:me|is)|reach\s+me|contact\s+me|get\s+back\s+to\s+me|my\s+email|you\s+can\s+email)\b/i;

export function extractCallbackEmail(value) {
  const match = String(value || '').match(EMAIL_RE);
  return match ? match[0].toLowerCase() : '';
}

export function humanContactRequested(value) {
  return HUMAN_RE.test(String(value || ''));
}

export function callbackEmailConsent(value, { allowBareEmail = false } = {}) {
  const input = String(value || '');
  return Boolean(extractCallbackEmail(input) && (allowBareEmail || CALLBACK_RE.test(input) || humanContactRequested(input)));
}

export function humanHandoffStatus(config = {}, at = new Date()) {
  const policy = businessHoursPolicy(config);
  const available = isWithinBusinessHours(at, policy);
  return Object.freeze({
    available,
    timeZone: policy.timeZone,
    startHour: policy.startHour,
    endHour: policy.endHour,
    nextAvailableAt: available ? at.toISOString() : nextBusinessOpening(at, policy).toISOString(),
  });
}

export function humanContactOffer({ available, contactUrl = "" }) {
  if (available) return "I’ll flag this conversation for Jonathan. I can’t confirm he’s free to join right now.";
  const url = String(contactUrl || "").trim();
  return url
    ? `Jonathan isn’t available for a live hand-off right now. The best structured route is the Contact Me form: ${url}`
    : "Jonathan isn’t available for a live hand-off right now. Please use the Contact Me form on jonathan-harris.online so the enquiry reaches the right place.";
}

export function proactiveHumanHandoffDecision({ handoff = {}, responseIntelligence = {}, strategy = {}, interactionSignals = {}, explicitRequest = false, conduct = {} } = {}) {
  const dissatisfaction = Number(interactionSignals.complaintCount || 0) > 0 || Number(interactionSignals.confusionCount || 0) >= 2;
  const lowAnswerability = responseIntelligence.answerability === "human_review" || responseIntelligence.humanReviewRequired === true;
  const strategyReview = strategy.humanReviewRequired === true;
  const conductReview = conduct.requiresHumanReview === true || conduct.automationBlocked === true;
  const needed = Boolean(explicitRequest || dissatisfaction || lowAnswerability || strategyReview || conductReview);
  const reason = explicitRequest ? "explicit_human_request"
    : conductReview ? "conduct_or_safety_review"
      : strategyReview ? "strategy_human_review"
        : lowAnswerability ? "low_answerability"
          : dissatisfaction ? "visitor_dissatisfaction_or_repeated_confusion"
            : "automation_can_continue";
  return Object.freeze({
    needed,
    reason,
    available: Boolean(handoff.available),
    requestLiveHandoff: needed && Boolean(handoff.available),
    offerContactForm: needed && !handoff.available && !conductReview,
  });
}

export async function notifyHumanHandoff({ context, conversationId, reason = "human_review", idempotencySeed = "" } = {}) {
  return context.notificationService?.create?.({
    actor: "admin",
    conversationId,
    type: "human_handoff_requested",
    title: "CogniPal conversation needs Jonathan",
    bodyText: `CogniPal routed this conversation to Jonathan. Reason: ${String(reason || "human review").replace(/_/g, " ")}.`,
    severity: "critical",
    emailRequested: true,
    idempotencySeed: idempotencySeed || `human-handoff:${conversationId}:${reason}`,
    metadata: { reason },
  });
}

export async function recordCallbackEmail({ context, conversationId, contactId, channel, provider, bodyText, allowBareEmail = false, at = new Date().toISOString() }) {
  if (context?.config?.callbackEmailCaptureEnabled === false) return null;
  if (!callbackEmailConsent(bodyText, { allowBareEmail })) return null;
  const email = extractCallbackEmail(bodyText);
  if (!email || !contactId) return null;
  const alias = await context.operationsRepository.addContactAlias({
    id: stableId('als', 'callback', conversationId, email),
    contactId,
    type: 'callback_email',
    value: email,
    provider: `${provider || channel || 'comms'}:${conversationId}`,
    confidence: 0.9,
    verified: false,
    createdAt: at,
    metadata: {
      consentPurpose: 'human_callback',
      consentSource: channel,
      sourceConversationId: conversationId,
      ownershipVerified: false,
    },
  });
  const fingerprint = sha256Hex(email).slice(0, 16);
  await context.auditService?.record?.({
    actor: 'system', role: 'operator', action: 'callback_email_captured', objectType: 'contact', objectId: contactId,
    conversationId, details: { channel, provider: provider || null, emailFingerprint: fingerprint, ownershipVerified: false },
  }).catch(() => null);
  await context.notificationService?.create?.({
    actor: 'admin', conversationId, type: 'human_callback', title: 'Callback email supplied',
    bodyText: 'A visitor supplied an email address and explicitly asked for Jonathan to get back to them. Review the contact aliases on this conversation.',
    severity: 'info', idempotencySeed: `callback-email:${conversationId}:${fingerprint}`,
    metadata: { contactId, emailFingerprint: fingerprint, ownershipVerified: false, requires_action: true },
  });
  return alias;
}
