import crypto from "node:crypto";
import { getObjectAsBufferWithMetadata, putPrivateJson } from "../shared/utils/r2-client.js";
import { getPost, hasZernioApiKey } from "../zernio/utils/zernioClient.js";
import { getPostStatus, hasBlotatoApiKey, listPublishedPosts } from "../blotato/utils/blotatoClient.js";
import { addDays, zonedDateString } from "../zernio/utils/date.js";
import { evaluatePublishingSlots, loadPublishingEvidence, projectOperationCoverage,
  projectPublishingSlots, publicationTimestamp } from "../../audits/utils/brandSocialPublishingEvidence.js";

const MAX_CALLS = 48;
const MAX_ELAPSED_MS = 45_000;
const REFRESH_INTERVAL_MS = 10 * 60_000;
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === "string" && value.length > 0 && value.length < 512;
const missing = error => error?.$metadata?.httpStatusCode === 404 || ["NoSuchKey", "NotFound"].includes(error?.name || error?.code);
const conflict = error => [409, 412].includes(error?.$metadata?.httpStatusCode) || ["PreconditionFailed", "ConditionalRequestConflict"].includes(error?.name);

export function publishingPeriod(value = {}, now = new Date()) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("A valid reporting period is required"), { statusCode: 400 });
  }
  const today = zonedDateString(now, "Europe/London");
  const period = { fromDate: value.fromDate || addDays(today, -6), toDate: value.toDate || today };
  const days = (Date.parse(period.toDate) - Date.parse(period.fromDate)) / 86400000;
  if (!Object.values(period).every(day => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
      Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day) ||
      !Number.isInteger(days) || days < 0 || days > 45) throw Object.assign(new Error("A valid reporting period of at most 46 dates is required"), { statusCode: 400 });
  return period;
}

const reportKey = period => `state/social-publishing-outcomes/${period.fromDate}_${period.toDate}.json`;
export const publishingOutcomeStore = {
  async read(key) {
    try {
      const result = await getObjectAsBufferWithMetadata("metasystem", key, { maxBytes: 16 * 1024 * 1024 });
      if (!result.eTag) throw new Error("Publishing outcomes require a conditional-write version");
      return { value: JSON.parse(result.buffer.toString("utf8")), etag: result.eTag };
    } catch (error) { if (missing(error)) return null; throw error; }
  },
  async write(key, value, etag) {
    try {
      await putPrivateJson("metasystem", key, value, etag ? { ifMatch: etag } : { ifNoneMatch: "*" });
      return true;
    } catch (error) { if (conflict(error)) return false; throw error; }
  },
};

function checkedReport(value, period) {
  const report = value?.report;
  if (!report) return null;
  if (report.schemaVersion !== "social-publishing-outcomes/v1" || report.period?.fromDate !== period.fromDate || report.period?.toDate !== period.toDate ||
      !Array.isArray(report.slots) || report.slots.length > 2000) throw new Error("Publishing outcome snapshot identity mismatch");
  return report;
}

function project(report, now) {
  const evidenceAt = report.providerObservation?.observedAt || report.observedAt;
  const ageMs = publicationTimestamp(evidenceAt) ? Math.max(0, now.getTime() - Date.parse(evidenceAt)) : null;
  const slots = projectPublishingSlots(report.slots, now, evidenceAt);
  return { ...report, observedAt: now.toISOString(), publishingSlo: evaluatePublishingSlots(slots, now),
    slots, operationWindows: projectOperationCoverage(report.operationWindows, now),
    evidence: { observedAt: evidenceAt || null, ageMs, status: ageMs === null ? "unavailable" : ageMs > 24 * 3600000 ? "stale" : "current",
      provenance: "original-operation-and-job-identities; exact-provider-publication-readback",
      historicalConfiguration: "current-plan-reconciliation; retained original slot deadlines survive refresh" } };
}

// GET never writes, refreshes providers, renders, publishes or changes operation
// receipts. No latest pointer is consulted for a requested historical interval.
export async function readPublishingOutcomes(input, { now = new Date(), store = publishingOutcomeStore, load = loadPublishingEvidence } = {}) {
  const period = publishingPeriod(input, now);
  const prior = await store.read(reportKey(period));
  const report = checkedReport(prior?.value, period) || await load({ period }, undefined, { now });
  return project(report, now);
}

