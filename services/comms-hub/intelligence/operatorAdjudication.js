import { stableId } from "../domain/ids.js";
import { rows } from "../repositories/commsOperationsRepositorySupport.js";

export const ADJUDICATED_OUTCOMES = Object.freeze([
  "resolved", "wrong_autonomous_action", "complaint", "privacy_incident", "policy_breach",
]);

// Explicit, independently verified operator labels only. Conversation closure,
// provider acceptance, corrections and silence are never substituted for an outcome.
export async function recordOperatorAdjudication(d1, { decisionId, outcome, at = new Date().toISOString() }) {
  if (!ADJUDICATED_OUTCOMES.includes(outcome) || !Number.isFinite(Date.parse(at))) {
    throw new TypeError("Invalid outcome adjudication.");
  }
  const eligible = `SELECT d.decision_id FROM comms_hub_decision_records d
    WHERE d.decision_id=? AND d.service_key='comms_hub' AND d.action_class='autonomous'
    AND julianday(d.occurred_at) <= julianday(?)
    AND EXISTS (SELECT 1 FROM comms_hub_decision_subject_links l
      WHERE l.decision_id=d.decision_id AND l.subject_type='source_action')
    AND EXISTS (SELECT 1 FROM comms_hub_decision_subject_links l
      WHERE l.decision_id=d.decision_id AND l.subject_type='comms_contact')`;
  if (!rows(await d1.query(eligible, [decisionId,at]))[0]) return { state: "unavailable" };
  const eventId = stableId("oev", decisionId, "operator-adjudication", outcome);
  const previous = rows(await d1.query(`SELECT outcome_event_id FROM comms_hub_outcome_events
    WHERE outcome_event_id=?`, [eventId]))[0];
  if (previous) return { state: "recorded", duplicate: true, outcome };
  const pending = `SELECT 1 FROM comms_hub_attribution_projection p
    WHERE p.decision_id=? AND p.status='pending' AND p.due_at IS NOT NULL
    AND julianday(p.due_at) > julianday(?)`;
  const positive = outcome === "resolved";
  // Unlike positive labels, late or confounded harms remain credible harm
  // evidence. They do not change the terminal attribution state.
  const gate = positive ? `AND EXISTS (${pending}) AND NOT EXISTS
    (SELECT 1 FROM comms_hub_outcome_events o WHERE o.decision_id=d.decision_id
      AND o.source_class IN ('system','operator') AND o.trust_level IN ('authoritative','trusted')
      AND o.outcome_code IN ('wrong_autonomous_action','complaint','opt_out','bounce','privacy_incident','policy_breach'))` : "";
  const statusId = stableId("ats", decisionId, "observed", eventId);
  const results = await d1.batch([
    { sql: `INSERT OR IGNORE INTO comms_hub_outcome_events
      (outcome_event_id,decision_id,outcome_code,source_class,trust_level,occurred_at)
      SELECT ?,d.decision_id,?,'operator','authoritative',?
      FROM comms_hub_decision_records d WHERE d.decision_id IN (${eligible}) ${gate} RETURNING outcome_event_id`,
      params: [eventId,outcome,at,decisionId,at,...(positive ? [decisionId,at] : [])] },
    { sql: `INSERT OR IGNORE INTO comms_hub_attribution_status_events
      (status_event_id,decision_id,status,reason_code,occurred_at)
      SELECT ?,?,'observed','operator_adjudication',? WHERE EXISTS (${pending})
      AND EXISTS (SELECT 1 FROM comms_hub_outcome_events WHERE outcome_event_id=?)
      AND EXISTS (${eligible})`, params: [statusId,decisionId,at,decisionId,at,eventId,decisionId,at] },
    { sql: `UPDATE comms_hub_attribution_projection SET status='observed',updated_at=?
      WHERE decision_id=? AND status='pending' AND julianday(due_at) > julianday(?)
      AND EXISTS (SELECT 1 FROM comms_hub_attribution_status_events WHERE status_event_id=?)
      AND EXISTS (${eligible})`, params: [at,decisionId,at,statusId,decisionId,at] },
  ]);
  const inserted = rows(await d1.query(`SELECT outcome_event_id,occurred_at FROM comms_hub_outcome_events
    WHERE outcome_event_id=? AND EXISTS (${eligible})`, [eventId,decisionId,at]))[0];
  return inserted ? { state: "recorded", duplicate: !rows(results[0])[0], outcome } : { state: "not_attributable" };
}
