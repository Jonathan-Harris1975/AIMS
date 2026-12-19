import { z } from "zod";

const schema = 1;
const dayMs = 86400000;
const maximumRows = 200;
const count = z.number().int().min(0).max(1000000000);
const stamp = z.iso.datetime();
const ref = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$/);
const brandIds = ["jonathan-harris", "turings-torch", "ai-edge", "ebook-portfolio"];
const brandLabels = ["Jonathan Harris", "Turing's Torch", "AI Edge", "eBook portfolio"];
const specs = Object.freeze({
  "brand-mentions": ["Brand mentions", "Verified public mentions", "mentions", "public_primary_evidence"],
  "social": ["Owned social", "Published posts with a verified receipt", "posts", "owned_provider_receipt"],
  "seo": ["Owned search", "Verified organic clicks", "clicks", "owned_search_export"],
  "competitors": ["Editorial competitors", "Comparable public editorial observations", "observations", "public_editorial_sample"],
  "podcast": ["Podcast", "Verified episode publications", "episodes", "owned_podcast_receipt"],
  "newsletter": ["Newsletter", "Verified issue publications", "issues", "owned_newsletter_receipt"],
});
const monthPattern = /^(20[0-9]{2})-(0[1-9]|1[0-2])$/;
const sourceIds = Object.keys(specs);
const applies = (source, brand) => source === "podcast" ? brand === "turings-torch" : source === "newsletter" ? brand === "ai-edge" : true;
const measurement = z.strictObject({
  source: z.enum(sourceIds),
  brand: z.enum(brandIds),
  methodology: z.enum(Object.values(specs).map(row => row[3])),
  sourceRef: ref,
  comparisonKey: ref,
  coverage: z.enum(["complete", "partial"]),
  value: count,
});
const opportunity = z.strictObject({
  id: ref,
  kind: z.enum(["earned_backlink", "editorial"]),
  brand: z.enum(brandIds),
  sourceEvidence: ref,
  corroboration: ref.optional(),
  eligibility: z.enum(["eligible_for_review", "not_eligible", "unverified"]),
  status: z.enum(["observed", "reply_received", "accepted", "published", "earned_backlink_observed"]),
  outcomeEvidence: ref.optional(),
  outcomeObservedAt: stamp.optional(),
});
const facebook = z.strictObject({
  evidenceRef: ref,
  coverage: z.enum(["complete", "partial"]),
  mode: z.literal("manual"),
  posts: z.array(z.strictObject({ id: ref, urlVerified: z.literal(true), engagementActions: count.nullable() })).max(maximumRows),
  moderation: z.array(z.strictObject({ id: ref, action: z.enum(["approved", "removed", "declined"]) })).max(maximumRows),
});
const ledger = z.strictObject({
  schemaVersion: z.literal("aims-brand-intelligence-input/v1"),
  month: z.string().regex(monthPattern),
  periodStart: stamp,
  periodEnd: stamp,
  collectedAt: stamp,
  authorization: z.strictObject({ status: z.literal("approved"), reference: ref }),
  measurements: z.array(measurement).max(80),
  opportunities: z.strictObject({ coverage: z.enum(["complete", "partial"]), evidenceRef: ref,
    rows: z.array(opportunity).max(maximumRows) }).optional(),
  facebookGroups: facebook.optional(),
});

