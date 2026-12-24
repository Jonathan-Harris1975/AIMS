import { normaliseDescription, currentKdpPrice } from './metadataValues.js';
import { createHash } from 'node:crypto';
import { getObjectAsText, putPrivateJson, listObjects } from '../shared/utils/r2-client.js';
import { claimDurableLease, releaseDurableLease } from '../shared/utils/durableLease.js';
import { syncBookMetadata, syncKindleOptimisationMetadata } from './engine/kdpMetadata.ts';
import { publishBook } from './engine/kdpPublish.ts';
import { KdpGuardedMetadataPreflightError } from './engine/kdpMetadataUpdate.ts';
import { auditPublicCatalogue } from './publicListingAudit.js';
import { getKdpEbookById, updateKdpEbookMetadata } from './catalogue.js';
import { inWeeklyWindow } from './weeklyResearch.js';
import { triggerRebuild } from './pageCountSync.js';
import { purgeCloudflareCache } from '../cloudflare-purge/utils/purgeCloudflareCache.js';
import { parseKdpPriceMinorUnits, validateKdpPriceChanges } from './engine/kdpPriceRules.ts';

function submissionDelayMs() {
  const minutes = Number(process.env.KDP_UPDATE_DELAY_MINUTES || 5);
  if (!Number.isFinite(minutes) || minutes < 5 || minutes > 180) throw new Error('Invalid KDP_UPDATE_DELAY_MINUTES');
  return minutes * 60000;
}

const PREFIX = 'research/updates/';
const norm = normaliseDescription;
const KDP_SUBMITTED_UPDATE_STATES = new Set(['live - updates in review', 'live - updates publishing']);
const SLOW_VERIFICATION_MS = 4 * 3600000;
const EARLY_ACK_READ_DELAY_MS = 15 * 60000;
const mixedChanges = (intent) => Object.keys(intent.details).length > 0 && Object.keys(intent.prices).length > 0;

function keywordSlots(values, requireAll = false) {
  if (!Array.isArray(values) || values.length > 7 || (requireAll && values.length !== 7) ||
      values.some((value) => typeof value !== 'string')) return null;
  return Array.from({ length: 7 }, (_, index) => (values[index] || '').trim().normalize('NFKC').toLowerCase());
}

function sameSlots(actual, expected) {
  return Boolean(actual && expected && actual.every((value, index) => value === expected[index]));
}

function keywordEvidenceDigest(values) {
  const slots = keywordSlots(values);
  return slots ? createHash('sha256').update(JSON.stringify(slots)).digest('hex') : null;
}

function exactAcknowledgement(intent, now) {
  const evidence = intent.submissionAcknowledgement;
  const at = Date.parse(evidence?.observedAt);
  const started = Date.parse(intent.submissionStartedAt);
  return evidence?.source === 'signed_in_bookshelf_update' && KDP_SUBMITTED_UPDATE_STATES.has(evidence.status) &&
    evidence.titleId === intent.titleId && evidence.asin === intent.asin && evidence.changeId === intent.changeId &&
    evidence.format === 'kindle' && evidence.version === 1 && Boolean(evidence.keywordSlotsDigest) &&
    evidence.keywordSlotsDigest === keywordEvidenceDigest(intent.details?.keywords) &&
    Number.isFinite(started) && Number.isFinite(at) && at >= started && at <= +now;
}

// Capture only an exact, attributable provider transition. A click or a
// matching live/draft form alone is never acceptance.
function eligibleForEarlyKeywordRead(intent, at) {
  const started = Date.parse(intent.submissionStartedAt);
  const age = +at - started;
  const previous = keywordSlots(intent.previousKdp?.verifiedKeywordSlots, true);
  const expected = keywordSlots(intent.details?.keywords);
  return intent.status === 'submitted' && intent.submission?.published === true && !intent.submission.errors?.length &&
    Boolean(intent.changeId && previous && expected) && !sameSlots(previous, expected) &&
    age >= 0 && age < SLOW_VERIFICATION_MS && !exactAcknowledgement(intent, at);
}

