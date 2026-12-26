import { editorialBriefFingerprint, SHADOW_CONTENT_GAP_FORM } from "../contentAutomationQueueCore.js";

const DAY_MS = 86_400_000;
const MAX_DECISIONS = 5_000;
const SUPPORT_FLOOR = 5;
const TOPICS = Object.freeze({
  general_enquiry: { label: "General enquiries", businessValue: 1 },
  support_request: { label: "Support questions", businessValue: 3 },
  commercial_enquiry: { label: "Commercial enquiries", businessValue: 2 },
});
const SIGNALS = Object.freeze({
  held: { label: "Verified held decisions", severity: 1 },
  low_confidence: { label: "Held decisions with low confidence", severity: 2 },
  expired_no_signal: { label: "Held and expired without an attributed signal", severity: 2 },
  human_handoff: { label: "Verified staff handoffs", severity: 3 },
  repeated_gap: { label: "Multiple qualifying decisions for the same topic", severity: 2 },
  factual_correction: { label: "Operator factual corrections; review grounding", severity: 4 },
});

export function closedContentGapWeek(at) {
  const to = new Date(at);
  if (!Number.isFinite(to.getTime())) return null;
  to.setUTCHours(0, 0, 0, 0);
  to.setUTCDate(to.getUTCDate() - ((to.getUTCDay() + 6) % 7));
  return { from: new Date(to.getTime() - 7 * DAY_MS).toISOString(), to: to.toISOString() };
}

