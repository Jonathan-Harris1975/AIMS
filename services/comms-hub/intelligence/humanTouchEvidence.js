import { log } from "../../../logger.js";
import { canReadOwnerSystemNotifications } from "../domain/rbac.js";

const DAY_MS = 86_400_000;
const DECISION_DAYS = 28;
const FOLLOW_UP_DAYS = 14;
const MAX_DECISIONS = 5000;
const OWNER_ACTIONS = new Set(["manual_reply", "human_takeover", "approval_decision"]);
const OWNER_EVIDENCE_TYPE = "comms_hub_human_touch_v1";

// Mark only a newly completed action from the authenticated HIVE owner; the
// API's default suite role and legacy audit actor names cannot establish this.
export async function recordVerifiedOwnerAction(context, identity, { conversationId, action }) {
  if (context.config?.intelligenceLedgerEnabled !== true || !canReadOwnerSystemNotifications(identity)
    || !/^cnv_[0-9a-hjkmnp-tv-z]{26}$/.test(conversationId || "") || !OWNER_ACTIONS.has(action)) return;
  try {
    await context.auditService.record({
      actor: identity.actor, role: identity.role, action, conversationId, objectType: OWNER_EVIDENCE_TYPE,
    });
  } catch {
    // Evidence capture cannot turn an already completed action into a retry.
    log.warn("commsHub.humanTouchEvidence.capture_failed", { action });
  }
}

// A recorded send is not a delivery receipt. Only direct references survive in this
// denominator; erasure, disabled capture and unclassified test traffic limit coverage.
const COHORT_SQL = `SELECT * FROM (WITH candidates AS (
  SELECT decision_id,occurred_at FROM comms_hub_decision_records
  WHERE service_key='comms_hub' AND action_class='autonomous' AND decision_code='auto_sent'
    AND occurred_at>=? AND occurred_at<?
  ORDER BY occurred_at,decision_id LIMIT ?
), eligible AS (
  SELECT c.decision_id,c.occurred_at,l.subject_ref FROM candidates c
  JOIN comms_hub_decision_subject_links l ON l.decision_id=c.decision_id AND l.subject_type='comms_conversation'
  JOIN comms_hub_conversations conversation ON conversation.id=l.subject_ref
  WHERE (SELECT COUNT(*) FROM comms_hub_decision_subject_links
    WHERE decision_id=c.decision_id AND subject_type='comms_conversation')=1
    AND EXISTS (SELECT 1 FROM comms_hub_decision_subject_links
      WHERE decision_id=c.decision_id AND subject_type='source_action')
    AND EXISTS (SELECT 1 FROM comms_hub_outcome_events
      WHERE decision_id=c.decision_id AND outcome_code='auto_sent' AND source_class='system' AND trust_level='authoritative')
    AND NOT EXISTS (SELECT 1 FROM comms_hub_intelligence_subject_tombstones
      WHERE subject_type='comms_conversation' AND subject_ref=l.subject_ref)
), conversations AS (
  SELECT e.subject_ref,MAX(EXISTS (
    SELECT 1 FROM comms_hub_operator_corrections action
    WHERE action.decision_id=e.decision_id
      AND action.actor_role IN ('admin','reviewer','operator')
      AND julianday(action.occurred_at)>=julianday(e.occurred_at)
      AND julianday(action.occurred_at)<julianday(e.occurred_at)+?
  )) AS corrected,MAX(EXISTS (
    SELECT 1 FROM comms_hub_audit_events action
    WHERE action.conversation_id=e.subject_ref AND action.actor=\x27hive-owner\x27 AND action.actor_role=\x27admin\x27
      AND action.object_type=\x27${OWNER_EVIDENCE_TYPE}\x27 AND action.outcome=\x27success\x27
      AND action.action IN (\x27manual_reply\x27,\x27human_takeover\x27,\x27approval_decision\x27)
      AND julianday(action.occurred_at)>=julianday(e.occurred_at)
      AND julianday(action.occurred_at)<julianday(e.occurred_at)+?
  )) AS owner_action
  FROM eligible e GROUP BY e.subject_ref
)
SELECT (SELECT COUNT(*) FROM candidates) AS candidate_decisions,
       (SELECT COUNT(*) FROM eligible) AS eligible_decisions,
       COUNT(*) AS conversations, COALESCE(SUM(corrected),0) AS corrected,
       COALESCE(SUM(owner_action),0) AS owner_actions,
       COALESCE(SUM(MAX(corrected,owner_action)),0) AS observed_touch
FROM conversations)`;

export async function readHumanTouchEvidence(context) {
  const base = {
    scope: "recorded_corrections_after_autonomous_send",
    followUpDays: FOLLOW_UP_DAYS,
    period: null,
    candidateDecisions: null,
    eligibleDecisions: null,
    eligibleConversations: null,
    conversationsWithRecordedCorrection: null,
    recordedCorrectionShare: null,
    conversationsWithVerifiedOwnerAction: null,
    conversationsWithObservedTouch: null,
    observedHumanTouchLowerBound: null,
    verifiedOwnerActionCoverage: "forward_only_incomplete",
    humanTouchRate: null,
    humanTouchCoverage: "not_established",
    controlledTrafficExcluded: false,
  };
  if (context.config?.intelligenceLedgerEnabled !== true) return { ...base, state: "disabled" };
  try {
    const now = typeof context.now === "function" ? context.now() : new Date();
    const observedUntil = now.toISOString();
    const to = new Date(now.getTime() - FOLLOW_UP_DAYS * DAY_MS).toISOString();
    const from = new Date(now.getTime() - (FOLLOW_UP_DAYS + DECISION_DAYS) * DAY_MS).toISOString();
    const period = { from, to, observedUntil };
    const result = await context.d1.query(COHORT_SQL, [from, to, MAX_DECISIONS + 1, FOLLOW_UP_DAYS, FOLLOW_UP_DAYS]);
    const row = result?.results?.[0];
    const counts = [row?.candidate_decisions, row?.eligible_decisions, row?.conversations, row?.corrected];
    if (!Array.isArray(result?.results) || result.results.length !== 1 || counts.some((n) => !Number.isSafeInteger(n) || n < 0)
      || counts.some((n, i) => i > 0 && n > counts[i - 1])) return { ...base, state: "unavailable", period };
    const [candidateDecisions, eligibleDecisions, eligibleConversations, conversationsWithRecordedCorrection] = counts;
    const owner = row.owner_actions, observed = row.observed_touch;
    if (![owner, observed].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= eligibleConversations)
      || observed < Math.max(owner, conversationsWithRecordedCorrection) || observed > owner + conversationsWithRecordedCorrection) {
      return { ...base, state: "unavailable", period };
    }
    if (candidateDecisions > MAX_DECISIONS) return { ...base, state: "truncated", period };
    return {
      ...base, state: eligibleConversations ? "observed_correction_lower_bound" : "no_eligible_cohort", period,
      candidateDecisions, eligibleDecisions, eligibleConversations, conversationsWithRecordedCorrection,
      recordedCorrectionShare: eligibleConversations ? conversationsWithRecordedCorrection / eligibleConversations : null,
      conversationsWithVerifiedOwnerAction: owner,
      conversationsWithObservedTouch: observed,
      observedHumanTouchLowerBound: eligibleConversations ? observed / eligibleConversations : null,
    };
  } catch {
    return { ...base, state: "unavailable" };
  }
}
