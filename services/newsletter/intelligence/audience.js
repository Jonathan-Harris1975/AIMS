import { D1Client } from "../../comms-hub/clients/d1Client.js";
import { loadCommsHubConfig } from "../../comms-hub/config.js";

export const DAY = 86_400_000;
export const PUBLICATION = "ai-edge";
const CAP = 25_000;
export const nonNegativeCount = n => Number.isSafeInteger(n) && n >= 0;
export const suppress = n => nonNegativeCount(n) && (n === 0 || n >= 5) ? n : null;
export const iso = n => new Date(n).toISOString();
export const canonicalMs = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && iso(ms) === value ? ms : NaN;
};

const CONSENT_SQL = `WITH observed AS (
  SELECT event_type, occurred_at FROM newsletter_consent_events
  WHERE publication_id = ? AND purpose = 'email_newsletter'
    AND event_type IN ('consent_confirmed','consent_withdrawn')
    AND occurred_at >= ? AND occurred_at < ?
  LIMIT 25001
)
SELECT COUNT(*) AS records,
  COALESCE(SUM(CASE WHEN event_type = 'consent_confirmed' AND occurred_at >= ? THEN 1 END),0) AS current_confirmed,
  COALESCE(SUM(CASE WHEN event_type = 'consent_withdrawn' AND occurred_at >= ? THEN 1 END),0) AS current_withdrawn,
  COALESCE(SUM(CASE WHEN event_type = 'consent_confirmed' AND occurred_at < ? THEN 1 END),0) AS prior_confirmed,
  COALESCE(SUM(CASE WHEN event_type = 'consent_withdrawn' AND occurred_at < ? THEN 1 END),0) AS prior_withdrawn
FROM observed`;

export function intelligenceWindow(now = new Date()) {
  const end = new Date(now).getTime();
  if (!Number.isFinite(end)) throw new TypeError("Invalid observation time");
  return { end, start: end - 30 * DAY, priorStart: end - 60 * DAY };
}

function existingReader() {
  return new D1Client(loadCommsHubConfig(process.env, { requireEnabled: true }));
}

const eventCounts = (confirmed, withdrawn) => {
  const a = suppress(confirmed), b = suppress(withdrawn);
  return { confirmed: a, withdrawn: b, net: a === null || b === null ? null : a - b };
};

export async function readAudienceTrend(window, { d1 } = {}) {
  try {
    const result = await (d1 || existingReader()).query(CONSENT_SQL,
      [PUBLICATION, iso(window.priorStart), iso(window.end), ...Array(4).fill(iso(window.start))]);
    const row = result?.results?.length === 1 ? result.results[0] : null;
    const keys = ["current_confirmed", "current_withdrawn", "prior_confirmed", "prior_withdrawn"];
    if (!row || !nonNegativeCount(row.records) || keys.some(key => !nonNegativeCount(row[key]))
        || keys.reduce((sum, key) => sum + row[key], 0) !== row.records) return { status: "unavailable", reason: "invalid_aggregate" };
    if (row.records > CAP) return { status: "partial", reason: "record_cap" };
    const current = eventCounts(row.current_confirmed, row.current_withdrawn);
    const previous = eventCounts(row.prior_confirmed, row.prior_withdrawn);
    return { status: "observed", source: "aims_d1_consent_events", unit: "retained consent transitions, not distinct people",
      current, previous, changeInNet: current.net === null || previous.net === null ? null : current.net - previous.net };
  } catch {
    return { status: "unavailable", reason: "consent_events_unavailable" };
  }
}

export function summariseDelivery(issues, campaignPerformance, window) {
  if (!Array.isArray(issues) || !Array.isArray(campaignPerformance?.items)) return { status: "unavailable" };
  const campaigns = new Map();
  const duplicates = new Set();
  for (const issue of issues) {
    const id = issue.campaign?.campaignId;
    const stamp = canonicalMs(issue.campaign?.sentAt);
    if (typeof id !== "string" || issue.campaign?.listId !== PUBLICATION || !Number.isFinite(stamp) || stamp < window.start || stamp >= window.end) continue;
    if (campaigns.has(id)) duplicates.add(id);
    campaigns.set(id, stamp);
  }
  const receipts = new Map();
  for (const item of campaignPerformance.items) {
    if (!campaigns.has(item.campaignId)) continue;
    if (receipts.has(item.campaignId)) duplicates.add(item.campaignId);
    receipts.set(item.campaignId, item);
  }
  const groups = Array.from({ length: 5 }, (_, index) => ({
    start: iso(window.start + index * 7 * DAY), end: iso(Math.min(window.end, window.start + (index + 1) * 7 * DAY)),
    campaignCount: 0, observed: 0, totals: [0, 0, 0],
  }));
  let observed = 0;
  for (const [id, stamp] of campaigns) {
    const row = receipts.get(id);
    const group = groups[Math.floor((stamp - window.start) / (7 * DAY))];
    group.campaignCount++;
    const totals = [row?.sent, row?.failed, row?.reconciliationRequired];
    if (duplicates.has(id) || row?.status !== "complete" || row.provider !== "aims-onecom" || !totals.every(nonNegativeCount) || !totals.some(value => value > 0)) continue;
    observed++;
    group.observed++;
    totals.forEach((n, index) => { group.totals[index] += n; });
  }
  return { status: !observed ? "unavailable" : observed === campaigns.size && campaignPerformance.status === "complete" ? "observed" : "partial",
    source: "aims_campaign_status", observedCampaigns: observed, scopedCampaigns: campaigns.size, inboxPlacement: null,
    windows: groups.map(({ totals, ...group }) => ({ ...group, smtpAccepted: group.observed ? suppress(totals[0]) : null,
      failed: group.observed ? suppress(totals[1]) : null, reconcile: group.observed ? suppress(totals[2]) : null })) };
}