// Restrict to existing, explicitly linked, de-duplicated first-party evidence.
// Only aggregates cross the database boundary; no conversation or contact is
// retained in the brief, and present-day erasure/suppression revokes support.
const SQL = `SELECT * FROM (WITH bounds AS (SELECT ? AS start_at, ? AS end_at),
  decisions AS MATERIALIZED (
    SELECT d.decision_id,d.intent_code,d.action_class,d.confidence_band,d.occurred_at
    FROM comms_hub_decision_records d CROSS JOIN bounds b
    WHERE d.service_key='comms_hub' AND d.action_class IN ('held','autonomous')
      AND d.risk_band IN ('low','medium') AND d.intent_code IN ('general_enquiry','support_request','commercial_enquiry')
      AND d.occurred_at>=b.start_at AND d.occurred_at<b.end_at
    ORDER BY d.occurred_at,d.decision_id LIMIT ?
  ), linked AS MATERIALIZED (
    SELECT d.*,p.id AS contact_id,c.id AS conversation_id,src.subject_ref AS action_ref
    FROM decisions d JOIN comms_hub_decision_subject_links l USING(decision_id)
    JOIN comms_hub_contacts p ON p.id=l.subject_ref
    JOIN comms_hub_decision_subject_links cv ON cv.decision_id=d.decision_id AND cv.subject_type='comms_conversation'
    JOIN comms_hub_conversations c ON c.id=cv.subject_ref AND c.contact_id=p.id
    JOIN comms_hub_decision_subject_links src ON src.decision_id=d.decision_id AND src.subject_type='source_action'
    WHERE l.subject_type='comms_contact'
      AND (SELECT COUNT(*) FROM comms_hub_decision_subject_links z WHERE z.decision_id=d.decision_id AND z.subject_type='comms_contact')=1
      AND (SELECT COUNT(*) FROM comms_hub_decision_subject_links z WHERE z.decision_id=d.decision_id AND z.subject_type='comms_conversation')=1
      AND (SELECT COUNT(*) FROM comms_hub_decision_subject_links z WHERE z.decision_id=d.decision_id AND z.subject_type='source_action')=1
      AND substr(p.id,-1) NOT IN ('0','1','2','3','4','5','6','7')
      AND NOT EXISTS (SELECT 1 FROM comms_hub_intelligence_subject_tombstones t
        WHERE (t.subject_type='comms_contact' AND t.subject_ref=p.id)
          OR (t.subject_type='comms_conversation' AND t.subject_ref=c.id)
          OR (t.subject_type='source_action' AND t.subject_ref=src.subject_ref))
      AND NOT EXISTS (SELECT 1 FROM comms_hub_outreach_suppression s
        WHERE (s.email<>'' AND lower(s.email)=lower(trim(p.primary_email)))
          OR (s.domain<>'' AND instr(p.primary_email,'@')>0 AND lower(s.domain)=lower(trim(substr(p.primary_email,instr(p.primary_email,'@')+1)))))
  ), facts AS MATERIALIZED (
    SELECT d.*,d.action_class='held' AND EXISTS (
      SELECT 1 FROM comms_hub_outcome_events o WHERE o.decision_id=d.decision_id AND o.outcome_code='held_for_review'
        AND o.source_class='system' AND o.trust_level IN ('trusted','authoritative')
        AND o.occurred_at>=d.occurred_at AND o.occurred_at<b.end_at
    ) AS held,
    EXISTS (SELECT 1 FROM comms_hub_attribution_projection p
      JOIN comms_hub_attribution_status_events e USING(decision_id)
      WHERE p.decision_id=d.decision_id AND p.status='expired_no_signal' AND p.due_at<=e.occurred_at
        AND e.status='expired_no_signal' AND e.occurred_at>=d.occurred_at AND e.occurred_at<b.end_at
    ) AS expired,
    EXISTS (SELECT 1 FROM comms_hub_audit_events a WHERE a.conversation_id=d.conversation_id
      AND a.object_type='conversation' AND a.object_id=d.conversation_id
      AND a.action='chat_takeover_mode_changed' AND a.outcome='success' AND a.actor_role='operator'
      AND a.actor NOT IN ('','system','coginpal-automation') AND a.occurred_at>=d.occurred_at AND a.occurred_at<b.end_at
      AND julianday(a.occurred_at)<julianday(d.occurred_at,'+1 hour')
      AND CASE WHEN json_valid(a.details_json) THEN json_extract(a.details_json,'$.mode') END='human'
      AND NOT EXISTS (SELECT 1 FROM comms_hub_decision_subject_links other
        JOIN comms_hub_decision_records x USING(decision_id)
        WHERE other.subject_type='comms_conversation' AND other.subject_ref=d.conversation_id
          AND x.decision_id<>d.decision_id AND x.occurred_at>=d.occurred_at AND x.occurred_at<=a.occurred_at)
    ) AS handoff,
    d.action_class='autonomous' AND EXISTS (SELECT 1 FROM comms_hub_operator_corrections x
      WHERE x.decision_id=d.decision_id AND x.correction_category='factual'
        AND x.actor_role IN ('admin','reviewer','operator') AND x.occurred_at>=d.occurred_at AND x.occurred_at<b.end_at
    ) AS factual
    FROM linked d CROSS JOIN bounds b
  ), signals AS (
    SELECT intent_code,contact_id,'held' AS signal FROM facts WHERE held
    UNION ALL SELECT intent_code,contact_id,'low_confidence' FROM facts WHERE held AND confidence_band='low'
    UNION ALL SELECT intent_code,contact_id,'expired_no_signal' FROM facts WHERE held AND expired
    UNION ALL SELECT intent_code,contact_id,'human_handoff' FROM facts WHERE handoff
    UNION ALL SELECT intent_code,contact_id,'factual_correction' FROM facts WHERE factual
    UNION ALL SELECT intent_code,contact_id,'repeated_gap' FROM facts WHERE held OR handoff OR factual
      GROUP BY intent_code,contact_id HAVING COUNT(DISTINCT action_ref)>=2
  ), counts AS (
    SELECT intent_code,signal,COUNT(DISTINCT contact_id) AS contacts FROM signals
      GROUP BY intent_code,signal HAVING COUNT(DISTINCT contact_id)>=?
  )
  SELECT 'volume' AS intent_code,NULL AS signal,COUNT(*) AS contacts FROM decisions
  UNION ALL SELECT intent_code,signal,contacts FROM counts)`;

const rankBand = n => n >= 10 ? "10_or_more" : "5_to_9";