export function brandMonthBounds(month) {
  if (typeof month !== "string" || !monthPattern.test(month)) return null;
  const [year, index] = month.split("-").map(Number);
  return { start: Date.UTC(year, index - 1, 1), end: Date.UTC(year, index, 1), prior: new Date(Date.UTC(year, index - 2, 1)).toISOString().slice(0, 7) };
}
export function lastClosedBrandMonth(now = Date.now()) {
  const at = new Date(now);
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}
export function brandInputKey(month) {
  return brandMonthBounds(month) ? "audits/brand-social-council/intelligence/inputs/" + month + ".json" : null;
}
const distinct = (rows, key) => new Set(rows.map(key)).size === rows.length;
const measurementKey = row => row.source + "/" + row.brand;
const after = (a, b) => Date.parse(a) > b;
const safeActual = (row, bounds) => row.status === "observed"
  ? row.outcomeEvidence === undefined && row.outcomeObservedAt === undefined
  : row.outcomeEvidence && row.outcomeObservedAt && row.outcomeEvidence !== row.sourceEvidence &&
    row.outcomeEvidence !== row.corroboration && Date.parse(row.outcomeObservedAt) >= bounds.start &&
    Date.parse(row.outcomeObservedAt) < bounds.end &&
    !(row.status === "earned_backlink_observed" && row.kind !== "earned_backlink");

export function validateBrandLedger(input, month, now = Date.now()) {
  const bounds = brandMonthBounds(month);
  const parsed = ledger.safeParse(input);
  if (!bounds || !parsed.success || !Number.isFinite(+new Date(now))) return null;
  const row = parsed.data;
  if (row.month !== month || Date.parse(row.periodStart) !== bounds.start || Date.parse(row.periodEnd) !== bounds.end ||
      Date.parse(row.collectedAt) < bounds.end || after(row.collectedAt, +new Date(now))) return null;
  if (!distinct(row.measurements, measurementKey) ||
      row.measurements.some(m => !applies(m.source, m.brand) || specs[m.source][3] !== m.methodology ||
        (m.coverage === "partial" && m.value === 0))) return null;
  if (row.opportunities && (!distinct(row.opportunities.rows, o => o.id) ||
      !distinct(row.opportunities.rows, o => o.kind + "/" + o.sourceEvidence) ||
      row.opportunities.rows.some(o => o.corroboration === o.sourceEvidence || !safeActual(o, bounds)))) return null;
  if (row.facebookGroups && (!distinct(row.facebookGroups.posts, p => p.id) ||
      !distinct(row.facebookGroups.moderation, m => m.id))) return null;
  return row;
}

