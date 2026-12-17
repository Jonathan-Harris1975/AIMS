import { COMMS_HUB_INTENTS } from "../domain/ai.js";
import { BREAKER_CHANNELS } from "./autonomyCircuitBreaker.js";

const ATTRIBUTION = new Set(["missing","pending","observed","expired_no_signal","confounded"]);
const ACTION = new Set(["held","autonomous","reviewed"]);
const REASON = new Set(["held_for_review","auto_sent"]);
const BAND = new Set(["low","medium","high","unknown"]);
const VERSION = /^[A-Za-z0-9._/-]{1,80}$/;
const matching = (value, options) => options.has(value) ? value : null;
const boundedVersion = value => typeof value === "string" && VERSION.test(value) ? value : null;

const EXPLANATION_SQL = `SELECT d.decision_id,d.channel,d.intent_code,d.action_class,d.decision_code,d.occurred_at,
    d.risk_band,d.confidence_band,d.policy_version,d.parameter_version,COALESCE(p.status,'missing') AS attribution_status,
    (SELECT COUNT(*) FROM comms_hub_operator_corrections c WHERE c.decision_id=d.decision_id) AS correction_count
  FROM comms_hub_decision_records d LEFT JOIN comms_hub_attribution_projection p USING(decision_id)
  JOIN comms_hub_conversations c ON c.id=?
  WHERE d.service_key='comms_hub' AND d.decision_id=?
    AND (SELECT COUNT(*) FROM comms_hub_decision_subject_links l WHERE l.decision_id=d.decision_id AND l.subject_type='comms_conversation')=1
    AND EXISTS (SELECT 1 FROM comms_hub_decision_subject_links l WHERE l.decision_id=d.decision_id
      AND l.subject_type='comms_conversation' AND l.subject_ref=c.id)
    AND (SELECT COUNT(*) FROM comms_hub_decision_subject_links l WHERE l.decision_id=d.decision_id AND l.subject_type='source_action')=1
    AND NOT EXISTS (SELECT 1 FROM comms_hub_intelligence_subject_tombstones t
      WHERE t.subject_type='comms_conversation' AND t.subject_ref=c.id)`;

export async function readDecisionExplanation(context, { conversationId, decisionId }) {
  if (context.config?.intelligenceLedgerEnabled !== true) return { state:"disabled", explanation:null };
  const unavailable = { state:"unavailable", explanation:null };
  try {
    const result = await context.d1.query(EXPLANATION_SQL,[conversationId,decisionId]);
    if (result?.success !== true || !Array.isArray(result.results) || result.results.length > 1) return unavailable;
    const [row] = result.results;
    if (!row) return { state:"not_found", explanation:null };
    const action = matching(row.action_class,ACTION);
    const reason = matching(row.decision_code,REASON);
    const attribution = matching(row.attribution_status,ATTRIBUTION);
    if (row.decision_id !== decisionId || !action || !attribution || !Number.isSafeInteger(row.correction_count)
      || row.correction_count < 0 || typeof row.occurred_at !== "string" || !Number.isFinite(Date.parse(row.occurred_at))) return unavailable;
    return { state:"observed", explanation:{
      decisionId, occurredAt:new Date(row.occurred_at).toISOString(), action, reason,
      features:{
        channel:BREAKER_CHANNELS.includes(row.channel) ? row.channel : null,
        intent:COMMS_HUB_INTENTS.includes(row.intent_code) ? row.intent_code : null,
        riskBand:matching(row.risk_band,BAND),confidenceBand:matching(row.confidence_band,BAND),
      },
      policyVersion:boundedVersion(row.policy_version),parameterVersion:boundedVersion(row.parameter_version),
      attribution, correctionCount:row.correction_count,
      // These facts were not persisted for this decision. A successful action
      // cannot be used to infer a missing gate receipt or a review verdict.
      alternativesConsidered:null, gatesPassed:null, lessonsApplied:null, reviewerVerdict:null,
    } };
  } catch {
    return unavailable;
  }
}
