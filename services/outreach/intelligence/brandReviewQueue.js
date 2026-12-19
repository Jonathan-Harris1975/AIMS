import { createHash } from "node:crypto";
import { z } from "zod";

export const BRAND_REVIEW_QUEUE_KEY = "audits/brand-social-council/intelligence/outreach-review-queue-v1.json";
const schemaVersion = "brand-outreach-review-queue/v1";
const maxEntries = 180;
const perMonthLimit = 24;
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$/);
const count = n => Number.isSafeInteger(n) && n >= 0;
const stamp = z.iso.datetime();
const month = z.string().regex(/^(20[0-9]{2})-(0[1-9]|1[0-2])$/);
const entry = z.strictObject({
  id: z.string().regex(/^brand-review-[a-f0-9]{40}$/),
  opportunityRef: key,
  approvalFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  brand: z.enum(["jonathan-harris", "turings-torch", "ai-edge", "ebook-portfolio"]),
  month,
  kind: z.enum(["editorial", "earned_backlink"]),
  sourceEvidence: key,
  corroboration: key,
  disposition: z.literal("pending_review"),
  queuedAt: stamp,
});
const schema = z.strictObject({
  schemaVersion: z.literal(schemaVersion),
  observedAt: stamp,
  entries: z.array(entry).max(maxEntries),
});
const digest = (kind, evidence) => "brand-review-" + createHash("sha256").update(kind + "\u001f" + evidence.toLowerCase()).digest("hex").slice(0, 40);
const approvalFingerprint = a => createHash("sha256").update(JSON.stringify([a.reference, a.approvedAt, a.expiresAt])).digest("hex");
const endOfMonth = value => {
  const [y, m] = value.split("-").map(Number);
  return Date.UTC(y, m, 1);
};
const emptySummary = () => ({ status: "unavailable", pendingReview: null, alreadyQueued: null, held: null, observedAt: null });
const readOptions = (signal, withEtag) => ({ key: BRAND_REVIEW_QUEUE_KEY, maxBytes: 96 * 1024, signal, withEtag });

export function validateReviewQueue(value, now) {
  const result = schema.safeParse(value);
  if (!result.success || !Number.isFinite(now) || Date.parse(result.data.observedAt) > now) return null;
  const parsed = result.data;
  const seen = new Set();
  const byMonth = new Map();
  for (const e of parsed.entries) {
    if (e.id !== digest(e.kind, e.sourceEvidence) || seen.has(e.id) ||
        e.sourceEvidence.toLowerCase() === e.corroboration.toLowerCase() ||
        Date.parse(e.queuedAt) > Date.parse(parsed.observedAt) ||
        Date.parse(e.queuedAt) < endOfMonth(e.month)) return null;
    seen.add(e.id);
    byMonth.set(e.month, (byMonth.get(e.month) || 0) + 1);
    if (byMonth.get(e.month) > perMonthLimit) return null;
  }
  return parsed;
}

function authorisedForReview(ledger, now) {
  const a = ledger?.outreachReviewApproval;
  return ledger?.authorization?.status === "approved" && a?.status === "approved_for_internal_review" &&
    Number.isFinite(now) && Date.parse(a.approvedAt) <= now && Date.parse(a.expiresAt) > now;
}
function candidateRows(ledger, now) {
  // This is a separately bounded review inbox, not a campaign, contact store,
  // dispatch outbox or approval to contact. Consume only the approved ledger
  // from the Brand Council validator, never a body supplied to an HTTP route.
  if (!authorisedForReview(ledger, now) || !Array.isArray(ledger.opportunities?.rows)) return [];
  const unique = new Map();
  const conflicting = new Set();
  for (const r of ledger.opportunities.rows) {
    if (r.eligibility !== "eligible_for_review" || r.status !== "observed" || !r.corroboration ||
        r.sourceEvidence.toLowerCase() === r.corroboration.toLowerCase()) continue;
    const id = digest(r.kind, r.sourceEvidence);
    if (unique.has(id)) conflicting.add(id);
    unique.set(id, { id, kind: r.kind, brand: r.brand, sourceEvidence: r.sourceEvidence,
      corroboration: r.corroboration, month: ledger.month, opportunityRef: r.id,
      approvalFingerprint: approvalFingerprint(ledger.outreachReviewApproval) });
  }
  return [...unique.values()].filter(r => !conflicting.has(r.id)).sort((a, b) => a.id.localeCompare(b.id));
}