function observeKeywordAcknowledgement(intent, current, at) {
  const expected = keywordSlots(intent.details?.keywords);
  const previous = keywordSlots(intent.previousKdp?.verifiedKeywordSlots, true);
  const observed = keywordSlots(current?.kindleKeywordSlots, true);
  if (!expected || !previous || sameSlots(previous, expected) || !sameSlots(observed, expected) ||
      current.titleId !== intent.titleId || current.asin !== intent.asin || current.format !== 'kindle' ||
      !KDP_SUBMITTED_UPDATE_STATES.has(current.bookshelfUpdateStatus) ||
      !intent.submission?.published || intent.submission.errors?.length || !intent.changeId ||
      (intent.details.description && norm(current.description) !== norm(intent.details.description))) return null;
  return { version: 1, keywordSlotsDigest: keywordEvidenceDigest(intent.details.keywords),
    source: 'signed_in_bookshelf_update', status: current.bookshelfUpdateStatus,
    observedAt: at.toISOString(), titleId: intent.titleId, asin: intent.asin, format: 'kindle', changeId: intent.changeId };
}

// Keep only content-free, field-specific evidence. Provider messages, private
// metadata and unknown labels must not leak into operation receipts.
function metadataObservation(intent, current, at, error) {
  const identity = Boolean(current && current.titleId === intent.titleId &&
    current.asin === intent.asin && current.format === 'kindle');
  const expected = keywordSlots(intent.details?.keywords);
  const observed = identity ? keywordSlots(current.kindleKeywordSlots, true) : null;
  const transition = identity && KDP_SUBMITTED_UPDATE_STATES.has(current.bookshelfUpdateStatus);
  return {
    observedAt: at.toISOString(),
    identity: identity ? 'matched' : 'unverified',
    state: !identity ? 'unavailable' : transition ? 'update_in_review_or_publishing' :
      /^live$/i.test(current.publishingStatus || '') ? 'live' : current.publishingStatus ? 'other' : 'unavailable',
    ...(intent.details?.description ? { description: !identity ? 'unavailable' :
      norm(current.description) === norm(intent.details.description) ? 'matched' : 'mismatch' } : {}),
    ...(intent.details?.keywords ? { keywords: !expected || !observed ? 'unavailable' :
      sameSlots(observed, expected) ? 'matched' : 'mismatch' } : {}),
    ...(error ? { errorCode: String(error?.code || error?.name || 'unknown')
      .replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) } : {}),
  };
}

const missing = (error) => error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404;
const read = async (key) => { try { return JSON.parse(await getObjectAsText('kdp', key)); } catch (e) { if (missing(e)) return null; throw e; } };
const write = (key, value) => putPrivateJson('kdp', key, value);

export async function queueOptimisation(week, book, proposal, { load = read, save = write } = {}) {
  if (proposal?.status !== 'approved') return { status: 'no_approved_change' };
  const proposedPrices = Object.fromEntries(Object.entries(proposal.prices || {}).filter(([market, p]) => ['US', 'UK'].includes(market) && p.status === 'proposed' && p.priceMinor !== p.previousMinor)
    .map(([m, p]) => [m === 'US' ? 'USD' : 'GBP', (p.priceMinor / 100).toFixed(2)]));
  const details = { ...(proposal.description ? { description: proposal.description } : {}), ...(proposal.keywords?.length ? { keywords: proposal.keywords } : {}) };
  if (!Object.keys(details).length && !Object.keys(proposedPrices).length) return { status: 'unchanged' };
  // New research proposals must never send a combined or unguarded pricing
  // write through the metadata wizard. Retain discretionary price proposals
  // separately for an exact guarded marketplace path; the independent royalty
  // floor worker is unchanged and continues its approved corrections.
  const hasMetadata = Object.keys(details).length > 0;
  const hasPrices = Object.keys(proposedPrices).length > 0;
  const prices = hasMetadata ? {} : proposedPrices;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || !Number.isSafeInteger(book.ebookId) || !/^B0[A-Z0-9]{8}$/.test(book.asin) || !proposal.titleId) throw new TypeError('Invalid update identity');
  const key = `${PREFIX}${week}/${book.ebookId}.json`;
  const existing = await load(key);
  if (existing) return { status: existing.status, key };
  const intent = { version: 1, week, ebookId: book.ebookId, asin: book.asin, slug: book.slug, titleId: proposal.titleId, status: hasMetadata ? 'prepared' : 'needs_attention',
    ...(hasPrices ? { priceDeferralReason: 'exact_discretionary_pricing_path_unverified',
      ...(hasMetadata ? { deferredPrices: proposedPrices } : { reason: 'exact_discretionary_pricing_path_unverified' }) } : {}),
    previous: { description: book.description, keywords: book.keywords }, details, prices,
    proposal, createdAt: new Date().toISOString() };
  intent.changeId = createHash('sha256').update(JSON.stringify({ asin: intent.asin, details, prices })).digest('hex');
  await save(key, intent);
  return { status: intent.status, key, ...(hasPrices ? { deferredPricing: true, priceDeferralReason: intent.priceDeferralReason } : {}) };
}

