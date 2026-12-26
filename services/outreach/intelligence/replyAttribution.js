import { log } from "../../../logger.js";

const DAY = 86_400_000;
const MAX_EVENTS = 2_000;
const deliveryAudit = (alias, time, campaign) => `EXISTS (SELECT 1 FROM book_feature_audit a
  WHERE a.entity_type='outbox' AND a.entity_id=${alias}.id AND a.action='handoff_admitted' AND length(a.actor)>0
    AND julianday(a.created_at)>=julianday(${alias}.created_at) AND julianday(a.created_at)<=julianday(${time})
    AND CASE WHEN json_valid(a.evidence_json) THEN json_extract(a.evidence_json,'$.version')=${alias}.configuration_version
      AND json_extract(a.evidence_json,'$.runKey')=${alias}.run_key ${campaign} ELSE 0 END)`;
const sha256 = expression => `length(${expression})=64 AND ${expression} NOT GLOB '*[^0-9a-f]*'`;
const categories = `'positive','question','decline','opt_out','out_of_office','paid_placement','revision','publication','bounce','uncertain','malformed'`;

const QUERIES = Object.freeze({
  bookFeatureControlledPitch: `SELECT * FROM (WITH sample AS MATERIALIZED (
    SELECT i.* FROM outreach_inbound_events i WHERE i.authenticated=1 AND i.processed_at>=? AND i.processed_at<?
    ORDER BY i.processed_at,i.id LIMIT ?
  ), matches AS (
    SELECT i.id FROM sample i JOIN book_feature_outbox b ON b.provider_message_id=i.provider_message_id
      AND b.opportunity_id=i.opportunity_id AND b.contact_id=i.contact_id AND b.campaign_type='book_feature'
    JOIN book_feature_contacts c ON c.id=b.contact_id
    WHERE length(i.provider_message_id)>0 AND length(i.body_evidence_key)>0
      AND i.body_evidence_key='outreach/book-feature/inbound/'||substr(i.body_evidence_key,31,64)||'.json'
      AND ${sha256("substr(i.body_evidence_key,31,64)")}
      AND julianday(i.occurred_at)>=julianday(b.accepted_at) AND julianday(i.occurred_at)<=julianday(i.processed_at)
      AND (SELECT count(*) FROM book_feature_outbox other WHERE other.provider_message_id=b.provider_message_id)=1
      AND ${deliveryAudit("b","b.accepted_at","AND json_type(a.evidence_json,'$.campaign') IS NULL")}
      AND NOT EXISTS(SELECT 1 FROM comms_hub_intelligence_subject_tombstones t
        WHERE (t.subject_type='book_feature_outbox' AND t.subject_ref=b.id)
        OR (t.subject_type='book_feature_opportunity' AND t.subject_ref=b.opportunity_id))
      AND (SELECT count(*) FROM book_feature_pitch_versions p
        WHERE p.opportunity_id=b.opportunity_id AND length(b.body_key)>0 AND p.body_key=b.body_key AND p.subject=b.subject
          AND ${sha256("p.content_sha256")} AND julianday(p.created_at)<=julianday(b.created_at)
          AND EXISTS (SELECT 1 FROM book_feature_qa_reviews q WHERE q.pitch_version_id=p.id AND q.passed=1
            AND q.rubric_version=b.qa_version AND julianday(q.created_at)<=julianday(b.created_at)))=1
  ) SELECT (SELECT count(*) FROM sample) AS events, (SELECT count(*) FROM matches) AS matched)`,
  guestArticleControlledPitch: `SELECT * FROM (WITH sample AS MATERIALIZED (
    SELECT e.* FROM guest_article_controlled_events e WHERE e.category IN (${categories}) AND e.created_at>=? AND e.created_at<?
    ORDER BY e.created_at,e.id LIMIT ?
  ), matches AS (
    SELECT e.id FROM sample e JOIN guest_article_controlled_outbox g ON g.id=e.outbox_id
    WHERE length(g.provider_message_id)>0 AND julianday(e.created_at)>=julianday(g.accepted_at)
      AND ${sha256("g.content_sha256")} AND g.body_key='outreach/guest-article/pitches/'||g.id||'/'||g.content_sha256||'.json'
      AND g.qa_version='guest-article-pitch-qa-v1'
      AND ${deliveryAudit("g","g.accepted_at","AND json_extract(a.evidence_json,'$.campaign')='guest_article'")}
      AND NOT EXISTS(SELECT 1 FROM comms_hub_intelligence_subject_tombstones t
        WHERE t.subject_type='outreach_target' AND t.subject_ref=g.opportunity_key)
  ) SELECT (SELECT count(*) FROM sample) AS events, (SELECT count(*) FROM matches) AS matched)`,
  guestArticleFollowUp: `SELECT * FROM (WITH sample AS MATERIALIZED (
    SELECT m.id,m.conversation_id,m.sender,m.received_at,m.metadata_json,c.contact_id
    FROM comms_hub_messages m JOIN comms_hub_conversations c ON c.id=m.conversation_id
    WHERE m.direction='inbound' AND c.channel='email' AND c.provider='one.com' AND c.workflow='outreach_guest_article'
      AND m.received_at>=? AND m.received_at<?
    ORDER BY m.received_at,m.id LIMIT ?
  ), matches AS (
    SELECT m.id FROM sample m JOIN comms_hub_outreach_targets t ON t.conversation_id=m.conversation_id
      JOIN comms_hub_contacts c ON c.id=m.contact_id
      JOIN comms_hub_channel_outbound_actions a ON a.conversation_id=m.conversation_id AND a.channel='email'
        AND a.idempotency_key='outreach-followup-send:'||t.id||':1'
    WHERE length(m.sender)>0 AND lower(trim(m.sender))=lower(trim(t.email))
      AND lower(trim(c.primary_email))=lower(trim(t.email))
      AND (SELECT count(*) FROM comms_hub_outreach_targets other WHERE other.conversation_id=m.conversation_id)=1
      AND a.status='complete' AND a.action_type='reply' AND ${sha256("a.request_sha256")}
      AND length(a.provider_message_id)>0 AND julianday(a.updated_at)<julianday(m.received_at)
      AND CASE WHEN json_valid(m.metadata_json) THEN json_extract(m.metadata_json,'$.inReplyTo')=a.provider_message_id
        AND ${sha256("json_extract(m.metadata_json,'$.rawSha256')")} ELSE 0 END
      AND (SELECT count(*) FROM comms_hub_channel_outbound_actions other
        WHERE other.channel='email' AND other.provider_message_id=a.provider_message_id)=1
      AND (SELECT count(*) FROM comms_hub_messages o WHERE o.conversation_id=m.conversation_id AND o.direction='outbound'
        AND o.provider_message_id=a.provider_message_id AND julianday(o.received_at)>=julianday(a.created_at)
        AND julianday(o.received_at)<julianday(m.received_at))=1
      AND NOT EXISTS (SELECT 1 FROM comms_hub_intelligence_subject_tombstones s
        WHERE (s.subject_type='comms_contact' AND s.subject_ref=c.id) OR (s.subject_type='comms_conversation' AND s.subject_ref=m.conversation_id)
        OR (s.subject_type='outreach_target' AND s.subject_ref=t.id))
      AND NOT EXISTS (SELECT 1 FROM comms_hub_outreach_suppression s WHERE lower(s.email)=lower(t.email)
        OR (s.domain<>'' AND lower(s.domain)=lower(t.domain)))
  ) SELECT (SELECT count(*) FROM sample) AS events, (SELECT count(*) FROM matches) AS matched)`,
});

