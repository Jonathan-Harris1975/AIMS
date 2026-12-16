import { log } from "../../../logger.js";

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
