import { z } from "zod";
import { BRAND_REVIEW_QUEUE_KEY, actionableReviewRows, enqueueBrandOpportunityReview, readReviewQueue,
  summariseReviewQueue, validateReviewQueue } from "../outreach/intelligence/brandReviewQueue.js";
import { collectNativeBrandMeasurements } from "./nativeCollection.js";
import { readMonthlyNativeApproval, readStandingNativeApproval } from "./standingAuthority.js";

const schema = 1;
const dayMs = 86400000;
const maximumRows = 200;
const count = z.number().int().min(0).max(1000000000);
const stamp = z.iso.datetime();
const ref = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$/);
const brandIds = ["jonathan-harris", "turings-torch", "ai-edge", "ebook-portfolio"];
const brandLabels = ["Jonathan Harris", "Turing's Torch", "AI Edge", "eBook portfolio"];
const retainedPodcastPeers = new Map([
  [1502782720, "Last Week in AI"], [1855859615, "AI in the UK"], [1680633614, "The AI Daily Brief"],
]);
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
const nativeSchema = "aims-brand-intelligence-native/v1";
const nativeApproval = z.strictObject({
  schemaVersion: z.literal("aims-brand-native-collection-approval/v1"),
  month: z.string().regex(monthPattern),
  reference: ref, status: z.literal("approved"),
  approvedAt: stamp, expiresAt: stamp,
  sources: z.array(z.enum(["podcast", "newsletter", "social", "website"])).min(1).max(4),
});
const nativeSnapshot = z.strictObject({
  schemaVersion: z.literal(nativeSchema), month: z.string().regex(monthPattern),
  observedAt: stamp, measurements: z.array(measurement).min(1).max(4),
  approvalReceipts: z.array(z.strictObject({
    measurement: z.enum(["podcast/turings-torch", "social/jonathan-harris", "newsletter/ai-edge", "seo/jonathan-harris"]),
    reference: ref, approvedAt: stamp, expiresAt: stamp, capturedAt: stamp,
    authorizationMode: z.literal("standing_first_party").optional(),
  })).min(1).max(4),
});
const ledger = z.strictObject({
  schemaVersion: z.literal("aims-brand-intelligence-input/v1"),
  month: z.string().regex(monthPattern),
  periodStart: stamp,
  periodEnd: stamp,
  collectedAt: stamp,
  authorization: z.strictObject({ status: z.literal("approved"), reference: ref }),
  measurements: z.array(measurement).max(80),
  outreachReviewApproval: z.strictObject({
    status: z.literal("approved_for_internal_review"), reference: ref, approvedAt: stamp, expiresAt: stamp,
  }).optional(),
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
const nativeKeys = {
  "podcast/turings-torch": ["turing-torch-rss", "turing-torch-r2-feed-present-v1", "partial"],
  "social/jonathan-harris": ["brand-social-retained", "verified-owned-social-destinations-v1", "partial"],
  "newsletter/ai-edge": ["ai-edge-campaign-receipts", "ai-edge-fully-dispatched-campaigns-v1", "partial"],
  "seo/jonathan-harris": ["website-council-owned-search", "owned-search-console-site-provider-month-v1", "complete"],
};
export function brandNativeKey(month) {
  return brandMonthBounds(month) ? "audits/brand-social-council/intelligence/native/" + month + ".json" : null;
}
export function brandNativeApprovalKey(month) {
  return brandMonthBounds(month) ? "audits/brand-social-council/intelligence/approvals/" + month + ".json" : null;
}
function validateNativeApproval(input, month, now) {
  const bounds = brandMonthBounds(month);
  const parsed = nativeApproval.safeParse(input);
  if (!bounds || !parsed.success) return null;
  const a = parsed.data;
  const approved = Date.parse(a.approvedAt), expiry = Date.parse(a.expiresAt);
  return a.month === month && approved >= bounds.start && approved <= now && expiry > now &&
    expiry <= bounds.end + 62 * dayMs && distinct(a.sources, value => value) ? a : null;
}
function validateNativeSnapshot(input, month, now) {
  const bounds = brandMonthBounds(month);
  const parsed = nativeSnapshot.safeParse(input);
  if (!bounds || !parsed.success) return null;
  const value = parsed.data;
  if (value.month !== month || Date.parse(value.observedAt) < bounds.end || Date.parse(value.observedAt) > now ||
      !distinct(value.measurements, measurementKey) ||
      value.approvalReceipts.length !== value.measurements.length ||
      !distinct(value.approvalReceipts, receipt => receipt.measurement)) return null;
  const standingExpiry = new Date(bounds.end);
  standingExpiry.setUTCMonth(standingExpiry.getUTCMonth() + 1);
  for (const receipt of value.approvalReceipts) {
    const approved = Date.parse(receipt.approvedAt), captured = Date.parse(receipt.capturedAt), expiry = Date.parse(receipt.expiresAt);
    if (approved < bounds.start || captured < bounds.end || captured > Date.parse(value.observedAt) ||
        approved > captured || expiry <= captured || expiry > bounds.end + 62 * dayMs ||
        (receipt.authorizationMode === "standing_first_party" &&
          (receipt.measurement === "seo/jonathan-harris" || expiry > standingExpiry.getTime()))) return null;
  }
  return value.measurements.every(row => {
    const rule = nativeKeys[measurementKey(row)];
    return rule && value.approvalReceipts.some(receipt => receipt.measurement === measurementKey(row)) &&
      row.sourceRef === rule[0] + ":" + month && row.comparisonKey === rule[1] && row.coverage === rule[2] &&
      row.methodology === specs[row.source][3] && (row.coverage !== "partial" || row.value > 0);
  }) ? value : null;
}
function collectionSummary(native) {
  if (!native) return { status: "unavailable", observedAt: null };
  const complete = native.measurements.length === Object.keys(nativeKeys).length &&
    native.measurements.every(row => row.coverage === "complete");
  return { status: complete ? "complete" : "partial", observedAt: native.observedAt };
}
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
  if (row.outreachReviewApproval) {
    const a = row.outreachReviewApproval;
    if (a.reference.toLowerCase() === row.authorization.reference.toLowerCase() ||
        Date.parse(a.approvedAt) < Date.parse(row.collectedAt) || Date.parse(a.approvedAt) > +new Date(now) ||
        Date.parse(a.expiresAt) <= Date.parse(a.approvedAt) || Date.parse(a.expiresAt) > bounds.end + 62 * dayMs) return null;
  }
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
  const observed = new Set(catalogue.rows.filter(r => r?.role === "competitor" && r.status === "observed" &&
    r.sampleCapped === false && retainedPodcastPeers.has(r.id)).map(r => r.id));
  if (!observed.size) return null;
  const samples = [];
  for (const [id] of retainedPodcastPeers) {
    const rows = catalogue.rows.filter(row => row?.id === id);
    if (rows.length !== 1 || !observed.has(id)) continue;
    const row = rows[0];
    if (!Number.isSafeInteger(row.episodeCount) || row.episodeCount < 1 || row.episodeCount > 29 ||
        Date.parse(row.windowEnd) !== instant || Date.parse(row.windowStart) !== instant - 90 * dayMs) continue;
    samples.push({ id, episodeCount: row.episodeCount });
  }
  return { date: expectedDay, observedComparableCompetitors: observed.size, eligibleCompetitors: retainedPodcastPeers.size,
    windowDays: 90, status: observed.size === retainedPodcastPeers.size ? "available" : "partial", samples };
}
function report({ current, prior, month, bounds, podcast, earlierPodcast, native, earlierNative, reviewQueue, now }) {
  // Approved, period-matched manual rows remain authoritative where supplied.
  const measured = new Map([...(native?.measurements || []), ...(current?.measurements || [])].map(row => [measurementKey(row), row]));
  const priorMeasured = new Map([...(earlierNative?.measurements || []), ...(prior?.measurements || [])].map(row => [measurementKey(row), row]));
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
  for (const sample of podcast?.samples || []) {
    const earlier = earlierPodcast?.samples?.find(row => row.id === sample.id);
    const previousValue = earlier?.episodeCount ?? null;
    brands.push({
      id: "podcast-index-peer-" + sample.id, label: retainedPodcastPeers.get(sample.id),
      sources: [{ id: "podcast-index-episodes", label: "Podcast Index peer sample", status: "partial",
        metric: "Episodes in a rolling 90-day catalogue sample", unit: "episodes", methodology: "podcast-index-catalogue-sample",
        value: sample.episodeCount, previousValue, delta: previousValue === null ? null : sample.episodeCount - previousValue }],
    });
  }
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
    collection: collectionSummary(native), handoff: summariseReviewQueue(reviewQueue, current, now),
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
  const priorDay = new Date(bounds.start - dayMs).toISOString().slice(0, 10);
  const [input, previous, snapshot, earlierSnapshot, native, earlierNative, reviewQueue] = await Promise.all([
    boundedRead(read, brandInputKey(month), signal),
    boundedRead(read, brandInputKey(bounds.prior), signal),
    boundedRead(read, "audits/podcast-growth/discovery/" + day + ".json", signal),
    boundedRead(read, "audits/podcast-growth/discovery/" + priorDay + ".json", signal),
    boundedRead(read, brandNativeKey(month), signal),
    boundedRead(read, brandNativeKey(bounds.prior), signal),
    readReviewQueue(read, instant, signal),
  ]);
  return report({ current: validateBrandLedger(input, month, now), prior: validateBrandLedger(previous, bounds.prior, now),
    podcast: latestPodcastObservation(snapshot, day), earlierPodcast: latestPodcastObservation(earlierSnapshot, priorDay),
    native: validateNativeSnapshot(native, month, instant),
    earlierNative: validateNativeSnapshot(earlierNative, bounds.prior, instant), reviewQueue, bounds, month, now: instant });
}

// Invoked only from an existing monthly Brand Council run, never from GET.
// Closed-month records are first-observation per trusted independent source.
async function retainNativeEvidence({ month, bounds, now, read, write, publishing, loadSources, approval, elapsed }) {
  const key = brandNativeKey(month);
  let previous;
  try {
    const result = await read({ key, signal: AbortSignal.timeout(2000), maxBytes: 96 * 1024, withEtag: true });
    const native = validateNativeSnapshot(result?.value, month, now);
    if (!native || !result.etag) return;
    previous = { etag: result.etag, native };
  } catch (err) {
    if (err?.name !== "NoSuchKey" && err?.$metadata?.httpStatusCode !== 404) return;
  }
  const measurements = new Map((previous?.native?.measurements || []).map(row => [measurementKey(row), row]));
  if (measurements.size === Object.keys(nativeKeys).length) return;
  const before = measurements.size;
  const missing = approval.sources.filter(source => !measurements.has({
    podcast: "podcast/turings-torch", newsletter: "newsletter/ai-edge", social: "social/jonathan-harris", website: "seo/jonathan-harris",
  }[source]));
  if (!missing.length) return;
  const observedAt = new Date(now).toISOString();
  const approvalReceipts = [...(previous?.native?.approvalReceipts || [])];
  for (const row of await collectNativeBrandMeasurements({ publishing, month, bounds, now, loadSources, approvedSources: missing })) {
    const measurement = measurementKey(row);
    if (measurements.has(measurement)) continue;
    measurements.set(measurement, row);
    approvalReceipts.push({ measurement, reference: approval.reference, approvedAt: approval.approvedAt,
      expiresAt: approval.expiresAt, capturedAt: observedAt,
      ...(approval.authorizationMode ? { authorizationMode: approval.authorizationMode } : {}) });
  }
  if (before === measurements.size) return;
  const payload = { schemaVersion: nativeSchema, month, observedAt, measurements: [...measurements.values()], approvalReceipts };
  if (!validateNativeSnapshot(payload, month, now)) return;
  if (approval.stillAllowed && (!await approval.stillAllowed(now + elapsed()) || now + elapsed() >= Date.parse(approval.expiresAt))) return;
  try { await write({ key, payload, etag: previous?.etag, signal: AbortSignal.timeout(2000) }); } catch {
    // Lost or ambiguous CAS: leave the existing version unchanged and let the
    // report read back the winning receipt. Do not retry over another version.
  }
}

export async function runClosedBrandEvidenceCollection({ month, now = Date.now(), read, write, publishing, retainedPublishing, loadSources,
  nativeEnabled = process.env.BRAND_INTELLIGENCE_NATIVE_COLLECTION_ENABLED === "true",
  handoffEnabled = process.env.BRAND_INTELLIGENCE_OUTREACH_REVIEW_ENABLED === "true", } = {}) {
  const bounds = brandMonthBounds(month);
  if (!bounds || !Number.isFinite(now) || month !== lastClosedBrandMonth(now) || now < bounds.end ||
      typeof read !== "function" || typeof write !== "function") return null;
  const started = performance.now();
  const elapsed = () => Math.ceil(performance.now() - started);
  const runNative = async () => {
    if (!nativeEnabled) return;
    const monthlyKey = brandNativeApprovalKey(month);
    const exact = await readMonthlyNativeApproval(read, monthlyKey);
    const approval = exact.kind === "missing" ? await readStandingNativeApproval({ read, monthlyKey, month, now }) :
      exact.kind === "present" ? validateNativeApproval(exact.value, month, now) : null;
    if (approval) await retainNativeEvidence({
      month, bounds, now, read, write, publishing: approval.authorizationMode ? retainedPublishing : publishing, loadSources, approval, elapsed,
    });
  };
  const runHandoff = async () => {
    if (!handoffEnabled) return;
    const input = validateBrandLedger(await boundedRead(read, brandInputKey(month), AbortSignal.timeout(2000)), month, now);
    await enqueueBrandOpportunityReview({ ledger: input, now, read, write });
  };
  // Retained evidence and review do not block the ordinary Council report.
  await Promise.allSettled([runNative(), runHandoff()]);
  return readBrandIntelligence({ month, now, read });
}

// Authorised Outreach cannot promote or send from this view. A reviewed input
// withdrawn or revised after enqueue cannot remain actionable.
export async function readOutreachBrandReview({ month, now = Date.now(), read }) {
  const bounds = brandMonthBounds(month);
  if (!bounds || !Number.isFinite(now) || now < bounds.end) return null;
  const signal = AbortSignal.timeout(2000);
  const [input, queueRaw] = await Promise.all([
    boundedRead(read, brandInputKey(month), signal), boundedRead(read, BRAND_REVIEW_QUEUE_KEY, signal),
  ]);
  const current = validateBrandLedger(input, month, now);
  const queue = validateReviewQueue(queueRaw, now);
  return { month, handoff: summariseReviewQueue(queue, current, now), reviewOnly: true, dispatchEnabled: false,
    candidates: actionableReviewRows(queue, current, now) };
}
