import { log } from "../../../logger.js";
import { scanPromptInjection } from "../domain/promptSecurity.js";

export const BREAKER_CHANNELS = Object.freeze(["chat","email","form","facebook","instagram","youtube","linkedin","x","threads","tiktok"]);
const CHANNELS = new Set(BREAKER_CHANNELS);
const CRITICAL = new Set(["wrong_autonomous_action","privacy_incident","policy_breach"]);

// A restriction, never an authorisation. The existing deterministic policy
// and delivery gates still decide whether a non-blocked draft may be sent.
export async function checkAutonomousDeliveryBreaker(context, channel) {
  if (context.config?.intelligenceCircuitBreakerEnabled !== true) return null;
  const safeChannel = CHANNELS.has(channel) ? channel : "other";
  let reason = "evidence_unavailable";
  let incidentToken = null;
  if (CHANNELS.has(channel) && context.config.intelligenceLedgerEnabled === true && context.config.intelligenceShadowEnabled === true) {
    try {
      const evidence = await context.operationsRepository?.intelligenceCriticalHarm?.({ serviceKey: "comms_hub", channel: safeChannel });
      if (evidence?.available === true && evidence.critical === null) return null;
      if (evidence?.available === true && CRITICAL.has(evidence.critical)) {
        reason = "critical_guardrail_breach";
        incidentToken = evidence.incidentToken || null;
      }
    } catch {
      // Storage failure is not evidence of zero harm.
    }
  }
  // Stable per-channel incident notification: no contact or message payload.
  // Failure to create the notification must not unblock delivery.
  try {
    await context.notificationService?.create?.({
      actor:"admin", type:"failure", title:"Comms Hub autonomy held",
      bodyText: reason === "critical_guardrail_breach"
        ? `A verified critical guardrail breach has frozen autonomous delivery for ${safeChannel}. Review the audit evidence before authorising recovery.`
        : `The intelligence safety evidence for ${safeChannel} is unavailable. Autonomous delivery is held until verified evidence is available.`,
      severity:"critical", emailRequested:false, idempotencySeed:`intelligence-breaker-v1:${safeChannel}:${reason}:${incidentToken || "unavailable"}`,
      metadata:{ channel:safeChannel, reason, tier:"T0" },
    });
  } catch {
    log.warn("commsHub.intelligence_breaker_notification_failed", { channel:safeChannel, reason });
  }
  return { reason, tier:"T0", freeze: reason === "critical_guardrail_breach" };
}

/** Re-check the newest retained sender input at dispatch, not only when the
 * draft was composed. A positive signal holds this item only: a sender must
 * not be able to latch an entire channel by submitting malicious input. */
export async function checkAutonomousInputPoison(context, { channel, messages, security }) {
  if (context.config?.intelligenceCircuitBreakerEnabled !== true) return null;
  const latestInbound = Array.isArray(messages) ? messages.findLast(message => message?.direction === "inbound") : null;
  let reason = null;
  if (security?.evidencePromptInjectionDetected === true) {
    reason = "poisoned_reply_evidence";
  } else if (security?.promptInjectionDetected === true || security?.transcriptPromptInjectionDetected === true
      || (latestInbound && scanPromptInjection(`${latestInbound.subject || ""}\n${latestInbound.body_text || latestInbound.body || ""}`).detected)) {
    reason = "inbound_injection_detected";
  }
  if (!reason) return null;
  const safeChannel = CHANNELS.has(channel) ? channel : "other";
  // No retained text, message identity, fingerprint, or exposure to an email
  // provider. One stable operator incident per channel/reason.
  try {
    await context.notificationService?.create?.({
      actor:"admin", type:"failure", title:"Comms Hub suspicious input held",
      bodyText:"An individual autonomous reply was held for suspicious input or evidence. Review held work and its security evidence before authorising a reply.",
      severity:"critical", emailRequested:false,
      idempotencySeed:`intelligence-input-poison-v1:${safeChannel}:${reason}`,
      metadata:{channel:safeChannel,reason,tier:"T0"},
    });
  } catch {
    log.warn("commsHub.intelligence_input_notification_failed", {channel:safeChannel,reason});
  }
  return {reason,tier:"T0",freeze:false};
}
