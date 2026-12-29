import { getObjectAsText, putPrivateJson } from '../shared/utils/r2-client.js';
import { claimDurableLease, releaseDurableLease } from '../shared/utils/durableLease.js';
import { listKdpEbooks } from './catalogue.js';
import { readKdpMetadataSnapshot, persistKdpMetadata } from './storage.js';
import { syncBookMetadata, syncAllBookMetadata } from './engine/kdpMetadata.ts';
import { publishGuardedMarketplaceKindlePrice, KdpGuardedPricePreflightError } from './engine/kdpPricingUpdate.ts';
import { isCompleteKdpMetadataSnapshot } from './engine/metadataStore.ts';
import { auditPublicCatalogue } from './publicListingAudit.js';
import { currentKdpPrice } from './metadataValues.js';
import { isKdp70RoyaltyPlan, parseKdpUkPriceMinor, parseKdpPriceMinorUnits, uk70RoyaltyFloorMinor, uk70RoyaltyPriceRange, validateKdpPriceChanges } from './engine/kdpPriceRules.ts';

const LEDGER_KEY = 'pricing/royalty-floor/ledger.json';
const REPORT_KEY = 'pricing/royalty-floor/latest.json';
const SUBMISSION_GAP_MS = 60 * 60 * 1000;
const VERIFY_GAP_MS = 4 * 60 * 60 * 1000;
const BLOCK_RETRY_GAP_MS = 24 * 60 * 60 * 1000;
const MAX_PRICE_PREFLIGHT_CANDIDATES = 3;
const ATTENTION_AFTER_MS = 5 * 24 * 60 * 60 * 1000;
const ASIN = /^B0[A-Z0-9]{8}$/;
const TITLE_ID = /^[A-Z0-9]{10,20}$/;

function errorCode(error) {
  return String(error?.code || error?.name || 'unknown').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
}

function validatedMetadataPrice(book) {
  const price = parseKdpUkPriceMinor(currentKdpPrice(book, 'GBP'));
  const priceRange = uk70RoyaltyPriceRange(book.fileSizeKb);
  const floor = priceRange?.minimumMinor ?? uk70RoyaltyFloorMinor(book.fileSizeKb);
  return { price, floor, priceRange };
}

export function buildRoyaltyFloorPlan(snapshot, catalogue, clock = Date.now()) {
  if (!snapshot?.books?.length || !Array.isArray(catalogue) || !catalogue.length) {
    throw new Error('KDP royalty-floor planning requires signed-in metadata and the D1 catalogue.');
  }
  const stamp = Date.parse(snapshot.syncedAt || '');
  if (!Number.isFinite(stamp) || clock - stamp > 8 * 86400000 || stamp > clock + 60000) {
    throw new Error('The signed-in KDP metadata snapshot is stale; refresh it before pricing.');
  }
  if (!isCompleteKdpMetadataSnapshot(snapshot)) {
    throw new Error('The signed-in KDP metadata snapshot is not a verified complete Bookshelf inventory.');
  }
  const map = new Map();
  for (const row of catalogue) {
    const asin = String(row.asin || '').toUpperCase();
    // New-book drafts can exist in D1 before Amazon assigns an ASIN.
    // Never let an unrelated unpublished draft stop existing-book remediation.
    if (!asin) continue;
    if (!ASIN.test(asin) || map.has(asin)) throw new Error('D1 contains an invalid or duplicate KDP ASIN.');
    map.set(asin, row);
  }
  const titles = new Set();
  const asins = new Set();
  const rows = [];
  for (const book of snapshot.books.filter((row) => row.format === 'kindle')) {
    const asin = String(book.asin || '').toUpperCase();
    const live = /^live$/i.test(String(book.publishingStatus || ''));
    // Unpublished drafts legitimately have no retail ASIN. They cannot be
    // used for D1 coverage or price writes, and do not block unrelated titles.
    if (!asin && !live) continue;
    if (!ASIN.test(asin) || !TITLE_ID.test(String(book.titleId || '')) ||
        titles.has(book.titleId) || asins.has(asin)) {
      throw new Error('KDP snapshot has an ambiguous or duplicate Kindle title/ASIN identity.');
    }
    titles.add(book.titleId);
    asins.add(asin);
    const catalogueBook = map.get(asin);
    if (!catalogueBook) throw new Error('A KDP Kindle title cannot be matched to the D1 catalogue.');
    const { price, floor, priceRange } = validatedMetadataPrice(book);
    const planVerified = isKdp70RoyaltyPlan(book.royaltyPlan);
    const eligibility = !live ? 'not_live'
      : /^(?:35|35_PERCENT)$/.test(String(book.royaltyPlan || '').trim()) ? 'not_on_70_percent'
        : !planVerified ? 'unverified_plan'
          : floor === null || price === null ? 'unverified_price_or_delivery'
            : !priceRange || price > 1299 ? 'outside_70_percent_band' : 'eligible';
    rows.push({
      titleId: book.titleId, asin, ebookId: catalogueBook.ebookId,
      title: catalogueBook.title, priceMinor: price, floorMinor: floor,
      priceRange, fileSizeKb: book.fileSizeKb,
      planVerified, live, eligibility,
      needsChange: eligibility === 'eligible' && price < floor,
    });
  }
  if (rows.length !== map.size) throw new Error('KDP/D1 Kindle catalogue count mismatch: refusing partial price rollout.');
  return { syncedAt: snapshot.syncedAt, total: rows.length,
    belowFloor: rows.filter((row) => row.needsChange).length,
    unverifiedPlan: rows.filter((row) => !row.planVerified).length,
    eligibilityCounts: Object.fromEntries([...new Set(rows.map((row) => row.eligibility))].map((key) => [key, rows.filter((row) => row.eligibility === key).length])),
    missingPriceOrSize: rows.filter((row) => row.priceMinor === null || row.floorMinor === null).length,
    rows };
}