/** Submission uncertainty is never automatically replayed. Verification runs independently of submission windows. */
export async function processOptimisation(key, intent, {
  now = () => new Date(), save = write, load = read, readBook = getKdpEbookById, sync,
  syncMetadata = syncKindleOptimisationMetadata, syncPrices = syncBookMetadata, publish = publishBook,
  audit = auditPublicCatalogue, updateCatalogue = updateKdpEbookMetadata, rebuild = triggerRebuild,
  purge = purgeCloudflareCache, verifyWebsite = websiteMatchesOptimisation,
} = {}) {
  if (intent.details?.keywords && ['complete', 'publication_verified', 'catalogue_updated', 'website_pending'].includes(intent.status) &&
      !exactAcknowledgement(intent, now())) return { status: 'legacy_keyword_evidence_unverified' };
  if (['complete', 'conflict', 'expired', 'needs_attention'].includes(intent.status)) {
    return { status: intent.status, ...(intent.reason ? { reason: intent.reason } : {}) };
  }
  const hasMetadata = Object.keys(intent.details).length > 0;
  const hasPrices = Object.keys(intent.prices).length > 0;
  const metadataOnly = hasMetadata && !hasPrices;
  const mixed = mixedChanges(intent);
  const refresh = sync || ((metadataOnly || intent.details.keywords) ? syncMetadata : syncPrices);
  const persist = async () => { intent.updatedAt = now().toISOString(); await save(key, intent); };
  const book = await readBook(intent.ebookId);
  if (book.asin.toUpperCase() !== intent.asin) { intent.status = 'conflict'; await persist(); return { status: intent.status }; }
  if (intent.status === 'prepared') {
    if (!mixed && !inWeeklyWindow(now(), 'update')) return { status: 'outside_window' };
    if (+now() - Date.parse(intent.createdAt) > 48 * 3600000) { intent.status = 'expired'; await persist(); return { status: intent.status }; }
    if (mixed) {
      // The existing provider workflow cannot safely submit two independently
      // authorised changes as one. Retain both requests without clicking Save or Publish.
      intent.status = 'needs_attention'; intent.reason = 'mixed_metadata_pricing_requires_separate_intents';
      await persist();
      return { status: intent.status, reason: intent.reason };
    }
    let current;
    try { current = await refresh(intent.titleId, 'kindle', intent.asin); }
    catch (error) {
      // A failure reading the signed-in page precedes all KDP side effects.
      // Retain a bounded retry and expose the cause to MAST; never mark this
      // as a successful no-op or silently consume an approved proposal.
      const errorCode = String(error?.code || error?.name || 'unknown')
        .replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
      intent.preflight = { status: 'signed_in_refresh_failed', errorCode, at: now().toISOString() };
      intent.nextAttemptAt = new Date(+now() + 4 * 3600000).toISOString();
      await persist();
      return { status: 'preflight_failed', errorCode };
    }
    if (current.asin !== intent.asin || current.titleId !== intent.titleId || current.format !== 'kindle') {
      intent.nextAttemptAt = new Date(+now() + 4 * 3600000).toISOString(); await persist(); return { status: 'identity_unverified' };
    }
    if (!/^live$/i.test(current.publishingStatus || '') || KDP_SUBMITTED_UPDATE_STATES.has(current.bookshelfUpdateStatus)) {
      intent.nextAttemptAt = new Date(+now() + 4 * 3600000).toISOString(); await persist(); return { status: 'waiting_for_live_status' };
    }
    const expectedKeywords = keywordSlots(intent.details.keywords);
    const observedKeywords = keywordSlots(current.kindleKeywordSlots, true);
    if (metadataOnly && intent.details.keywords && (!expectedKeywords || !observedKeywords)) {
      intent.nextAttemptAt = new Date(+now() + 4 * 3600000).toISOString(); await persist();
      return { status: 'keyword_slots_unverified' };
    }
    const basis = intent.proposal?.basis;
    if (basis && ((intent.details.description && norm(current.description) !== norm(basis.description)) ||
        (intent.details.keywords && JSON.stringify(current.keywords) !== JSON.stringify(basis.keywords)))) {
      intent.status = 'conflict'; intent.reason = 'kdp_changed_since_research'; await persist(); return { status: 'conflict' };
    }
    // A genuine metadata change must be based on a different provider value.
    // An already-matching field is not evidence of publication and must not
    // force an impossible keyword acknowledgement for a description change.
    // Only reduce a prepared, research-bound metadata intent; never rewrite
    // an attempted submission or treat stale D1 as verified.
    if (metadataOnly && basis) {
      const unchanged = [];
      if (intent.details.description && norm(current.description) === norm(intent.details.description)) unchanged.push('description');
      if (intent.details.keywords && sameSlots(observedKeywords, expectedKeywords)) unchanged.push('keywords');
      if (unchanged.some(field => field === 'description'
        ? norm(book.description) !== norm(intent.details.description)
        : !sameSlots(keywordSlots(book.keywords), expectedKeywords))) {
        intent.status = 'conflict'; intent.reason = 'already_matching_provider_field_catalogue_unverified';
        await persist(); return { status: intent.status, reason: intent.reason };
      }
      if (unchanged.length) {
        intent.noChangeFields = unchanged;
        intent.originalChangeId = intent.changeId;
        for (const field of unchanged) delete intent.details[field];
        intent.changeId = createHash('sha256').update(JSON.stringify({ asin: intent.asin, details: intent.details, prices: intent.prices })).digest('hex');
        if (!Object.keys(intent.details).length) {
          intent.status = 'expired'; intent.reason = 'provider_and_catalogue_already_match';
          await persist(); return { status: intent.status, reason: intent.reason };
        }
        await persist();
      }
    }
    for (const [currency, value] of Object.entries(intent.prices)) {
      const observed = currentKdpPrice(current, currency);
      const before = parseKdpPriceMinorUnits(observed || '');
      const after = parseKdpPriceMinorUnits(value);
      if (before === null || before <= 0 || after === null || Math.abs(after - before) / before > 0.25) {
        intent.status = 'conflict'; intent.reason = 'price_changed_since_research'; await persist(); return { status: 'conflict' };
      }
    }
    // A queued price may predate a royalty-policy change. Revalidate against
    // fresh signed-in file size and royalty plan before marking submission begun.
    if (Object.keys(intent.prices).length) {
      const errors = validateKdpPriceChanges('kindle', { prices: intent.prices }, current.royaltyPlan, current.fileSizeKb);
      if (errors.length) {
        intent.status = 'conflict'; intent.reason = 'royalty_floor_invalid'; intent.pricePolicyErrors = errors;
        await persist(); return { status: 'conflict' };
      }
    }
    const history = await load(`research/history/${intent.ebookId}.json`);
    if (Object.keys(intent.prices).length && history?.priceVerifiedAt && +now() - Date.parse(history.priceVerifiedAt) < 28 * 86400000) {
      intent.deferredPrices = intent.prices; intent.prices = {};
      if (!Object.keys(intent.details).length) { intent.status = 'expired'; await persist(); return { status: 'price_cooldown' }; }
    }
    if (!inWeeklyWindow(now(), 'update')) return { status: 'outside_window' };
    // Legacy price-only intents may predate the guarded queue admission.
    // Never use the generic wizard for discretionary pricing: qualifying
    // prices still lack verified per-storefront conversion and manual overrides.
    if (Object.keys(intent.prices).length) {
      intent.status = 'needs_attention';
      intent.reason = 'exact_discretionary_pricing_path_unverified';
      await persist();
      return { status: intent.status, reason: intent.reason };
    }
    // Keep original KDP fields as well as D1 values for the audit trail.
    intent.previousKdp = { description: current.description, keywords: current.keywords, prices: current.prices, listPriceUsd: current.listPriceUsd };
    if (metadataOnly && intent.details.keywords) intent.previousKdp.verifiedKeywordSlots = observedKeywords;
    intent.status = 'submitting'; intent.submissionStartedAt = now().toISOString(); await persist();
    let actionRecorded = false;
    let acknowledgementObserved = false;
    const recordAction = async result => {
      intent.submission = { published: result.published, errors: result.errors, steps: result.steps };
      const observationDelay = metadataOnly && intent.details.keywords ? 5 * 60000 : 4 * 3600000;
      intent.nextVerificationAt = new Date(+now() + observationDelay).toISOString();
      intent.status = result.published && !result.errors?.length ? 'submitted' : 'submission_uncertain';
      await persist();
      actionRecorded = true;
    };
    const observeAfterAction = async readCurrent => {
      // An attempted click is durable before this read. Never repeat a provider
      // write on an observation failure; subsequent normal slots can reconcile.
      acknowledgementObserved = true;
      let observed = null, readError;
      try { observed = await readCurrent(); }
      catch (error) { readError = error; }
      const at = now();
      intent.postPublishObservation = metadataObservation(intent, observed, at, readError);
      const acknowledgement = observeKeywordAcknowledgement(intent, observed, at);
      if (acknowledgement) intent.submissionAcknowledgement = acknowledgement;
      await persist();
    };
    try {
      const result = await publish({ titleId: intent.titleId, format: 'kindle', create: false, dryRun: false, publish: true,
        ...(metadataOnly ? { guardedKindleMetadata: true } : {}),
        ...(Object.keys(intent.details).length ? { details: intent.details } : {}) },
        metadataOnly && intent.details.keywords ? {
          afterGuardedPublish: async (clicked, readSameSession) => {
            await recordAction(clicked);
            if (intent.status === 'submitted' && !sameSlots(observedKeywords, expectedKeywords)) {
              await observeAfterAction(() => readSameSession(intent.asin));
            }
          },
        } : {});
      if (!actionRecorded) await recordAction(result);
    } catch (error) {
      // A persisted click must never regress to a pre-action state if the
      // evidence write or browser teardown fails afterwards.
      if (actionRecorded) throw error;
      if (metadataOnly && error instanceof KdpGuardedMetadataPreflightError) {
        // This typed error is emitted only before Save. A subsequent
        // independent scheduled slot may safely retry after a bounded delay.
        intent.status = 'prepared';
        intent.preflight = { status: 'guarded_metadata_preflight_failed',
          errorCode: error.code, at: now().toISOString() };
        intent.nextAttemptAt = new Date(+now() + 30 * 60000).toISOString();
        delete intent.submissionStartedAt;
        await persist();
        return { status: 'preflight_failed', errorCode: error.code };
      }
      intent.status = 'submission_uncertain';
      intent.submissionFailure = { at: now().toISOString(), errorCode: String(error?.code || error?.name || 'unknown')
        .replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) };
      await persist();
    }
    // An injected/older publisher can still return its action result without
    // the same-session hook. Preserve the existing exact observation fallback.
    if (!acknowledgementObserved && intent.status === 'submitted' && metadataOnly && intent.details.keywords &&
        !sameSlots(observedKeywords, expectedKeywords)) {
      await observeAfterAction(() => refresh(intent.titleId, 'kindle', intent.asin));
    }
    return { status: intent.status };
  }
  if (['submitting', 'submitted', 'submission_uncertain'].includes(intent.status)) {
    if (mixed && intent.details.keywords && !exactAcknowledgement(intent, now()) &&
        !keywordSlots(intent.previousKdp?.verifiedKeywordSlots, true)) {
      // Old mixed submissions never captured the pre-action exact slot basis;
      // further polling cannot recreate this evidence. Preserve the old intent.
      return { status: 'mixed_keyword_evidence_unverified' };
    }
    // A button click is only an attempted action, not provider acceptance.
    if (intent.nextVerificationAt && +now() < Date.parse(intent.nextVerificationAt)) return { status: 'verification_delayed' };
    if (+now() - Date.parse(intent.submissionStartedAt) > 5 * 86400000) {
      intent.status = 'needs_attention'; await persist(); return { status: intent.status };
    }
    // A normal worker tick can arrive while KDP is still moving the title
    // into its review state. Do not block subsequent existing verification
    // slots for four hours while that short-lived acknowledgement is pending.
    // No new schedule is created, and uncertain actions are still read-only
    // under the normal slower cadence.
    const at = now();
    const early = metadataOnly && eligibleForEarlyKeywordRead(intent, at);
    intent.nextVerificationAt = new Date(+at + (early ? EARLY_ACK_READ_DELAY_MS : SLOW_VERIFICATION_MS)).toISOString();
    await persist();
    let current;
    try { current = await refresh(intent.titleId, 'kindle', intent.asin); }
    catch (error) {
      intent.lastVerificationObservation = metadataObservation(intent, null, now(), error);
      await persist();
      return { status: 'retry_pending' };
    }
    intent.lastVerificationObservation = metadataObservation(intent, current, now());
    await persist();
    if (!current || current.asin !== intent.asin || current.titleId !== intent.titleId || current.format !== 'kindle') return { status: 'identity_unverified' };
    const observed = keywordSlots(current.kindleKeywordSlots, true);
    const expected = keywordSlots(intent.details.keywords);
    const transition = KDP_SUBMITTED_UPDATE_STATES.has(current.bookshelfUpdateStatus);
    const acknowledgement = intent.details.keywords && !exactAcknowledgement(intent, now())
      ? observeKeywordAcknowledgement(intent, current, now()) : null;
    if (acknowledgement) {
      intent.submissionAcknowledgement = acknowledgement;
      intent.nextVerificationAt = new Date(+now() + SLOW_VERIFICATION_MS).toISOString();
      await persist();
      return { status: 'awaiting_publication' };
    }
    if (!/^live$/i.test(current.publishingStatus || '') || transition) return { status: 'awaiting_publication' };
    if (intent.details.keywords && !exactAcknowledgement(intent, now())) return { status: 'awaiting_submission_acknowledgement' };
    if (intent.details.description && norm(current.description) !== norm(intent.details.description)) return { status: 'awaiting_metadata' };
    if (intent.details.keywords && !sameSlots(observed, expected)) return { status: 'awaiting_keywords' };
    // A metadata-only observation intentionally omits prices. An older mixed
    // action is read-only here and needs an independent exact pricing observation.
    const pricingView = mixed && intent.details.keywords
      ? await syncPrices(intent.titleId, 'kindle', intent.asin)
      : current;
    if (pricingView.asin !== intent.asin || pricingView.titleId !== intent.titleId || pricingView.format !== 'kindle') {
      return { status: 'identity_unverified' };
    }
    if (!/^live$/i.test(pricingView.publishingStatus || '')) return { status: 'awaiting_publication' };
    for (const [currency, value] of Object.entries(intent.prices)) {
      const actual = currentKdpPrice(pricingView, currency);
      if (parseKdpPriceMinorUnits(actual || '') !== parseKdpPriceMinorUnits(value)) return { status: 'awaiting_pricing' };
    }
    for (const marketplace of ['US', 'UK']) {
      const result = await audit([book], { marketplace });
      const row = result.listings?.[0]?.publicListing;
      if (row?.status !== 'captured' || row.data?.asin !== intent.asin) return { status: 'awaiting_public_listing' };
      if (intent.details.description && norm(row.data.description) !== norm(intent.details.description)) return { status: 'awaiting_public_description' };
      const price = intent.prices[marketplace === 'US' ? 'USD' : 'GBP'];
      if (price && (row.data.priceSource !== 'kindle_price_element' ||
        !(marketplace === 'US' ? /^(?:US\s*)?\$/ : /^£/).test(row.data.price || '') ||
        parseKdpPriceMinorUnits(row.data.price) !== parseKdpPriceMinorUnits(price))) return { status: 'awaiting_public_price' };
    }
    intent.status = 'publication_verified'; intent.verifiedAt = now().toISOString(); await persist();
  }
  if (intent.status === 'publication_verified') {
    if (Object.keys(intent.prices).length) await save(`research/history/${intent.ebookId}.json`, { priceVerifiedAt: intent.verifiedAt, prices: intent.prices });
    const result = await updateCatalogue(intent);
    if (result.status === 'conflict') { intent.status = 'conflict'; await persist(); return result; }
    intent.status = 'catalogue_updated'; await persist();
  }
  if (intent.status === 'catalogue_updated') {
    // The public D1 route may already reflect the update. Do not rebuild merely
    // because the title page deliberately renders separate editorial copy.
    if (await verifyWebsite(intent)) {
      intent.status = 'complete'; await persist(); return { status: intent.status };
    }
    await purge({ files: ['https://jonathan-harris.online/api/v1/ebooks.json'] });
    const outcome = await rebuild();
    if (!outcome.ok) return { status: 'website_rebuild_pending', reason: outcome.reason || 'website_rebuild_hook_failed' };
    intent.status = 'website_pending'; intent.rebuildAt = now().toISOString(); await persist();
  }
  if (intent.status === 'website_pending') {
    if (intent.details.description && norm((await readBook(intent.ebookId)).description) !== norm(intent.details.description)) {
      intent.status = 'conflict'; await persist(); return { status: 'conflict' };
    }
    if (await verifyWebsite(intent)) { intent.status = 'complete'; await persist(); }
    else if (+now() - Date.parse(intent.rebuildAt) > 20 * 60000) { intent.status = 'catalogue_updated'; await persist(); }
  }
  return { status: intent.status };
}

