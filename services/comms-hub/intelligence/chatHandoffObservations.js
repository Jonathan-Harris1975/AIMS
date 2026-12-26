import { rows } from "../repositories/commsOperationsRepositorySupport.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_REQUESTS = 5_000;
const FLOOR = 5;
const KINDS = Object.freeze(["explicit", "proactive"]);

// Use only existing audit evidence and retain no new subject data. A staff
// takeover is not proof of a message, satisfaction or a resolved conversation.
const SQL = `SELECT * FROM (WITH requests AS MATERIALIZED (
  SELECT a.id, a.conversation_id, a.occurred_at,
    CASE WHEN a.action='chat_takeover_requested' THEN 'explicit' ELSE 'proactive' END AS kind
  FROM comms_hub_audit_events a
  WHERE a.occurred_at>=? AND a.occurred_at<? AND a.outcome='success'
    AND a.object_type='conversation' AND a.object_id=a.conversation_id
    AND ((a.action='chat_takeover_requested' AND a.actor_role='external')
      OR (a.action='chat_proactive_handoff_requested' AND a.actor='coginpal-automation' AND a.actor_role='operator'))
  ORDER BY a.occurred_at, a.id LIMIT ?
), active AS (
  SELECT q.*, ROW_NUMBER() OVER (PARTITION BY c.contact_id ORDER BY q.occurred_at, q.id) AS rank
  FROM requests q JOIN comms_hub_conversations c ON c.id=q.conversation_id AND c.channel='chat'
  JOIN comms_hub_contacts p ON p.id=c.contact_id
  WHERE NOT EXISTS (SELECT 1 FROM comms_hub_intelligence_subject_tombstones t
    WHERE (t.subject_type='comms_contact' AND t.subject_ref=p.id)
      OR (t.subject_type='comms_conversation' AND t.subject_ref=c.id))
  AND NOT EXISTS (SELECT 1 FROM comms_hub_outreach_suppression s
    WHERE (s.email<>'' AND lower(s.email)=lower(trim(p.primary_email)))
      OR (s.domain<>'' AND instr(p.primary_email,'@')>0 AND lower(s.domain)=lower(trim(substr(p.primary_email,instr(p.primary_email,'@')+1)))))
), result AS (
  SELECT a.kind, a.id, EXISTS (
    SELECT 1 FROM comms_hub_audit_events t
    WHERE t.conversation_id=a.conversation_id AND t.object_type='conversation' AND t.object_id=t.conversation_id
      AND t.action='chat_takeover_mode_changed' AND t.outcome='success'
      AND t.actor_role='operator' AND t.actor NOT IN ('','system','coginpal-automation')
      AND CASE WHEN json_valid(t.details_json) THEN json_extract(t.details_json,'$.mode') END='human'
      AND t.occurred_at>a.occurred_at AND t.occurred_at<strftime('%Y-%m-%dT%H:%M:%fZ',a.occurred_at,'+1 hour')
      AND NOT EXISTS (SELECT 1 FROM comms_hub_audit_events r WHERE r.conversation_id=a.conversation_id AND r.id<>a.id
        AND r.outcome='success' AND r.action IN ('chat_takeover_requested','chat_proactive_handoff_requested')
        AND r.occurred_at>=a.occurred_at AND r.occurred_at<=t.occurred_at)
  ) AS takeover
  FROM active a WHERE a.rank=1
)
SELECT 'volume' AS kind, COUNT(*) AS requested, NULL AS takeover FROM requests
UNION ALL
SELECT kind, COUNT(*) AS requested, SUM(takeover) AS takeover FROM result GROUP BY kind HAVING COUNT(*)>=?)`;

function periodAt(at) {
  const to = new Date(at);
  if (!Number.isFinite(to.getTime())) return null;
  to.setUTCHours(0, 0, 0, 0);
  to.setUTCDate(to.getUTCDate() - ((to.getUTCDay() + 6) % 7));
  return { from: new Date(to.getTime() - 28 * DAY).toISOString(), to: to.toISOString() };
}

function band(n) {
  return n >= 10 ? "10_or_more" : "5_to_9";
}

export async function readChatHandoffObservations(context, { at = new Date() } = {}) {
  const config = context.config || {};
  if (![config.intelligenceLedgerEnabled, config.intelligenceShadowEnabled, config.intelligenceChatHandoffObserveEnabled].every(v => v === true)) {
    return { state: "disabled", cohorts: [] };
  }
  const period = periodAt(at);
  if (!period) return { state: "unavailable", cohorts: [] };
  const unavailable = { state: "unavailable", period, cohorts: [] };
  const matured = new Date(Date.parse(period.to) - HOUR).toISOString();
  try {
    const findings = rows(await context.d1.query(SQL, [period.from, matured, MAX_REQUESTS + 1, FLOOR]));
    const volume = findings.find(row => row.kind === "volume")?.requested;
    if (!Number.isSafeInteger(volume) || volume < 0 || volume > MAX_REQUESTS) return unavailable;
    const cohorts = [];
    for (const kind of KINDS) {
      const item = findings.find(row => row.kind === kind);
      if (!item) continue;
      const { requested, takeover } = item;
      if (!Number.isSafeInteger(requested) || requested < FLOOR || requested > volume ||
          !Number.isSafeInteger(takeover) || takeover < 0 || takeover > requested) return unavailable;
      cohorts.push({ kind, requestBand: band(requested), staffTakeoverBand: takeover >= FLOOR ? band(takeover) : null });
    }
    return { state: cohorts.length ? "observed" : "no_cohort_above_privacy_floor", period, cohorts };
  } catch {
    return unavailable;
  }
}
