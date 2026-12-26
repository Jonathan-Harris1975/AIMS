// Exact retained operational evidence, never a learned reputation score.
const DAY = 86_400_000;
const MAX_ROWS = 1_000;

const SETTINGS = Object.freeze({
  book_feature: {
    outbox: "book_feature_outbox",
    events: "outreach_delivery_events",
    kind: "e.event_type",
    at: "e.occurred_at",
    campaign: "AND b.campaign_type='book_feature'",
    audit: "AND json_type(a.evidence_json,'$.campaign') IS NULL",
    binding: "AND e.provider_message_id=h.provider_message_id AND length(h.provider_message_id)>0",
    signed: "CASE WHEN json_valid(e.evidence_json) THEN json_type(e.evidence_json,'$.authenticatedRelay')='true' ELSE 0 END",
    mailbox: "CASE WHEN json_valid(e.evidence_json) THEN json_type(e.evidence_json,'$.matchingReply')='true' ELSE 0 END",
  },
  guest_article: {
    outbox: "guest_article_controlled_outbox",
    events: "guest_article_controlled_events",
    kind: "e.category",
    at: "e.created_at",
    campaign: "",
    audit: "AND json_extract(a.evidence_json,'$.campaign')='guest_article'",
    // The signed guest reconcile path checks the matching provider ID before
    // storing this exact outbox event. It does not copy IDs into event rows.
    binding: "AND length(h.provider_message_id)>0",
    signed: "1",
    mailbox: "0",
  },
});

const CODES = Object.freeze([
  "providerDelivered", "mailboxCorrelatedDelivered", "providerBounced", "providerFailed",
  "providerAcceptedOnly", "reconciliationRequired", "conflictingEvidence",
]);

function sql(cfg) {
  const { outbox, events, kind, at, campaign, audit, binding, signed, mailbox } = cfg;
  return `SELECT * FROM (WITH bounds(lo,hi,max) AS (VALUES(?,?,?)), sample AS MATERIALIZED (
    SELECT b.id,b.provider_message_id,b.accepted_at,b.created_at,b.run_key,b.configuration_version
    FROM ${outbox} b,bounds WHERE b.created_at>=lo AND b.created_at<hi ${campaign}
    ORDER BY b.created_at,b.id LIMIT (SELECT max FROM bounds)
  ), handoffs AS MATERIALIZED (
    SELECT b.*, (SELECT MIN(a.created_at) FROM book_feature_audit a,bounds
      WHERE a.entity_type='outbox' AND a.entity_id=b.id AND a.action='handoff_admitted'
        AND length(a.actor)>0 AND a.created_at>=b.created_at AND a.created_at<hi
        AND CASE WHEN json_valid(a.evidence_json) THEN
          json_extract(a.evidence_json,'$.version')=b.configuration_version
          AND json_extract(a.evidence_json,'$.runKey')=b.run_key ${audit} ELSE 0 END
    ) AS admitted_at FROM sample b
  ), evidence AS (
    SELECT h.id,h.provider_message_id,h.accepted_at,h.admitted_at,
      MAX(CASE WHEN ${kind}='delivered' AND (${signed}) THEN 1 ELSE 0 END) AS delivered,
      MAX(CASE WHEN ${kind}='delivered' AND (${mailbox}) THEN 1 ELSE 0 END) AS mailbox_delivery,
      MAX(CASE WHEN ${kind}='bounced' AND (${signed}) THEN 1 ELSE 0 END) AS bounced,
      MAX(CASE WHEN ${kind}='failed' AND (${signed}) THEN 1 ELSE 0 END) AS failed
    FROM handoffs h CROSS JOIN bounds LEFT JOIN ${events} e
      ON e.outbox_id=h.id AND ${at}>=h.admitted_at AND ${at}<hi ${binding}
    WHERE h.admitted_at IS NOT NULL GROUP BY h.id
  ), statuses AS (
    SELECT CASE
      WHEN MAX(delivered,mailbox_delivery)+bounced+failed>1 THEN 'conflictingEvidence'
      WHEN delivered=1 THEN 'providerDelivered'
      WHEN mailbox_delivery=1 THEN 'mailboxCorrelatedDelivered'
      WHEN bounced=1 THEN 'providerBounced'
      WHEN failed=1 THEN 'providerFailed'
      WHEN length(provider_message_id)>0 AND accepted_at>=admitted_at AND accepted_at<hi THEN 'providerAcceptedOnly'
      ELSE 'reconciliationRequired' END AS code
    FROM evidence CROSS JOIN bounds
  )
  SELECT 'outbox' AS code, COUNT(*) AS n FROM sample
    UNION ALL SELECT code,COUNT(*) AS n FROM statuses GROUP BY code)`;
}

const unavailable = () => ({ state: "unavailable", outboxRows: null, controlled: null, realTraffic: "not_evidenced_by_current_routes" });

async function readCampaign(d1, cfg, period) {
  try {
    const rows = (await d1.query(sql(cfg), [period.from, period.to, MAX_ROWS + 1]))?.results;
    const outboxRows = rows?.find(row => row.code === "outbox")?.n;
    if (!Number.isSafeInteger(outboxRows) || outboxRows < 0 || outboxRows > MAX_ROWS) return unavailable();
    const outcomeRows = rows.filter(row => row.code !== "outbox");
    if (new Set(outcomeRows.map(row => row.code)).size !== outcomeRows.length ||
        outcomeRows.some(row => !CODES.includes(row.code) || !Number.isSafeInteger(row.n) || row.n <= 0)) return unavailable();
    const counts = Object.fromEntries(CODES.map(code => [code, outcomeRows.find(row => row.code === code)?.n || 0]));
    const authorisedHandoffs = Object.values(counts).reduce((total, count) => total + count, 0);
    if (authorisedHandoffs > outboxRows) return unavailable();
    return {
      state: !outboxRows ? "no_outbox_evidence" : !authorisedHandoffs ? "no_confirmed_controlled_handoff" : "controlled_evidence",
      outboxRows, realTraffic: "not_evidenced_by_current_routes",
      controlled: authorisedHandoffs ? { authorisedHandoffs, ...counts } : null,
    };
  } catch {
    return unavailable();
  }
}

export async function readOutreachDeliveryEvidence(context, { now = new Date() } = {}) {
  const config = context.config || {};
  if (config.outreachIntelligenceLedgerEnabled !== true || config.outreachIntelligenceDeliveryEvidenceEnabled !== true) {
    return { state: "disabled" };
  }
  const to = new Date(now);
  if (!Number.isFinite(to.getTime())) return { state: "unavailable" };
  to.setUTCHours(0, 0, 0, 0);
  to.setUTCDate(to.getUTCDate() - ((to.getUTCDay() + 6) % 7));
  const period = { from: new Date(to.getTime() - 28 * DAY).toISOString(), to: to.toISOString() };
  const campaigns = await Promise.all(Object.entries(SETTINGS)
    .map(async ([name, cfg]) => [name, await readCampaign(context.d1, cfg, period)]));
  return { state: "observation", period, campaigns: Object.fromEntries(campaigns),
    uncapturedSignals: ["complaint", "deferral"] };
}