async function defaultLoad(key) {
  try { return JSON.parse(await getObjectAsText('kdp', key)); }
  catch (error) {
    if (error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

function confirmedPrice(book, row) {
  if (String(book?.asin || '').toUpperCase() !== row.asin || book.titleId !== row.titleId || book.format !== 'kindle' ||
      !/^live$/i.test(String(book.publishingStatus || ''))) return null;
  const { price, floor, priceRange } = validatedMetadataPrice(book);
  if (!isKdp70RoyaltyPlan(book.royaltyPlan) || price === null || floor === null || !priceRange || price > 1299) return null;
  return { price, floor };
}

export async function reconcileRoyaltyFloor({
  dryRun = true, now = () => new Date(), load = defaultLoad,
  save = (key, record) => putPrivateJson('kdp', key, record),
  snapshot = readKdpMetadataSnapshot, catalogue = listKdpEbooks,
  refreshSnapshot = syncAllBookMetadata, persistSnapshot = persistKdpMetadata,
  sync = syncBookMetadata, publish = publishGuardedMarketplaceKindlePrice, audit = auditPublicCatalogue,
  claim = claimDurableLease, release = releaseDurableLease,
} = {}) {
  let plan;
  let preflightStep = 'read_catalogue';
  try {
    const books = await catalogue();
    preflightStep = 'read_snapshot';
    const cached = await snapshot();
    try {
      preflightStep = 'validate_snapshot';
      plan = buildRoyaltyFloorPlan(cached, books, +now());
    } catch (error) {
      if (dryRun) throw error;
      preflightStep = 'refresh_authenticated_snapshot';
      const refreshed = await refreshSnapshot();
      preflightStep = 'validate_refreshed_snapshot';
      plan = buildRoyaltyFloorPlan(refreshed, books, +now());
      preflightStep = 'persist_snapshot';
      await persistSnapshot(refreshed);
    }
  } catch (error) {
    if (dryRun) throw error;
    const report = { ok: false, dryRun: false, status: 'preflight_failed',
      failureStage: 'signed_in_metadata_plan', preflightStep, kdpWritesPerformed: false,
      errorCode: errorCode(error),
      checkedAt: now().toISOString() };
    await save(REPORT_KEY, report);
    return report;
  }
  if (dryRun) return { ok: true, dryRun: true, kdpWritesPerformed: false,
    total: plan.total, belowFloor: plan.belowFloor, unverifiedPlan: plan.unverifiedPlan,
    missingPriceOrSize: plan.missingPriceOrSize, eligibilityCounts: plan.eligibilityCounts, syncedAt: plan.syncedAt,
    targets: plan.rows.filter((row) => row.needsChange) };
  const lease = await claim({ namespace: 'kdp-research', key: 'weekly-update-worker', pendingTtlMs: 60 * 60000 });
  if (!lease.claimed) return { ok: true, status: 'already_running', kdpWritesPerformed: false };
  try {
    if (lease.lease.backend !== 'r2') return { ok: false, status: 'durable_state_not_configured', kdpWritesPerformed: false };
    const ledger = await load(LEDGER_KEY) || { version: 1, entries: {}, lastSubmissionAt: null };
    if (ledger.version !== 1 || !ledger.entries || typeof ledger.entries !== 'object') {
      throw new Error('Invalid KDP royalty-floor ledger: refusing to submit.');
    }
    const persist = async () => { ledger.updatedAt = now().toISOString(); await save(LEDGER_KEY, ledger); };
    const results = [];
    let verifications = 0;
    // A timed-out submission is never replayed. Verify its outcome against KDP
    // and the public UK listing before proceeding or raising an operator issue.
    for (const row of plan.rows) {
      const entry = ledger.entries[row.titleId];
      if (!entry || !['submitting', 'submitted', 'submission_uncertain'].includes(entry.status)) continue;
      const startedAt = Date.parse(entry.startedAt);
      if (entry.asin !== row.asin || !Number.isSafeInteger(entry.targetMinor) || !Number.isFinite(startedAt) || startedAt > +now()) {
        entry.status = 'needs_attention'; entry.reason = 'submission_identity_or_timestamp_mismatch';
        await persist(); results.push({ titleId: row.titleId, status: entry.status, reason: entry.reason }); continue;
      }
      if (+now() - startedAt < VERIFY_GAP_MS) continue;
      if (verifications >= 2) break;
      verifications++;
      if (+now() - Date.parse(entry.startedAt) > ATTENTION_AFTER_MS) {
        entry.status = 'needs_attention'; entry.reason = 'publication_not_verified'; await persist();
        results.push({ titleId: row.titleId, status: entry.status }); continue;
      }
      try {
        const current = await sync(row.titleId, 'kindle', row.asin);
        const price = confirmedPrice(current, row);
        const linkedMatch = !entry.linkedConversions || entry.linkedConversions.every(row =>
          Number.isSafeInteger(row.afterMinor) && parseKdpPriceMinorUnits(String(current?.prices?.[row.marketplace] || '')) === row.afterMinor);
        if (!price || price.price < price.floor || price.price !== entry.targetMinor || !linkedMatch) {
          results.push({ titleId: row.titleId, status: 'awaiting_signed_in_price' }); continue;
        }
        const book = (await catalogue()).find((item) => item.asin.toUpperCase() === row.asin);
        const listing = (await audit([book], { marketplace: 'UK' }))?.listings?.[0]?.publicListing;
        const visible = listing?.data;
        const actual = parseKdpUkPriceMinor(visible?.price);
        if (listing?.status !== 'captured' || visible?.asin !== row.asin ||
            visible?.priceSource !== 'kindle_price_element' || !/^£/.test(visible?.price || '') ||
            actual === null || actual < price.floor || actual !== price.price) {
          results.push({ titleId: row.titleId, status: 'awaiting_public_price' }); continue;
        }
        const usConversion = entry.linkedConversions?.find(row => row.marketplace === 'US');
        if (usConversion) {
          const us = (await audit([book], { marketplace: 'US' }))?.listings?.[0]?.publicListing;
          const usPrice = us?.data?.price;
          if (us?.status !== 'captured' || us.data?.asin !== row.asin ||
              us.data?.priceSource !== 'kindle_price_element' || !/^\$\s*\d+(?:\.\d{1,2})?$/.test(usPrice || '') ||
              parseKdpPriceMinorUnits(usPrice) !== usConversion.afterMinor) {
            results.push({ titleId: row.titleId, status: 'awaiting_public_us_price' }); continue;
          }
        }
        entry.status = 'verified'; entry.verifiedAt = now().toISOString();
        entry.verifiedMinor = actual; await persist();
        results.push({ titleId: row.titleId, status: 'verified' });
      } catch (error) {
        results.push({ titleId: row.titleId, status: 'verification_pending', errorCode: errorCode(error) });
      }
    }
    const pending = plan.rows.filter((row) => row.needsChange &&
      !['submitting', 'submitted', 'submission_uncertain', 'needs_attention']
        .includes(ledger.entries[row.titleId]?.status) &&
      (ledger.entries[row.titleId]?.status !== 'verified' ||
        Date.parse(plan.syncedAt) > Date.parse(ledger.entries[row.titleId].verifiedAt || '')) &&
      (!ledger.entries[row.titleId]?.nextAttemptAt ||
        Date.parse(ledger.entries[row.titleId].nextAttemptAt) <= +now()));
    // Give untouched titles a chance before revisiting previously blocked ones.
    // A provider-wide outage still stops the tick; a verified no-op or proven
    // title-local pre-click marketplace drift permits another bounded candidate.
    pending.sort((a, b) => Number(Boolean(ledger.entries[a.titleId])) - Number(Boolean(ledger.entries[b.titleId])));
    let applied = false;
    let attempted = false;
    let blocked = false;
    if (pending.length && +now() - Date.parse(ledger.lastSubmissionAt || '1970-01-01') >= SUBMISSION_GAP_MS) {
      for (const row of pending.slice(0, MAX_PRICE_PREFLIGHT_CANDIDATES)) {
        let continueAfterPreview = false;
        let current = null;
        let refreshError = null;
        try { current = await sync(row.titleId, 'kindle', row.asin); }
        catch (error) { refreshError = error; }
        const price = current ? confirmedPrice(current, row) : null;
        if (refreshError) {
          // A read-only preflight failed before KDP side effects. Persist an
          // explicit bounded retry instead of losing the entire scheduled run.
          const code = errorCode(refreshError);
          ledger.entries[row.titleId] = { status: 'blocked', reason: 'signed_in_refresh_failed',
            errorCode: code, nextAttemptAt: new Date(+now() + BLOCK_RETRY_GAP_MS).toISOString() };
          blocked = true;
          await persist();
          results.push({ titleId: row.titleId, status: 'blocked',
            reason: 'signed_in_refresh_failed', errorCode: code });
        } else if (!price || price.price === null || !Number.isSafeInteger(price.floor)) {
          ledger.entries[row.titleId] = { status: 'blocked', reason: 'current_identity_plan_or_price_unverifiable',
            nextAttemptAt: new Date(+now() + BLOCK_RETRY_GAP_MS).toISOString() };
          blocked = true; await persist();
          results.push({ titleId: row.titleId, status: 'blocked', reason: ledger.entries[row.titleId].reason });
        } else if (price.price >= price.floor) {
          ledger.entries[row.titleId] = { status: 'verified', verifiedAt: now().toISOString(),
            verifiedMinor: price.price, reason: 'already_at_floor' };
          await persist();
          results.push({ titleId: row.titleId, status: 'verified_without_change' });
          continueAfterPreview = true;
        } else {
          const errors = validateKdpPriceChanges('kindle',
            { prices: { GBP: (price.floor / 100).toFixed(2) } }, current.royaltyPlan, current.fileSizeKb);
          if (errors.length || price.floor > 1299) {
            ledger.entries[row.titleId] = { status: 'needs_attention', reason: 'price_policy_invalid', errors };
            await persist(); blocked = true;
            results.push({ titleId: row.titleId, status: 'needs_attention', errors });
          } else {
            // Persist before the first KDP side effect. If interrupted, reconciliation
            // checks publication but will not double-submit a possibly successful write.
            ledger.entries[row.titleId] = { status: 'submitting', asin: row.asin, previousMinor: price.price,
              targetMinor: price.floor, startedAt: now().toISOString() };
            const previousSubmissionAt = ledger.lastSubmissionAt;
            ledger.lastSubmissionAt = now().toISOString();
            await persist();
            try {
              const outcome = await publish({ titleId: row.titleId, asin: row.asin, title: current.title, homeMarketplace: current.homeMarketplace,
                previousMinor: price.price, targetMinor: price.floor,
                recordLinkedConversions: async conversions => {
                  ledger.entries[row.titleId].linkedConversions = conversions;
                  await persist();
                } });
              applied = outcome.published === true && !outcome.errors?.length;
              attempted = true;
              if (outcome.linkedConversions?.length) ledger.entries[row.titleId].linkedConversions = outcome.linkedConversions;
              ledger.entries[row.titleId].status = applied ? 'submitted' : 'submission_uncertain';
              if (!applied) ledger.entries[row.titleId].errorCode = 'submission_not_confirmed';
            } catch (error) {
              const entry = ledger.entries[row.titleId];
              entry.errorCode = errorCode(error);
              if (error instanceof KdpGuardedPricePreflightError) {
                // The guarded flow proves no action click occurred. Unlike an
                // ambiguous click, this can safely be retried in a later run.
                entry.status = 'blocked';
                entry.reason = 'guarded_pricing_preflight_failed';
                if (error.fieldDrift) entry.fieldDrift = error.fieldDrift;
                // The matched per-storefront amounts stay in the private ledger.
                if (error.storefrontPriceProbe?.length) entry.storefrontPriceProbe = error.storefrontPriceProbe;
                entry.nextAttemptAt = new Date(+now() + BLOCK_RETRY_GAP_MS).toISOString();
                ledger.lastSubmissionAt = previousSubmissionAt;
                blocked = true;
                continueAfterPreview = error.code === 'pricing_other_marketplace_changed' &&
                  Boolean(error.fieldDrift?.marketFields?.length) && error.fieldDrift?.nonPriceFields?.length === 0;
              } else {
                entry.status = 'submission_uncertain';
                attempted = true;
              }
            }
            await persist();
            const { status: outcomeStatus, reason, errorCode: outcomeCode, fieldDrift } = ledger.entries[row.titleId];
            results.push({ titleId: row.titleId, status: outcomeStatus, targetMinor: price.floor,
              ...(reason ? { reason } : {}), ...(outcomeCode ? { errorCode: outcomeCode } : {}),
              ...(fieldDrift ? { fieldDrift } : {}) });
          }
        }
        if (!continueAfterPreview || attempted) break;
      }
    }
    const outstandingBlockers = Object.values(ledger.entries).filter((entry) =>
      ['blocked', 'needs_attention'].includes(entry.status)).length;
    const pendingPublication = Object.values(ledger.entries).filter((entry) =>
      ['submitted', 'submitting', 'submission_uncertain'].includes(entry.status)).length;
    const eligibilityBlocked = plan.rows.filter((row) =>
      ['unverified_plan', 'unverified_price_or_delivery', 'outside_70_percent_band'].includes(row.eligibility)).length;
    const failed = blocked || outstandingBlockers > 0 || eligibilityBlocked > 0 || results.some((r) =>
      ['needs_attention', 'submission_uncertain', 'verification_pending'].includes(r.status));
    const compliant = plan.rows.filter((row) => row.eligibility === 'eligible' && !row.needsChange).length;
    const status = failed ? 'blocked' : pendingPublication ? 'publication_pending'
      : pending.length ? 'corrections_pending' : plan.rows.some((row) => row.eligibility === 'eligible')
        ? 'no_eligible_corrections_due' : 'no_eligible_titles';
    const report = { ok: !failed, status, dryRun: false, kdpWritesPerformed: applied,
      kdpWriteAttempted: attempted, total: plan.total, eligible: plan.eligibilityCounts.eligible || 0,
      alreadyCompliantAtSnapshot: compliant, eligibilityCounts: plan.eligibilityCounts,
      belowFloorAtSnapshot: plan.belowFloor, unverifiedPlanAtSnapshot: plan.unverifiedPlan,
      blocked: outstandingBlockers,
      completed: Object.values(ledger.entries).filter((entry) => entry.status === 'verified').length,
      submitted: Object.values(ledger.entries).filter((entry) => entry.status === 'submitted').length,
      publicationPending: pendingPublication,
      results, checkedAt: now().toISOString() };
    await save(REPORT_KEY, report);
    return report;
  } finally { await release(lease.lease); }
}