export async function websiteMatchesOptimisation(intent, { fetchImpl = fetch } = {}) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(intent.slug || '') ||
      !/^B0[A-Z0-9]{8}$/.test(intent.asin || '') || !Number.isSafeInteger(intent.ebookId)) return false;
  const origin = 'https://jonathan-harris.online';
  const options = () => ({ redirect: 'manual', signal: AbortSignal.timeout(12000) });
  try {
    const [page, catalogue] = await Promise.all([
      fetchImpl(`${origin}/ebooks/${intent.slug}/`, options()),
      // Read the exact public consumer URL and cache policy. An origin-bypassing
      // query string or Cache-Control request is not evidence of edge propagation.
      fetchImpl(`${origin}/api/v1/ebooks.json`, { ...options(), headers: { accept: 'application/json' } }),
    ]);
    if (!page.ok || !catalogue.ok || !(await page.text()).includes(intent.asin)) return false;
    const payload = await catalogue.json();
    if (!Array.isArray(payload?.books)) return false;
    const matching = payload.books.filter((row) =>
      row?.id === intent.ebookId || row?.asin === intent.asin || row?.slug === intent.slug);
    if (matching.length !== 1) return false;
    const [row] = matching;
    return row.id === intent.ebookId && row.asin === intent.asin && row.slug === intent.slug &&
      (!intent.details.description || norm(row.description) === norm(intent.details.description));
  } catch { return false; }
}