const unmatched = () => ({ state: "unavailable", events: null, matched: null });

function unavailableScope(scope, failureClass) {
  log.warn("outreach.reply_attribution.scope_unavailable", { scope, failureClass });
  return unmatched();
}

async function readScope(d1, scope, query, period) {
  try {
    const row = (await d1.query(query, [period.from, period.to, MAX_EVENTS + 1]))?.results?.[0];
    if (Number.isSafeInteger(row?.events) && row.events > MAX_EVENTS) return unavailableScope(scope, "event_limit_exceeded");
    if (!Number.isSafeInteger(row?.events) || row.events < 0 ||
        !Number.isSafeInteger(row.matched) || row.matched < 0 || row.matched > row.events) return unavailableScope(scope, "invalid_aggregate");
    return {
      state: !row.events ? "no_retained_evidence" : !row.matched ? "no_exact_attribution" : "observed",
      events: row.events,
      matched: row.events ? row.matched : null,
    };
  } catch {
    return unavailableScope(scope, "query_failed");
  }
}

export async function readOutreachReplyAttribution(context, { now = new Date() } = {}) {
  if (context.config?.outreachIntelligenceLedgerEnabled !== true || context.config?.outreachIntelligenceReplyAttributionEnabled !== true) {
    return { state: "disabled" };
  }
  const to = new Date(now);
  if (!Number.isFinite(to.getTime())) return { state: "unavailable" };
  to.setUTCHours(0, 0, 0, 0);
  to.setUTCDate(to.getUTCDate() - ((to.getUTCDay() + 6) % 7));
  const period = { from: new Date(to.getTime() - 28 * DAY).toISOString(), to: to.toISOString() };
  const results = await Promise.all(Object.entries(QUERIES).map(async ([kind, query]) => [kind, await readScope(context.d1, kind, query, period)]));
  return { state: "observation", period, scopes: Object.fromEntries(results), outcomeLabels: false };
}
