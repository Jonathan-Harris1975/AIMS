import { getObjectAsBuffer } from "../../shared/utils/r2-client.js";
import { PUBLICATION, canonicalMs, nonNegativeCount, suppress, iso } from "./audience.js";

export const ENGAGEMENT_KEY = "newsletter-intelligence/ai-edge/first-party-engagement.json";
export const INPUT_BUCKET = "metasystem";
const MAX_BYTES = 64 * 1024;
const SOURCE = "owner-authorised-first-party-export";
const FORMAT = "aims-newsletter-engagement/v1";
const SECTIONS = new Set(["opening", "big_three", "worth_using", "on_the_radar", "reality_check", "turings_torch", "your_turn"]);
const CHANNELS = new Set(["website", "social", "referral", "direct", "unknown"]);
const shape = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const unavailable = reason => ({ status: "unavailable", reason, inboxPlacement: null });

export function normaliseEngagement(payload, window, issues) {
  const keys = ["schemaVersion", "publication", "source", "start", "end", "capturedAt", "sectionClicks", "confirmedSignups"];
  if (!shape(payload, keys) || payload.schemaVersion !== FORMAT || payload.publication !== PUBLICATION || payload.source !== SOURCE) {
    return unavailable("invalid_source_contract");
  }
  const [start, end, capture] = [payload.start, payload.end, payload.capturedAt].map(canonicalMs);
  if (![start, end, capture].every(Number.isFinite) || start < window.start || end > window.end ||
      end <= start || capture < end || capture > window.end) return unavailable("outside_current_window");
  const { sectionClicks, confirmedSignups } = payload;
  if (!Array.isArray(sectionClicks) || sectionClicks.length > 210 || !Array.isArray(confirmedSignups) ||
      confirmedSignups.length > CHANNELS.size || (!sectionClicks.length && !confirmedSignups.length)) return unavailable("invalid_aggregate_rows");
  const issueIds = new Set(issues.filter(issue => {
    const date = canonicalMs(issue.campaign?.sentAt);
    return issue.campaign?.listId === PUBLICATION && date >= start && date < end;
  }).map(issue => issue.campaign.campaignId));
  const seen = new Set();
  const sections = new Map();
  for (const row of sectionClicks) {
    if (!shape(row, ["campaignId", "section", "measuredRecipients", "humanUniqueClickers"]) ||
        typeof row.campaignId !== "string" || !issueIds.has(row.campaignId) || !SECTIONS.has(row.section) ||
        !nonNegativeCount(row.measuredRecipients) || !nonNegativeCount(row.humanUniqueClickers) ||
        !row.measuredRecipients || row.humanUniqueClickers > row.measuredRecipients) return unavailable("invalid_click_evidence");
    const key = JSON.stringify([row.campaignId, row.section]);
    if (seen.has(key)) return unavailable("duplicate_click_evidence");
    seen.add(key);
    const before = sections.get(row.section) || { campaigns: 0, measuredRecipientInstances: 0, humanUniqueClickerInstances: 0 };
    before.campaigns++;
    before.measuredRecipientInstances += row.measuredRecipients;
    before.humanUniqueClickerInstances += row.humanUniqueClickers;
    if (!nonNegativeCount(before.measuredRecipientInstances) || !nonNegativeCount(before.humanUniqueClickerInstances)) return unavailable("invalid_click_evidence");
    sections.set(row.section, before);
  }
  const sources = new Map();
  for (const row of confirmedSignups) {
    if (!shape(row, ["source", "verifiedConfirmations"]) || !CHANNELS.has(row.source) ||
        !nonNegativeCount(row.verifiedConfirmations) || sources.has(row.source)) return unavailable("invalid_signup_evidence");
    sources.set(row.source, suppress(row.verifiedConfirmations));
  }
  return { status: "sample", source: SOURCE, start: iso(start), end: iso(end), capturedAt: iso(capture),
    clickScope: "unique per issue and section; sums are recipient-issue instances, not unique people across campaigns",
    clicks: sections.size ? [...sections].map(([section, row]) => {
      const denominator = row.measuredRecipientInstances >= 10 ? row.measuredRecipientInstances : null;
      const clicks = denominator === null ? null : suppress(row.humanUniqueClickerInstances);
      return { section, campaigns: row.campaigns, measuredRecipientInstances: denominator,
        humanUniqueClickerInstances: clicks, clickPercent: clicks === null ? null : Math.round(1000 * clicks / denominator) / 10 };
    }) : null,
    signups: sources.size ? [...sources].map(([source, confirmed]) => ({ source, confirmed })) : null,
    inboxPlacement: null };
}

export async function collectEngagement(window, issues, read = getObjectAsBuffer) {
  try {
    const buffer = await read(INPUT_BUCKET, ENGAGEMENT_KEY, { maxBytes: MAX_BYTES });
    if (!Buffer.isBuffer(buffer) || buffer.length > MAX_BYTES) return unavailable("invalid_or_oversized_export");
    return normaliseEngagement(JSON.parse(buffer.toString("utf8")), window, issues);
  } catch {
    return unavailable("absent_or_unreadable_authorised_export");
  }
}
