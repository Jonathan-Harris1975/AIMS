import { createHmac, timingSafeEqual, createHash } from "node:crypto";
import { putPrivateJson } from "../../shared/utils/r2-client.js";

const MAX_EVENT_AGE_MS = 5 * 60_000;
const OPT_OUT = /\b(?:please unsubscribe|unsubscribe me|(?:want|like) to unsubscribe|remove (?:me|us) from|do not contact|don't contact|stop emailing|opt (?:me|us) out|no (?:further|more) emails)\b/i;
const SHORT_OPT_OUT = [
  /^(?:please\s+)?(?:unsubscribe(?: me)?|(?:kindly\s+)?remove (?:me|us))[.!?\s]*$/i,
  /^(?:i|we)(?: (?:would like|want)|'d like) to opt out[.!?\s]*$/i,
  /^(?:could|can|would) you (?:please )?(?:unsubscribe|remove) (?:me|us)[.!?\s]*$/i,
];
const BOUNCE = /\b(?:delivery failed|undeliverable|mailbox unavailable|recipient rejected)\b/i;
const AWAY = /\b(?:out of (?:the )?office|automatic reply|on (?:annual leave|vacation))\b/i;
const DECLINE = /\b(?:not interested|no thanks|we decline|not a fit|do not accept|don't accept)\b/i;
const FEES = /\b(?:paid placement|publishing fee|placement fee|pay to publish|sponsored (?:placement|feature))\b/i;
const NEGATION = /\b(?:no|not|never|without|waived?|don't|doesn't|isn't|aren't|won't|cannot|can't|will not)\b/i;
const PLANNED = /\b(?:will|would|could|might|should|scheduled|planned|hope|aim|once|if|when|until|yet|tomorrow|next)\b/i;
const PUBLICATION = /\b(?:(?:article|feature|post|review|piece) (?:is (?:now )?live|has been published)|(?:we(?:'ve| have)?|i(?:'ve| have)?) published|(?:is )?now live)\b/i;
const REVISION = /\b(?:(?:please|could you|can you|would you) (?:change|amend|revise|edit|rewrite)|needs changes|revision required)\b/i;
const POSITIVE = /\b(?:(?:we(?:'re| are)|i(?:'m| am)) interested|sounds good|go ahead|happy to|please send|we would like)\b/i;
const QUESTION = /\?|\b(?:could|would|can) you (?:tell|explain|share|confirm)\b/i;
const ACKNOWLEDGEMENT = /^(?:(?:thanks|thank you|many thanks|much appreciated|received|noted|got it)[.! ,]*)+$/i;

// Plain-text/HTML-converted mail may carry our original pitch and its
// unsubscribe footer. Only the correspondent's current turn is actionable.
export function currentOutreachReplyText(text) {
  const active = [];
  for (const line of String(text || "").slice(0, 100_000).split(/\r?\n/)) {
    if (/^\s*(?:>+|On .+wrote:\s*$|[-_]{2,}\s*(?:Original Message|Forwarded message|Begin forwarded message)|From:\s+.+@)/i.test(line)) break;
    if (/^--\s*$/.test(line)) break;
    active.push(line);
  }
  return active.join("\n").trim();
}

export function describeOutreachInboundTurn(text) {
  const value = currentOutreachReplyText(text).replace(/[‘’]/g, "'");
  if (!value) return { category: "malformed", noReplyNeeded: true };
  const lines = value.split(/(?<=[.!?;])\s+|\n+/).filter(Boolean);
  // Isolate contrast/qualifiers so "we're interested, but please ..." doesn't
  // turn a normal editor question into an ambiguous relationship outcome.
  const clauses = lines.flatMap((line) => line.split(/\s*(?:[,—;]|\bbut\b|\bhowever\b)\s*/i)).filter(Boolean);
  const any = (pattern, except) => clauses.some((clause) => pattern.test(clause) && !(except?.test(clause)));
  const disposition = (category, noReplyNeeded = false) => ({ category, noReplyNeeded });
  if (any(OPT_OUT, /\b(?:no need to|do not unsubscribe|don't unsubscribe|not asking you to)\b/i)) return disposition("opt_out", true);
  if (clauses.some((clause) => SHORT_OPT_OUT.some((pattern) => pattern.test(clause.trim())))) return disposition("opt_out", true);
  if (any(BOUNCE)) return disposition("bounce", true);
  if (any(AWAY, NEGATION)) return disposition("out_of_office", true);
  if (any(DECLINE, /\b(?:not saying|didn't say|not that we are)\b/i)) return disposition("decline", true);
  if (ACKNOWLEDGEMENT.test(value)) return disposition("uncertain", true);

  // Go with the actionable intent. A response may express interest while
  // asking a concrete question or requesting an edit; this is not ambiguity.
  if (any(FEES, /\?|\b(?:no|not|never|without|waived?|don't|doesn't|isn't|aren't|won't|cannot|can't)\b/i)) return disposition("paid_placement");
  if (any(REVISION, NEGATION)) return disposition("revision");
  if (any(QUESTION)) return disposition("question");
  if (any(PUBLICATION, new RegExp(`${NEGATION.source}|${PLANNED.source}`, "i"))) return disposition("publication");
  if (any(POSITIVE, NEGATION)) return disposition("positive", true);
  return disposition("uncertain");
}

export function classifyBookFeatureInbound(text) {
  return describeOutreachInboundTurn(text).category;
}

export function outreachInboundNeedsOperator(turn, attachmentReviewRequired = false) {
  return Boolean(turn && !["opt_out", "decline", "bounce", "out_of_office"].includes(turn.category) &&
    (attachmentReviewRequired || !turn.noReplyNeeded));
}

export function verifyInboundSignature(rawBody, { signature, timestamp, secret, now = new Date() }) {
  const observed = Date.parse(timestamp || "");
  if (!secret || !Number.isFinite(observed) || Math.abs(now.getTime() - observed) > MAX_EVENT_AGE_MS) return false;
  const supplied = String(signature || "").replace(/^sha256=/, "");
  if (!/^[a-f0-9]{64}$/i.test(supplied)) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"));
}

export async function handleBookFeatureInbound({ rawBody, signature, timestamp, secret, providerEventId,
  providerMessageId = null, text = "", occurredAt = null }, {
  repository, persist = putPrivateJson, now = () => new Date(),
} = {}) {
  if (!repository || !verifyInboundSignature(rawBody, { signature, timestamp, secret, now: now() })) {
    throw Object.assign(new Error("Inbound event authentication failed."), { code: "BOOK_FEATURE_INBOUND_AUTH_FAILED" });
  }
  const event = JSON.parse(rawBody);
  if (event.providerEventId !== providerEventId || event.text !== text ||
      (event.providerMessageId || null) !== providerMessageId || (event.occurredAt || null) !== occurredAt) {
    throw Object.assign(new Error("Signed inbound payload does not match supplied event."), { code: "BOOK_FEATURE_INBOUND_AUTH_FAILED" });
  }
  const match = providerMessageId ? await repository.findOpportunityByProviderMessage(providerMessageId) : null;
  const { category, noReplyNeeded } = describeOutreachInboundTurn(text);
  const hash = createHash("sha256").update(rawBody).digest("hex");
  const bodyEvidenceKey = `outreach/book-feature/inbound/${hash}.json`;
  await persist("kdp", bodyEvidenceKey, { providerEventId, providerMessageId, text, occurredAt, receivedAt: now().toISOString() });
  return repository.processInboundEvent({ providerEventId, providerMessageId, opportunityId: match?.opportunity_id || null,
    contactId: match?.contact_id || null, category, noReplyNeeded, authenticated: true, bodyEvidenceKey, occurredAt });
}

export async function handleBookFeatureMailboxInbound({ providerMessageId, eventId, sender, text, occurredAt, referenceMessageIds = [],
  establishedOpportunityId, knownOutboundProviderIds }, { repository } = {}) {
  const from = String(sender || "").trim().toLowerCase();
  if (!repository || !eventId || !from) return { matched: false };
  const refs = Array.isArray(referenceMessageIds) ? referenceMessageIds.slice(-12).reverse() : [];
  const candidates = [...new Set([providerMessageId, ...refs].filter((item) => typeof item === "string" && item.length <= 300 && item))];
  let match;
  let matchedMessageId;
  for (const candidate of candidates) {
    if (knownOutboundProviderIds && !knownOutboundProviderIds.has(candidate)) continue;
    const row = await repository.findOpportunityByProviderMessage(candidate);
    if (row?.delivery_recipient?.toLowerCase() === from && (!establishedOpportunityId || row.opportunity_id === establishedOpportunityId)) {
      match = row;
      matchedMessageId = candidate;
      break;
    }
  }
  if (!match) return { matched: false };
  const { category, noReplyNeeded } = describeOutreachInboundTurn(text);
  if (category !== "malformed" && category !== "bounce" && ["accepted","unknown"].includes(match.status)) {
    await repository.reconcileOutbox({ outboxId: match.id, outcome: "delivered", providerEventId: `mailbox-reply:${eventId}`,
      providerMessageId: matchedMessageId, actor: "authenticated_mailbox", authenticatedProvider: true, evidence: { matchingReply: true } });
  }
  const result = await repository.processInboundEvent({ providerEventId: eventId, providerMessageId: matchedMessageId,
    opportunityId: match.opportunity_id, contactId: match.contact_id, category, noReplyNeeded, authenticated: true, occurredAt });
  return { ...result, matched: true, category, noReplyNeeded };
}

export const bookFeatureInboundPolicy = Object.freeze({ maximumEventAgeMs: MAX_EVENT_AGE_MS });