function valueFor(value, coverage) {
  return value > 0 || coverage === "complete" ? value : null;
}
function summariseReview(input) {
  if (!input) return { status: "unavailable", qualifiedForReview: null, corroborated: null, outcomes: null, dispatchEnabled: false };
  const corroborated = input.rows.filter(o => o.corroboration);
  const eligible = corroborated.filter(o => o.eligibility === "eligible_for_review" && o.status === "observed");
  const outcomes = Object.fromEntries(["reply_received", "accepted", "published", "earned_backlink_observed"]
    .map(state => [state, valueFor(input.rows.filter(o => o.status === state).length, input.coverage)]));
  return { status: input.coverage === "complete" ? "available" : "partial",
    qualifiedForReview: valueFor(eligible.length, input.coverage), corroborated: valueFor(corroborated.length, input.coverage), outcomes, dispatchEnabled: false };
}
function summariseFacebook(input) {
  if (!input) return { status: "unavailable", posted: null, engaged: null, moderationActions: null, mode: "manual" };
  const observed = input.posts.every(p => p.engagementActions !== null);
  const complete = input.coverage === "complete";
  return {
    status: complete && observed ? "available" : "partial", mode: "manual",
    posted: valueFor(input.posts.length, input.coverage),
    engaged: complete && observed ? input.posts.reduce((n, p) => n + p.engagementActions, 0) : null,
    moderationActions: valueFor(input.moderation.length, input.coverage),
  };
}
function latestPodcastObservation(snapshot, expectedDay) {
  const own = snapshot?.show;
  const catalogue = snapshot?.intelligence?.catalogue;
  const instant = Date.parse(snapshot?.generatedAt);
  if (snapshot?.schemaVersion !== "podcast-growth-discovery/v1" || snapshot.date !== expectedDay ||
      !Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== expectedDay ||
      own?.appleCollectionId !== 1862839712 || snapshot?.intelligence?.schemaVersion !== "podcast-intelligence/v1" ||
      Date.parse(snapshot.intelligence.observedAt) !== instant || catalogue?.provider !== "podcast-index" || !Array.isArray(catalogue.rows)) return null;
  const enrolled = new Set([1502782720, 1855859615, 1680633614]);
  const observed = new Set(catalogue.rows.filter(r => r?.role === "competitor" && r.status === "observed" &&
    r.sampleCapped === false && enrolled.has(r.id)).map(r => r.id));
  return observed.size ? { date: expectedDay, observedComparableCompetitors: observed.size, eligibleCompetitors: enrolled.size,
    windowDays: 90, status: observed.size === enrolled.size ? "available" : "partial" } : null;
}
const blankPrior = new Map();
function report({ current, prior, month, bounds, podcast }) {
  const measured = current ? new Map(current.measurements.map(row => [measurementKey(row), row])) : blankPrior;
  const priorMeasured = prior ? new Map(prior.measurements.map(row => [measurementKey(row), row])) : blankPrior;
  const values = [];
  const brands = brandIds.map((brand, i) => ({
    id: brand, label: brandLabels[i],
    sources: sourceIds.filter(id => applies(id, brand)).map(id => {
      const [label, metric, unit, methodology] = specs[id];
      const row = measured.get(id + "/" + brand);
      const earlier = priorMeasured.get(id + "/" + brand);
      const comparable = row?.coverage === "complete" && earlier?.coverage === "complete" && row.comparisonKey === earlier.comparisonKey;
      const status = row ? row.coverage === "complete" ? "available" : "partial" : "unavailable";
      const value = row?.value ?? null;
      const previousValue = comparable ? earlier.value : null;
      values.push({ id, status });
      return { id, label, status, metric, unit, methodology, value, previousValue, delta: comparable ? value - previousValue : null };
    }),
  }));
  const opportunities = summariseReview(current?.opportunities);
  const facebookGroups = summariseFacebook(current?.facebookGroups);
  const sources = sourceIds.map(id => {
    const statuses = values.filter(v => v.id === id).map(v => v.status);
    return { id, label: specs[id][0], status: statuses.every(x => x === "available") ? "available" :
      statuses.some(x => x !== "unavailable") ? "partial" : "unavailable" };
  });
  const statuses = [...sources.map(s => s.status), opportunities.status, facebookGroups.status];
  const status = statuses.every(s => s === "available") ? "available" :
    podcast || statuses.some(s => s !== "unavailable") ? "partial" : "unavailable";
  return { schemaVersion: schema, month, status,
    periodStart: new Date(bounds.start).toISOString(), periodEnd: new Date(bounds.end).toISOString(),
    brands, opportunities, facebookGroups, sources, retainedPodcastCatalogue: podcast,
  };
}

async function boundedRead(read, key, signal) {
  try { return key ? await read({ key, signal, maxBytes: 96 * 1024 }) : null; } catch { return null; }
}

export async function readBrandIntelligence({ month, now = Date.now(), read } = {}) {
  const bounds = brandMonthBounds(month);
  const instant = +new Date(now);
  if (!bounds || !Number.isFinite(instant) || bounds.end > instant) return null;
  const signal = AbortSignal.timeout(2000);
  const day = new Date(bounds.end - dayMs).toISOString().slice(0, 10);
  const [input, previous, snapshot] = await Promise.all([
    boundedRead(read, brandInputKey(month), signal),
    boundedRead(read, brandInputKey(bounds.prior), signal),
    boundedRead(read, "audits/podcast-growth/discovery/" + day + ".json", signal),
  ]);
  return report({ current: validateBrandLedger(input, month, now), prior: validateBrandLedger(previous, bounds.prior, now),
    podcast: latestPodcastObservation(snapshot, day), bounds, month });
}