function exactTargets(record, candidate, slot, observedAt) {
  const post = record?.post || record?.data?.post || record;
  if ((post?._id || post?.id || post?.postId) !== candidate.id) return [];
  const receipts = [];
  for (const row of list(post.platforms)) {
    const id = typeof row.accountId === "object" ? row.accountId?._id || row.accountId?.id : row.accountId;
    if (!candidate.targets?.some(target => target.platform === row.platform && target.accountId === id) ||
        row.status !== "published" || !text(row.platformPostId) || !publicationTimestamp(row.publishedAt) || Date.parse(row.publishedAt) > Date.parse(observedAt)) continue;
    receipts.push({ slotKey: slot.key, destination: `${row.platform}:${id}`, status: "published", postId: row.platformPostId,
      publishedAt: row.publishedAt, provider: "zernio", providerId: candidate.id, observedAt,
      provenance: "GET /posts/{originalPostId}:platforms[].publishedAt" });
  }
  return receipts;
}

export async function collectPublicationReadback(slots, { now = new Date(), clock = Date.now,
  zernioEnabled = hasZernioApiKey(), blotatoEnabled = hasBlotatoApiKey(), zernioGet = getPost,
  blotatoGet = getPostStatus, blotatoList = listPublishedPosts } = {}) {
  const started = clock();
  const observedAt = now.toISOString();
  const deadline = started + MAX_ELAPSED_MS;
  const observations = [];
  const limitations = [];
  let calls = 0;
  const cache = new Map();
  const call = async (identity, request) => {
    if (cache.has(identity)) return cache.get(identity);
    if (calls >= MAX_CALLS || clock() >= deadline) throw new Error("bounded-provider-readback-exhausted");
    calls++;
    const remaining = Math.max(1, deadline - clock());
    const options = { maxAttempts: 1, timeoutMs: Math.min(5000, remaining), signal: AbortSignal.timeout(remaining) };
    const result = request(options);
    cache.set(identity, result);
    return result;
  };
  let published = null;
  async function publishedPosts() {
    if (published) return published;
    published = [];
    for (let page = 0; page < 4; page++) {
      const result = await call(`blotato-list:${page}`, options => blotatoList({ offset: page * 100, limit: 100 }, undefined, options));
      published.push(...list(result?.items));
      if (list(result?.items).length < 100 || (Number.isFinite(result?.count) && published.length >= result.count)) break;
      if (page === 3) limitations.push("Blotato published history exceeded four pages; unmatched publication timestamps remain unverified.");
    }
    return published;
  }
  for (const slot of slots) {
    if (!publicationTimestamp(slot.scheduledAt) || Date.parse(slot.scheduledAt) > now.getTime() || slot.required === false) continue;
    for (const candidate of list(slot.providerIds)) {
      const complete = (candidate.provider === "blotato" ? [candidate.destination] : list(candidate.targets).map(row => `${row.platform}:${row.accountId}`))
        .every(destination => list(slot.receipts).some(row => row.destination === destination && row.status === "published" &&
          (row.providerId || row.providerPostId) === candidate.id && publicationTimestamp(row.publishedAt) && Date.parse(row.publishedAt) <= now.getTime()));
      if (complete) continue;
      if ((candidate.provider === "zernio" && !zernioEnabled) || (candidate.provider === "blotato" && !blotatoEnabled)) {
        limitations.push(`${candidate.provider}: existing provider credential unavailable; publication remains unverified.`); continue;
      }
      try {
        if (candidate.provider === "zernio") {
          const response = await call(`zernio:${candidate.id}`, options => zernioGet(candidate.id, undefined, options));
          observations.push(...exactTargets(response, candidate, slot, observedAt));
        } else if (candidate.provider === "blotato") {
          const status = await call(`blotato:${candidate.id}`, options => blotatoGet(candidate.id, undefined, options));
          if (status?.postSubmissionId !== candidate.id || status.status !== "published" || !/^https:\/\//.test(status.publicUrl || "")) continue;
          // Exact returned URL + platform links the original submission to the
          // provider's published record; text/schedule similarity never does.
          const matches = (await publishedPosts()).filter(row => row.postUrl === status.publicUrl && row.platform === candidate.platform &&
            text(row.id) && publicationTimestamp(row.createdAt) && Date.parse(row.createdAt) <= now.getTime());
          if (matches.length !== 1) { limitations.push("Blotato publication URL lacks one exact published-record timestamp."); continue; }
          const row = matches[0];
          observations.push({ slotKey: slot.key, destination: candidate.destination, status: "published", postId: row.id, publishedAt: row.createdAt,
            provider: "blotato", providerId: candidate.id, observedAt, provenance: "GET original submission + exact /published-posts URL/platform" });
        }
      } catch {
        limitations.push(`${candidate.provider}: provider readback unavailable or bounded allowance exhausted; original identity retained.`);
      }
    }
  }
  return { observedAt, observations, calls, maxCalls: MAX_CALLS, maxElapsedMs: MAX_ELAPSED_MS, elapsedMs: clock() - started,
    limitations: [...new Set(limitations)] };
}

export async function refreshPublishingOutcomes(input, { now = new Date(), store = publishingOutcomeStore,
  load = loadPublishingEvidence, collect = collectPublicationReadback } = {}) {
  const period = publishingPeriod(input, now);
  const key = reportKey(period);
  const prior = await store.read(key);
  const previous = checkedReport(prior?.value, period);
  const claimedAt = Date.parse(prior?.value?.claimedAt || "");
  if (Number.isFinite(claimedAt) && now.getTime() - claimedAt < REFRESH_INTERVAL_MS) {
    return { started: false, reason: "bounded-refresh-cooldown", report: previous ? project(previous, now) : null };
  }
  const owner = crypto.randomUUID();
  if (!await store.write(key, { ...prior?.value, owner, claimedAt: now.toISOString(), state: "refreshing" }, prior?.etag)) {
    return { started: false, reason: "refresh-already-claimed" };
  }
  const report = await load({ period }, undefined, { now });
  const oldSlots = new Map(list(previous?.slots).map(slot => [slot.key, slot]));
  for (const slot of report.slots) {
    const old = oldSlots.get(slot.key);
    if (!old) continue;
    const receiptIdentity = row => JSON.stringify([row.destination, row.postId, row.publishedAt, row.providerId || row.providerPostId]);
    const invalidOriginals = new Map(list(old.receipts).filter(row => row.evidenceLimitation === "invalid-publication-time-at-observation")
      .map(row => [receiptIdentity(row), row]));
    slot.receipts = list(slot.receipts).map(row => {
      const invalid = invalidOriginals.get(receiptIdentity(row));
      // Rereading unchanged original bytes is not a new provider observation.
      // A later real provider read below can supply a separately timed receipt.
      return invalid ? { ...row, status: "unverified", observedAt: invalid.observedAt,
        evidenceLimitation: invalid.evidenceLimitation } : row;
    });
    slot.scheduledAt = old.scheduledAt; // Replanning/rescheduling cannot move the original deadline.
    const destinations = [...new Set([...old.destinations, ...slot.destinations])];
    slot.destinations = destinations.filter(destination => !destination.endsWith(":unverified-account") || !destinations.some(value =>
      value.startsWith(destination.split(":")[0] + ":") && !value.endsWith(":unverified-account")));
    const candidates = new Map();
    for (const candidate of [...old.providerIds, ...slot.providerIds]) {
      const id = `${candidate.provider}:${candidate.id}:${candidate.destination || ""}`;
      const previousTargets = list(candidates.get(id)?.targets);
      const targets = [...new Map([...previousTargets, ...list(candidate.targets)].map(target => [`${target.platform}:${target.accountId}`, target])).values()];
      candidates.set(id, { ...candidate, ...(targets.length ? { targets } : {}) });
    }
    slot.providerIds = [...candidates.values()];
    slot.receipts.push(...list(old.receipts));
  }
  for (const [key, slot] of oldSlots) if (!report.slots.some(current => current.key === key)) report.slots.push(slot);
  const readback = await collect(report.slots, { now });
  for (const row of readback.observations) report.slots.find(slot => slot.key === row.slotKey)?.receipts.push(row);
  report.providerObservation = { ...readback, observations: undefined };
  report.limitations = [...new Set([...list(report.limitations), ...readback.limitations])];
  const complete = project(report, now);
  const current = await store.read(key);
  if (current?.value.owner !== owner) throw new Error("Publishing refresh ownership changed");
  const archiveKey = key.replace(/\.json$/, `/${now.toISOString().replaceAll(":", "-")}-${owner}.json`);
  if (!await store.write(archiveKey, { report: complete }, null)) throw new Error("Publishing evidence archive conflict");
  if (!await store.write(key, { owner, claimedAt: now.toISOString(), state: "observed", archiveKey, report: complete }, current.etag)) {
    throw new Error("Publishing evidence projection changed concurrently");
  }
  return { started: true, report: complete, evidenceKey: archiveKey };
}