export async function runOptimisationUpdates({ now = () => new Date(), list = () => listObjects('kdp', PREFIX), load = read, save = write, trackedKeys = [],
  claim = claimDurableLease, release = releaseDurableLease, process = processOptimisation } = {}) {
  const acquired = await claim({ namespace: 'kdp-research', key: 'weekly-update-worker', pendingTtlMs: 60 * 60000 });
  if (!acquired.claimed) return { ok: true, status: 'already_running' };
  try {
    if (acquired.lease.backend !== 'r2') return { ok: false, status: 'durable_state_not_configured' };
    const controlKey = 'research/update-control.json';
    const control = await load(controlKey) || {};
    const results = [];
    const tracked = new Set(trackedKeys);
    let submittedThisTick = false;
    for (const object of await list()) {
      const intent = await load(object.key);
      if (!intent) continue;
      const evidence = (value) => ({ intentStatus: value.status,
        publicationVerified: Number.isFinite(Date.parse(value.verifiedAt)) &&
          (!value.details?.keywords || exactAcknowledgement(value, now())) });
      if (['complete', 'expired'].includes(intent.status)) {
        if (tracked.has(object.key)) {
          const durable = evidence(intent);
          const legacy = intent.status === 'complete' && intent.details?.keywords && !durable.publicationVerified;
          results.push({ key: object.key, status: legacy ? 'legacy_keyword_evidence_unverified' : intent.status, ...durable });
        }
        continue;
      }
      if (['conflict', 'needs_attention'].includes(intent.status)) {
        results.push({ key: object.key, status: intent.status, ...evidence(intent),
          ...(intent.reason ? { reason: intent.reason } : {}) }); continue;
      }
      if (intent.status === 'prepared') {
        const createdAt = Date.parse(intent.createdAt || '');
        const currentTime = +now();
        if (Number.isFinite(createdAt) && currentTime - createdAt > 48 * 3600000) {
          const priorEvidence = evidence(intent);
          intent.status = 'expired';
          intent.updatedAt = new Date(currentTime).toISOString();
          try {
            await save(object.key, intent);
          } catch {
            // One failed expiry write must not abort the tick: the intent
            // stays prepared in storage and is retried on the next run.
            results.push({ key: object.key, status: 'retry_pending', ...priorEvidence });
            continue;
          }
          results.push({ key: object.key, status: 'expired', ...evidence(intent) });
          continue;
        }
      }
      if (intent.nextAttemptAt && +now() < Date.parse(intent.nextAttemptAt)) {
        results.push({ key: object.key, status: 'preflight_retry_waiting',
          nextAttemptAt: intent.nextAttemptAt, ...evidence(intent) });
        continue;
      }
      if (intent.status === 'prepared' && !mixedChanges(intent)) {
        if (submittedThisTick || !inWeeklyWindow(now(), 'update') || +now() - Date.parse(control.lastSubmissionAt || '1970-01-01') < submissionDelayMs()) continue;
        // Reserve the global delay before a side effect, including failed attempts.
        control.lastSubmissionAt = now().toISOString(); await save(controlKey, control); submittedThisTick = true;
      }
      let durable = evidence(intent);
      const saveWithEvidence = async (key, value) => {
        const confirmed = key === object.key ? evidence(value) : null;
        await save(key, value);
        if (confirmed) durable = confirmed;
      };
      try {
        const result = await process(object.key, intent, { now, load, save: saveWithEvidence });
        results.push({ key: object.key, ...result, ...durable });
      } catch { results.push({ key: object.key, status: 'retry_pending', ...durable }); }
    }
    const failures = new Set([
      'preflight_failed', 'preflight_retry_waiting', 'retry_pending',
      'needs_attention', 'conflict', 'submission_uncertain', 'keyword_slots_unverified', 'website_rebuild_pending', 'legacy_keyword_evidence_unverified',
      'mixed_keyword_evidence_unverified',
    ]);
    return { ok: !results.some((r) => failures.has(r.status)), status: 'processed', results };
  } finally { await release(acquired.lease); }
}