function sameEvidence(a, b) {
  return a.id === b.id && a.kind === b.kind && a.brand === b.brand && a.sourceEvidence === b.sourceEvidence && a.corroboration === b.corroboration;
}

export function summariseReviewQueue(queue, ledger, now) {
  if (!queue || !ledger?.opportunities || !authorisedForReview(ledger, now) ||
      Date.parse(queue.observedAt) < Date.parse(ledger.outreachReviewApproval.approvedAt)) return emptySummary();
  let pendingReview = 0, alreadyQueued = 0;
  const entries = new Map(queue.entries.map(r => [r.id, r]));
  const eligible = candidateRows(ledger, now);
  for (const candidate of eligible) {
    const existing = entries.get(candidate.id);
    if (!existing || !sameEvidence(existing, candidate)) continue;
    if (existing.month === ledger.month && existing.opportunityRef === candidate.opportunityRef &&
        existing.approvalFingerprint === candidate.approvalFingerprint) pendingReview += 1;
    else if (existing.month !== ledger.month) alreadyQueued += 1;
  }
  const held = ledger.opportunities.rows.length - pendingReview - alreadyQueued;
  const scopeComplete = ledger.opportunities.coverage === "complete";
  if (![pendingReview, alreadyQueued, held].every(count)) return emptySummary();
  return { status: scopeComplete ? "complete" : "partial", observedAt: queue.observedAt,
    pendingReview: pendingReview || (scopeComplete ? 0 : null),
    alreadyQueued: alreadyQueued || (scopeComplete ? 0 : null), held: held || (scopeComplete ? 0 : null) };
}

export function actionableReviewRows(queue, ledger, now) {
  if (!queue || !ledger?.opportunities || !authorisedForReview(ledger, now) ||
      Date.parse(queue.observedAt) < Date.parse(ledger.outreachReviewApproval.approvedAt)) return [];
  const current = new Map(candidateRows(ledger, now).map(candidate => [candidate.id, candidate]));
  return queue.entries.filter(item => item.month === ledger.month && current.has(item.id) &&
    current.get(item.id).opportunityRef === item.opportunityRef &&
    current.get(item.id).approvalFingerprint === item.approvalFingerprint && sameEvidence(item, current.get(item.id)))
    .map(({ approvalFingerprint: _approvalFingerprint, ...candidate }) => candidate);
}

export async function readReviewQueue(read, now, signal = AbortSignal.timeout(2000)) {
  try { return validateReviewQueue(await read(readOptions(signal, false)), now); } catch { return null; }
}

async function loadVersion(read, signal, now) {
  try {
    const result = await read(readOptions(signal, true));
    const queue = validateReviewQueue(result?.value, now);
    if (queue && typeof result.etag === "string" && result.etag) return { queue, etag: result.etag };
  } catch (err) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return { queue: null, etag: null };
  }
  return null;
}

export async function enqueueBrandOpportunityReview({ ledger, now, read, write }) {
  if (!ledger?.opportunities || !authorisedForReview(ledger, now)) return emptySummary();
  const current = await loadVersion(read, AbortSignal.timeout(2000), now);
  if (!current) return emptySummary();
  const existing = current.queue?.entries || [];
  const items = candidateRows(ledger, now);
  const seen = new Set(existing.map(item => item.id));
  const available = Math.max(0, Math.min(maxEntries - existing.length,
    perMonthLimit - existing.filter(r => r.month === ledger.month).length));
  const observedAt = new Date(now).toISOString();
  const additions = items.filter(c => !seen.has(c.id)).slice(0, available)
    .map(item => ({ ...item, disposition: "pending_review", queuedAt: observedAt }));
  if (current.queue && !additions.length && Date.parse(current.queue.observedAt) >= Date.parse(ledger.outreachReviewApproval.approvedAt))
    return summariseReviewQueue(current.queue, ledger, now);
  const next = { schemaVersion, observedAt, entries: [...existing, ...additions] };
  if (Buffer.byteLength(JSON.stringify(next)) > 96 * 1024 || !validateReviewQueue(next, now))
    return summariseReviewQueue(current.queue, ledger, now);
  try {
    await write({ key: BRAND_REVIEW_QUEUE_KEY, payload: next, etag: current.etag, signal: AbortSignal.timeout(2000) });
  } catch {
    // A timeout may have committed. Don't overwrite a competing/default version.
    return summariseReviewQueue(await readReviewQueue(read, now), ledger, now);
  }
  return summariseReviewQueue(await readReviewQueue(read, now), ledger, now);
}
