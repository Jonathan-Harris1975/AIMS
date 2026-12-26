import { rows } from "../repositories/commsOperationsRepositorySupport.js";

const DAY_MS = 86_400_000;
const MAX_DECISIONS = 5_000;
const SUPPORT_FLOOR = 5;
const TOPICS = Object.freeze({
  general_enquiry: "general_enquiries",
  support_request: "common_support_questions",
});

function closedPeriod(at) {
  const monday = new Date(at);
  if (!Number.isFinite(monday.getTime())) throw new TypeError("Invalid FAQ observation time.");
  monday.setUTCHours(0, 0, 0, 0);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return { from: new Date(monday.getTime() - 28 * DAY_MS).toISOString(), to: monday.toISOString() };
}

// Select no raw texts, addresses or contact identifiers into application memory.
// Require explicit attribution and a live contact link; erasure/restore overlays
// therefore remove support without creating a new derivative store.
const CANDIDATES_SQL = `SELECT * FROM (WITH decisions AS MATERIALIZED (
    SELECT d.decision_id, d.intent_code, d.occurred_at FROM comms_hub_decision_records d
    WHERE d.service_key='comms_hub' AND d.action_class='autonomous' AND d.risk_band='low'
      AND d.intent_code IN ('general_enquiry','support_request') AND d.occurred_at>=? AND d.occurred_at<?
    ORDER BY d.occurred_at DESC, d.decision_id LIMIT ?
  ), support AS (
    SELECT d.intent_code, COUNT(DISTINCT l.subject_ref) AS contacts
    FROM decisions d JOIN comms_hub_attribution_projection p USING(decision_id)
    JOIN comms_hub_decision_subject_links l USING(decision_id)
    JOIN comms_hub_contacts c ON c.id=l.subject_ref
    WHERE p.status='observed' AND l.subject_type='comms_contact'
      AND (?=0 OR (substr(l.subject_ref,-1) NOT IN ('0','1','2','3','4','5','6','7')
        AND julianday(p.due_at)<=julianday(?) AND julianday(p.updated_at)<julianday(?)))
      AND EXISTS (SELECT 1 FROM comms_hub_decision_subject_links a WHERE a.decision_id=d.decision_id AND a.subject_type='source_action')
      AND NOT EXISTS (SELECT 1 FROM comms_hub_outreach_suppression s
        WHERE (s.email <> '' AND lower(s.email)=lower(trim(c.primary_email)))
          OR (s.domain <> '' AND instr(c.primary_email,'@')>0 AND lower(s.domain)=lower(trim(substr(c.primary_email,instr(c.primary_email,'@')+1)))))
      AND EXISTS (SELECT 1 FROM comms_hub_outcome_events e WHERE e.decision_id=d.decision_id
        AND e.outcome_code='resolved' AND e.source_class='operator' AND e.trust_level='authoritative' AND e.occurred_at<?
        AND (?=0 OR (julianday(e.occurred_at)>=julianday(d.occurred_at) AND julianday(e.occurred_at)<=julianday(p.due_at))))
      AND NOT EXISTS (SELECT 1 FROM comms_hub_outcome_events e WHERE e.decision_id=d.decision_id
        AND e.source_class IN ('operator','system','provider') AND e.trust_level IN ('authoritative','trusted')
        AND e.outcome_code IN ('wrong_autonomous_action','complaint','opt_out','bounce','privacy_incident','policy_breach'))
      AND NOT EXISTS (SELECT 1 FROM comms_hub_operator_corrections x WHERE x.decision_id=d.decision_id)
      AND NOT EXISTS (SELECT 1 FROM comms_hub_intelligence_subject_tombstones t
        WHERE t.subject_type='comms_contact' AND t.subject_ref=l.subject_ref)
      AND NOT EXISTS (SELECT 1 FROM comms_hub_decision_subject_links other WHERE other.decision_id=d.decision_id
        AND other.subject_type='comms_contact' AND other.subject_ref<>l.subject_ref)
    GROUP BY d.intent_code
  )
  SELECT 'volume' AS intent_code, COUNT(*) AS contacts FROM decisions
  UNION ALL SELECT intent_code, contacts FROM support WHERE contacts>=?)`;

export async function readFaqCandidates(context, { at = new Date(), trainingOnly = false } = {}) {
  const config = context.config || {};
  if (![config.intelligenceLedgerEnabled, config.intelligenceShadowEnabled, config.intelligenceFaqCandidatesEnabled].every(v => v === true)) {
    return { state: "disabled", candidates: [] };
  }
  const period = closedPeriod(at);
  try {
    const training = trainingOnly === true ? 1 : 0;
    const response = await context.d1.query(CANDIDATES_SQL, [
      period.from, period.to, MAX_DECISIONS + 1, training, period.to, period.to, period.to, training, SUPPORT_FLOOR,
    ]);
    const result = rows(response);
    const volume = Number(result.find(row => row?.intent_code === "volume")?.contacts);
    if (training && (response?.success !== true || !Array.isArray(response.results)
      || !result.some(row => row?.intent_code === "volume")
      || new Set(result.map(row => row?.intent_code)).size !== result.length
      || result.some(row => !row || (row.intent_code !== "volume" && !Object.hasOwn(TOPICS,row.intent_code))
        || !Number.isSafeInteger(row.contacts) || row.contacts < (row.intent_code === "volume" ? 0 : SUPPORT_FLOOR)))) {
      return { state: "unavailable", period, candidates: [] };
    }
    if (!Number.isSafeInteger(volume) || volume < 0 || volume > MAX_DECISIONS
      || (training && result.filter(row => row.intent_code !== "volume").reduce((sum,row) => sum + row.contacts,0) > volume)) {
      return { state: "unavailable", period, candidates: [] };
    }
    const candidates = result.filter(row => Object.hasOwn(TOPICS, row.intent_code) && Number(row.contacts) >= SUPPORT_FLOOR)
      .map(row => ({ topic: TOPICS[row.intent_code], supportBand: row.contacts >= 10 ? "10_or_more" : "5_to_9" }))
      .sort((a, b) => a.topic.localeCompare(b.topic));
    return { state: candidates.length ? "observed" : "no_candidate_above_privacy_floor", period, candidates };
  } catch {
    return { state: "unavailable", period, candidates: [] };
  }
}