export async function readContentGapBrief(context, { at = new Date() } = {}) {
  const config = context.config || {};
  if (![config.intelligenceLedgerEnabled, config.intelligenceShadowEnabled, config.intelligenceContentGapBriefEnabled].every(v => v === true)) {
    return { state: "disabled", brief: null };
  }
  const period = closedContentGapWeek(at);
  const unavailable = { state: "unavailable", period, brief: null };
  if (!period) return unavailable;
  try {
    const result = await context.d1.query(SQL, [period.from, period.to, MAX_DECISIONS + 1, SUPPORT_FLOOR]);
    if (result?.success !== true || !Array.isArray(result.results)) return unavailable;
    const volumeRows = result.results.filter(row => row?.intent_code === "volume");
    const volume = volumeRows[0]?.contacts;
    if (volumeRows.length !== 1 || !Number.isSafeInteger(volume) || volume < 0 || volume > MAX_DECISIONS) return unavailable;
    const topics = new Map();
    const seen = new Set();
    for (const row of result.results) {
      if (row?.intent_code === "volume") continue;
      const code = row && `${row.intent_code}:${row.signal}`;
      if (!row || !Object.hasOwn(TOPICS, row.intent_code) || !Object.hasOwn(SIGNALS, row.signal) || seen.has(code)
        || !Number.isSafeInteger(row.contacts) || row.contacts < SUPPORT_FLOOR || row.contacts > volume) return unavailable;
      seen.add(code);
      const signals = topics.get(row.intent_code) || [];
      signals.push({ signal: row.signal, supportBand: rankBand(row.contacts) });
      topics.set(row.intent_code, signals);
    }
    const ranked = [...topics.entries()].map(([topic, signals]) => ({
      topic,
      signals: signals.sort((a, b) => (SIGNALS[b.signal].severity - SIGNALS[a.signal].severity) || a.signal.localeCompare(b.signal)),
      // Rank only on disclosed bands; exact counts cannot be inferred from ordering.
      rank: TOPICS[topic].businessValue + Math.max(...signals.map(s => SIGNALS[s.signal].severity))
        + (signals.some(s => s.supportBand === "10_or_more") ? 2 : 1),
    })).sort((a, b) => b.rank - a.rank || a.topic.localeCompare(b.topic));
    if (!ranked.length) return { state: "no_gap_above_privacy_floor", period, brief: null };
    const editorialSignals = ranked.map(({ topic, signals }) => ({
      label: TOPICS[topic].label,
      value: signals.map(s => `${SIGNALS[s.signal].label} (${s.supportBand === "10_or_more" ? "10 or more" : "5 to 9"} distinct contacts)`).join("; "),
    }));
    const brief = {
      id: `comms-gap-${period.from.slice(0, 10)}`, lane: "blog", status: "shadow_only",
      source: { formKey: SHADOW_CONTENT_GAP_FORM },
      routing: { rationale: "Review first-party guidance gaps; signals are editorial leads, not factual claims or publishing authority." },
      editorialSignals,
    };
    return { state: "observed", period, brief, fingerprint: editorialBriefFingerprint([{ brief }]), published: false };
  } catch {
    return unavailable;
  }
}

// Integration seam for a future authenticated, audited editorial action. No
// HTTP route or production worker invokes it; callers must supply an actual
// server-side approval, never a role/approval sourced from the request body.
export async function handoffReviewedContentGapBrief(context, { approval, queue, at = new Date() } = {}) {
  if (context.config?.intelligenceContentGapEnqueueEnabled !== true
    || approval?.role !== "admin" || approval.approved !== true
    || !/^comms-gap-\d{4}-\d{2}-\d{2}$/.test(approval.briefId)
    || !/^[0-9a-f]{32}$/.test(approval.fingerprint)
    || typeof queue?.enqueueEditorialBrief !== "function") {
    return { skipped: true, reason: "content_gap_handoff_not_authorised" };
  }
  const current = await readContentGapBrief(context, { at });
  if (!isReviewedContentGapCurrent(current, approval)) {
    return { skipped: true, reason: "content_gap_approval_stale_or_unavailable" };
  }
  return queue.enqueueEditorialBrief({ lane: "blog", brief: current.brief, reviewedContentGapApproval: {
    role: approval.role, approved: true, briefId: approval.briefId, fingerprint: approval.fingerprint,
  } });
}


function isReviewedContentGapCurrent(current, { briefId, fingerprint }) {
  return current.state === "observed" && current.brief.id === briefId && current.fingerprint === fingerprint;
}

// Consumer binding for the same scoped week and privacy floor. Existing
// production queue does not opt into this callback; it will fail closed.
export function createContentGapClaimValidator(context, { now = () => new Date() } = {}) {
  return async function validate(approval) {
    if (context.config?.intelligenceContentGapEnqueueEnabled !== true) return false;
    return isReviewedContentGapCurrent(await readContentGapBrief(context, { at: now() }), approval);
  };
}
