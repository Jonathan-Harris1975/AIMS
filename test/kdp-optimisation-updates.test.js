import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { KdpGuardedMetadataPreflightError } from '../services/kdp/engine/kdpMetadataUpdate.ts';
import { setupPageUrl, syncKindleOptimisationMetadata } from '../services/kdp/engine/kdpMetadata.ts';
import { processOptimisation, queueOptimisation, runOptimisationUpdates, websiteMatchesOptimisation } from '../services/kdp/optimisationUpdates.js';
const date = new Date('2026-11-10T12:00:00Z');
const book = { ebookId: 1, asin: 'B012345678', slug: 'test', description: 'Old description', keywords: ['old'] };
const proposal = { status: 'approved', titleId: 'A123', description: 'New description', keywords: ['new'], prices: {} };
const intent = () => ({ ...book, titleId: 'A123', changeId: 'change-1', status: 'prepared', createdAt: date.toISOString(),
  previous: { description: book.description, keywords: book.keywords }, details: { description: 'New description', keywords: ['new'] }, prices: {} });
const slots = (first) => [first, '', '', '', '', '', ''];
const meta = { kindleKeywordSlots: slots('new'), titleId: 'A123', format: 'kindle', asin: book.asin, publishingStatus: 'Live', description: 'New description', keywords: ['new'] };
function deps(extra = {}) { return { now: () => date, save: async () => {}, load: async () => null,
  readBook: async () => ({ ...book, description: 'New description' }), sync: async () => meta, ...extra }; }

test('queue writes an intent before side effects and preserves an existing submission', async () => {
  let stored;
  const options = { load: async () => stored, save: async (_key, value) => { stored = structuredClone(value); } };
  assert.equal((await queueOptimisation('2026-11-09', book, proposal, options)).status, 'prepared');
  stored.status = 'submitted';
  assert.equal((await queueOptimisation('2026-11-09', book, proposal, options)).status, 'submitted');
  assert.equal(stored.previous.description, book.description);
});

test('no publish after identity mismatch, in-review status or intent persistence failure', async () => {
  let calls = 0;
  const publish = async () => { calls++; };
  assert.equal((await processOptimisation('key', intent(), deps({ publish, sync: async () => ({ ...meta, asin: 'B099999999' }) }))).status, 'identity_unverified');
  assert.equal((await processOptimisation('key', intent(), deps({ publish, sync: async () => ({ ...meta, publishingStatus: 'In Review' }) }))).status, 'waiting_for_live_status');
  await assert.rejects(processOptimisation('key', intent(), deps({ publish, save: async () => { throw Error('storage failed'); } })), /storage failed/);
  assert.equal(calls, 0);
});

test('timed-out submission is persisted and never blindly replayed', async () => {
  const value = intent(); let calls = 0;
  const options = deps({ publish: async () => { calls++; throw Error('timeout'); }, audit: async () => ({ listings: [] }) });
  assert.equal((await processOptimisation('key', value, options)).status, 'submission_uncertain');
  assert.equal((await processOptimisation('key', value, options)).status, 'awaiting_submission_acknowledgement');
  assert.equal(calls, 1);
});

test('only verified KDP keywords AND live public description permit D1 and website updates', async () => {
  const value = { ...intent(), status: 'submitted', submissionStartedAt: date.toISOString(),
    submissionAcknowledgement: { version: 1, keywordSlotsDigest: createHash('sha256').update(JSON.stringify(slots('new'))).digest('hex'),
      source: 'signed_in_bookshelf_update', format: 'kindle', titleId: 'A123',
      asin: book.asin, changeId: 'change-1', status: 'live - updates in review', observedAt: date.toISOString() } };
  let writes = 0;
  const options = deps({ updateCatalogue: async () => { writes++; return { status: 'updated' }; },
    audit: async () => ({ listings: [{ publicListing: { status: 'captured', data: { asin: book.asin, description: 'New description' } } }] }),
    purge: async () => {}, rebuild: async () => ({ ok: true }), verifyWebsite: async () => true });
  assert.equal((await processOptimisation('key', value, { ...options, sync: async () => ({ ...meta, kindleKeywordSlots: slots('wrong') }) })).status, 'awaiting_keywords');
  assert.equal(writes, 0);
  delete value.nextVerificationAt;
  assert.equal((await processOptimisation('key', value, options)).status, 'complete');
  assert.equal(writes, 1);
});

test('submissions observe window and expiry, verification can run outside the window', async () => {
  assert.equal((await processOptimisation('key', intent(), deps({ now: () => new Date('2026-11-10T15:00:00Z') }))).status, 'outside_window');
  assert.equal((await processOptimisation('key', intent(), deps({ now: () => new Date('2026-11-17T12:00:00Z') }))).status, 'expired');
});

test('stale prepared intents expire outside the write window without KDP access', async () => {
  const key = 'research/updates/2026-11-02/1.json';
  // nextAttemptAt is strictly after now, so the retry-wait guard below the
  // expiry check would return preflight_retry_waiting if expiry ran second.
  const value = { ...intent(), createdAt: '2026-11-06T10:00:00.000Z',
    nextAttemptAt: '2026-11-10T12:00:00.000Z', status: 'prepared' };
  const now = new Date('2026-11-09T12:00:00.000Z'); // Monday, outside the update window.
  const savedKeys = [];
  let saved, processCalls = 0;
  const result = await runOptimisationUpdates({
    now: () => now,
    claim: async () => ({ claimed: true, lease: { backend: 'r2' } }),
    release: async () => {},
    list: async () => [{ key }],
    load: async (entry) => entry.includes('control') ? {} : value,
    save: async (entry, next) => { savedKeys.push(entry); if (entry === key) saved = structuredClone(next); },
    process: async () => { processCalls++; return { status: 'submitted' }; },
  });
  assert.deepEqual(savedKeys, [key]);
  assert.equal(result.results[0].status, 'expired');
  assert.equal(saved.status, 'expired');
  assert.equal(saved.updatedAt, now.toISOString());
  assert.equal(processCalls, 0);
  assert.equal(result.ok, true);
});

test('a failed expiry save is retry_pending and does not abort the tick', async () => {
  const staleKey = 'research/updates/2026-11-02/1.json';
  const secondKey = 'research/updates/2026-11-02/2.json';
  const stale = { ...intent(), createdAt: '2026-11-06T10:00:00.000Z', status: 'prepared' };
  const second = { ...intent(), details: { description: 'New description' }, status: 'complete' };
  const now = new Date('2026-11-09T12:00:00.000Z'); // Monday, outside the update window.
  let processCalls = 0;
  const result = await runOptimisationUpdates({
    now: () => now,
    claim: async () => ({ claimed: true, lease: { backend: 'r2' } }),
    release: async () => {},
    list: async () => [{ key: staleKey }, { key: secondKey }],
    trackedKeys: [secondKey],
    load: async (entry) => entry === staleKey ? structuredClone(stale) : entry === secondKey ? structuredClone(second) : {},
    save: async () => { throw new Error('transient storage failed'); },
    process: async () => { processCalls++; return { status: 'submitted' }; },
  });
  assert.deepEqual(result.results.map((r) => [r.key, r.status]), [
    [staleKey, 'retry_pending'],
    [secondKey, 'complete'],
  ]);
  assert.equal(result.results[0].intentStatus, 'prepared');
  assert.equal(processCalls, 0);
  assert.equal(result.ok, false);
});

test('global delay allows one prepared submission per tick and persists before processing', async () => {
  const events = [];
  const result = await runOptimisationUpdates({ now: () => date,
    claim: async () => ({ claimed: true, lease: { backend: 'r2' } }), release: async () => {},
    load: async (key) => key.includes('control') ? null : intent(), list: async () => [{ key: 'one' }, { key: 'two' }],
    save: async () => events.push('reserved'), process: async () => { events.push('submitted'); return { status: 'submitted' }; } });
  assert.deepEqual(events, ['reserved', 'submitted']);
  assert.equal(result.results.length, 1);
});


test('keyword-only uncertain submissions cannot be confirmed from saved draft fields alone', async () => {
  const value = { ...intent(), details: { keywords: ['new'] }, status: 'submission_uncertain', submissionStartedAt: date.toISOString() };
  const result = await processOptimisation('key', value, deps());
  assert.equal(result.status, 'awaiting_submission_acknowledgement');
});

test('acknowledged keyword-only submission advances only after exact signed-in readback and public listing', async () => {
  const value = { ...intent(), details: { keywords: ['new'] }, status: 'submitted',
    previousKdp: { verifiedKeywordSlots: slots('old') },
    submission: { published: true, errors: [] }, submissionStartedAt: date.toISOString() };
  let catalogueWrites = 0;
  const options = deps({ updateCatalogue: async () => { catalogueWrites++; return { status: 'updated' }; },
    audit: async () => ({ listings: [{ publicListing: { status: 'captured', data: { asin: book.asin } } }] }),
    purge: async () => {}, rebuild: async () => ({ ok: true }), verifyWebsite: async () => true });
  assert.equal((await processOptimisation('key', value, options)).status, 'awaiting_submission_acknowledgement');
  assert.equal(catalogueWrites, 0);
  delete value.nextVerificationAt;
  const inReview = { ...meta, bookshelfUpdateStatus: 'live - updates in review' };
  assert.equal((await processOptimisation('key', value, { ...options,
    sync: async () => inReview })).status, 'awaiting_publication');
  assert.equal(value.submissionAcknowledgement.changeId, 'change-1');
  assert.equal(catalogueWrites, 0);
  delete value.nextVerificationAt;
  assert.equal((await processOptimisation('key', value, { ...options,
    sync: async () => ({ ...meta, kindleKeywordSlots: ['', 'new', '', '', '', '', ''] }) })).status, 'awaiting_keywords');
  assert.equal(catalogueWrites, 0);
  delete value.nextVerificationAt;
  assert.equal((await processOptimisation('key', value, options)).status, 'complete');
  assert.equal(catalogueWrites, 1);
});

test('description comparisons decode quotes, numeric entities and typographic characters', async () => {
  const { normaliseDescription, currentKdpPrice } = await import('../services/kdp/metadataValues.js');
  assert.equal(normaliseDescription('<p>A &quot;useful&quot; guide&#39;s scope&nbsp;— AI.</p>'), 'A "useful" guide\'s scope — AI.');
  assert.equal(currentKdpPrice({ prices: { GB: '5.99' } }, 'GBP'), '5.99');
});

test('research invalidated by a manual KDP edit is retired so other proposals can proceed', async () => {
  const value = { ...intent(), proposal: { basis: { description: 'Original', keywords: ['old'] } } };
  let published = false;
  const result = await processOptimisation('key', value, deps({ publish: async () => { published = true; } }));
  assert.equal(result.status, 'conflict');
  assert.equal(value.status, 'conflict');
  assert.equal(published, false);
});

test('a committed D1 change with a lost response reconciles instead of blocking website work', async () => {
  const { updateKdpEbookMetadata } = await import('../services/kdp/catalogue.js');
  let reads = 0;
  const after = { ...book, description: 'New description', keywords: ['new'] };
  const result = await updateKdpEbookMetadata(intent(), {
    readBook: async () => ++reads === 1 ? book : after,
    query: async (sql) => sql.startsWith('SELECT') ? { results: [{ description: book.description, keywords_json: JSON.stringify(book.keywords) }] }
      : { meta: { changes: 0 } },
  });
  assert.equal(result.status, 'already_updated');
});

test('price-only changes wait for the four-week cooldown', async () => {
  const value = { ...intent(), details: {}, prices: { USD: '6.50' } };
  let calls = 0;
  const result = await processOptimisation('key', value, deps({
    sync: async () => ({ ...meta, listPriceUsd: '6.00' }),
    load: async () => ({ priceVerifiedAt: '2026-11-09T12:00:00Z' }),
    publish: async () => { calls++; },
  }));
  assert.equal(result.status, 'price_cooldown');
  assert.equal(calls, 0);
});

test('a slow setup refresh cannot carry submission past the London window', async () => {
  let clock = date, calls = 0;
  const result = await processOptimisation('key', intent(), deps({ now: () => clock,
    sync: async () => { clock = new Date('2026-11-10T15:01:00Z'); return meta; }, publish: async () => { calls++; } }));
  assert.equal(result.status, 'outside_window');
  assert.equal(calls, 0);
});

test('stale queued UK prices below £4.50 royalty floor are refused before publishing', async () => {
  const value = { ...intent(), details: {}, prices: { GBP: '6.52' } };
  let published = false;
  const result = await processOptimisation('key', value, deps({
    sync: async () => ({ ...meta, royaltyPlan: '70_PERCENT', fileSizeKb: '1024', prices: { GB: '6.99' } }),
    publish: async () => { published = true; },
  }));
  assert.equal(result.status, 'conflict');
  assert.equal(value.reason, 'royalty_floor_invalid');
  assert.equal(published, false);
});

test('queued UK price fails closed when delivery size is not verified', async () => {
  const value = { ...intent(), details: {}, prices: { GBP: '6.99' } };
  let published = false;
  const result = await processOptimisation('key', value, deps({
    sync: async () => ({ ...meta, royaltyPlan: '70_PERCENT', prices: { GB: '6.99' } }),
    publish: async () => { published = true; },
  }));
  assert.equal(result.status, 'conflict');
  assert.equal(value.reason, 'royalty_floor_invalid');
  assert.equal(published, false);
});

test('metadata-only preflight reads exact Bookshelf identity and actual ordered details fields, never pricing', async () => {
  const titleId = 'A12345678901';
  const detailsUrl = setupPageUrl('kindle', titleId, 'details');
  const row = { titleId, format: 'kindle', asin: book.asin };
  const parsed = { title: 'Title', subtitle: '', description: 'Old description', keywords: ['old'],
    kindleKeywordSlots: slots('old'), categories: [], publishingStatus: 'Live' };
  let shelf = { refs: [row] }, returnedUrl = detailsUrl, publishes = 0;
  const fetches = [];
  const action = { request: { get: async url => {
    fetches.push(url);
    return { url: () => returnedUrl, ok: () => true, text: async () => 'valid-details-fixture '.repeat(8) };
  } } };
  const parse = { setContent: async () => {}, evaluate: async () => parsed };
  const options = deps({ sync: undefined,
    syncMetadata: (id, format, asin) => syncKindleOptimisationMetadata(id, format, asin, {
      usePages: fn => fn({ action, parse }), readShelf: async () => shelf,
    }),
    syncPrices: async () => assert.fail('metadata-only preflight opened pricing'),
    publish: async request => {
      assert.equal(request.guardedKindleMetadata, true);
      publishes++;
      return { published: true, errors: [], steps: [] };
    },
  });
  const value = () => ({ ...intent(), titleId });
  const accepted = value();
  assert.equal((await processOptimisation('key', accepted, options)).status, 'submitted');
  assert.deepEqual(fetches, [detailsUrl, detailsUrl]); // preflight, then exact post-action read only
  assert.deepEqual(accepted.previousKdp.verifiedKeywordSlots, slots('old'));

  returnedUrl = detailsUrl.replace(titleId, 'B12345678901');
  assert.deepEqual(await processOptimisation('key', value(), options), {
    status: 'preflight_failed', errorCode: 'metadata_details_route_mismatch',
  });
  shelf = { refs: [row, { ...row, titleId: 'B12345678901' }] };
  assert.deepEqual(await processOptimisation('key', value(), options), {
    status: 'preflight_failed', errorCode: 'bookshelf_pricing_identity_unverified',
  });
  assert.equal(publishes, 1);
});

test('a new mixed price and metadata intent is retained without any provider read or mutation', async () => {
  const value = { ...intent(), prices: { GBP: '6.99' } };
  let saved;
  const unused = async () => assert.fail('a new mixed intent must not contact KDP');
  const outcome = await processOptimisation('key', value, deps({ sync: unused, publish: unused,
    save: async (_key, next) => { saved = structuredClone(next); } }));
  assert.deepEqual(outcome, { status: 'needs_attention', reason: 'mixed_metadata_pricing_requires_separate_intents' });
  assert.deepEqual(saved.details, value.details);
  assert.deepEqual(saved.prices, { GBP: '6.99' });
  assert.equal(saved.submissionStartedAt, undefined);
});

test('legacy mixed keyword verification needs exact acknowledgement, ordered keywords and independent prices', async () => {
  const make = () => ({ ...intent(), prices: { GBP: '6.99' }, status: 'submitted',
    submissionStartedAt: date.toISOString(), submission: { published: true } });
  const ack = { version: 1, keywordSlotsDigest: createHash('sha256').update(JSON.stringify(slots('new'))).digest('hex'),
    source: 'signed_in_bookshelf_update', format: 'kindle', titleId: 'A123',
    asin: book.asin, changeId: 'change-1', status: 'live - updates in review', observedAt: date.toISOString() };
  const freshPrice = { ...meta, prices: { GB: '6.99' } };
  let writes = 0, priceReads = 0;
  const options = deps({ sync: undefined, syncMetadata: async () => meta, syncPrices: async () => { priceReads++; return freshPrice; },
    publish: async () => assert.fail('must not replay a mixed submission'),
    audit: async (_books, { marketplace }) => ({ listings: [{ publicListing: { status: 'captured',
      data: { asin: book.asin, description: 'New description', price: marketplace === 'UK' ? '£6.99' : '$8.99',
        priceSource: 'kindle_price_element' } } }] }),
    updateCatalogue: async () => { writes++; return { status: 'updated' }; }, verifyWebsite: async () => true });
  assert.equal((await processOptimisation('key', make(), { ...options,
    syncMetadata: async () => assert.fail('legacy record has no recoverable prior slot basis') })).status, 'mixed_keyword_evidence_unverified');
  const awaiting = { ...make(), previousKdp: { verifiedKeywordSlots: slots('old') } };
  assert.equal((await processOptimisation('key', awaiting, options)).status, 'awaiting_submission_acknowledgement');
  const observed = () => ({ ...make(), submissionAcknowledgement: ack });
  assert.equal((await processOptimisation('key', observed(), { ...options,
    syncMetadata: async () => ({ ...meta, kindleKeywordSlots: undefined }) })).status, 'awaiting_keywords');
  assert.equal(priceReads, 0);
  assert.equal((await processOptimisation('key', observed(), { ...options,
    syncPrices: async () => ({ ...freshPrice, asin: 'B099999999' }) })).status, 'identity_unverified');
  assert.equal((await processOptimisation('key', observed(), { ...options,
    syncPrices: async () => ({ ...freshPrice, prices: { GB: '6.50' } }) })).status, 'awaiting_pricing');
  assert.equal(writes, 0);
  assert.equal((await processOptimisation('key', observed(), options)).status, 'complete');
  assert.equal(priceReads, 1);
  assert.equal(writes, 1);
});

test('read-only metadata refresh timeout is checkpointed before submission and surfaces to MAST', async () => {
  const value = intent();
  const state = new Map(); let browserReads = 0; let publications = 0;
  const base = deps({
    save: async (key, value) => { state.set(key, structuredClone(value)); },
    sync: async () => { browserReads++; const error = new Error('sensitive KDP browser error'); error.name = 'TimeoutError'; throw error; },
    publish: async () => { publications++; },
  });
  state.set('research/updates/test.json', value);
  const first = await runOptimisationUpdates({
    now: () => date,
    claim: async () => ({ claimed: true, lease: { backend: 'r2' } }), release: async () => {},
    list: async () => [{ key: 'research/updates/test.json' }],
    load: async (key) => key.includes('control') ? {} : state.get(key),
    save: base.save,
    process: (key, value, args) => processOptimisation(key, value, { ...base, ...args }),
  });
  assert.equal(first.ok, false);
  assert.equal(first.results[0].status, 'preflight_failed');
  assert.equal(first.results[0].errorCode, 'TimeoutError');
  assert.equal(value.status, 'prepared');
  assert.equal(state.get('research/updates/test.json').preflight.status, 'signed_in_refresh_failed');
  assert.equal(JSON.stringify(state.get('research/updates/test.json')).includes('sensitive KDP browser error'), false);
  const skipped = await runOptimisationUpdates({
    now: () => date,
    claim: async () => ({ claimed: true, lease: { backend: 'r2' } }), release: async () => {},
    list: async () => [{ key: 'research/updates/test.json' }],
    load: async (key) => key.includes('control') ? {} : state.get(key),
    save: base.save,
    process: (key, intent, args) => processOptimisation(key, intent, { ...base, ...args }),
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.results[0].status, 'preflight_retry_waiting');
  assert.equal(browserReads, 1);
  assert.equal(publications, 0);
});

test('worker exposes the last saved intent stage even when a downstream save fails', async () => {
  const key = 'research/updates/test.json';
  const result = await runOptimisationUpdates({
    now: () => date,
    claim: async () => ({ claimed: true, lease: { backend: 'r2' } }), release: async () => {},
    list: async () => [{ key }],
    load: async (entry) => entry === key ? { status: 'publication_verified', verifiedAt: date.toISOString() } : {},
    save: async () => assert.fail('publication already verified; downstream save failed'),
    process: async (entry, value, { save }) => {
      value.status = 'catalogue_updated';
      await save(entry, value);
    },
  });
  assert.deepEqual(result.results, [{ key, status: 'retry_pending',
    intentStatus: 'publication_verified', publicationVerified: true }]);
});


test('website confirmation reconciles the governed public catalogue and preserves curated detail-page copy', async () => {
  const row = { id: 1, slug: 'test', asin: book.asin, description: '<p>New description</p>' };
  const mock = (books, detail = `<html><aside>Different curated copy</aside><meta content="${book.asin}"></html>`) =>
    async (url, init) => {
      if (url === 'https://jonathan-harris.online/api/v1/ebooks.json') {
        assert.equal(init.headers['cache-control'], undefined);
        return Response.json({ books });
      }
      assert.equal(url, 'https://jonathan-harris.online/ebooks/test/');
      return new Response(detail);
    };
  assert.equal(await websiteMatchesOptimisation(intent(), { fetchImpl: mock([row]) }), true);
  for (const books of [[], [{ ...row, id: 9 }], [{ ...row, description: 'Old description' }],
    [row, { ...row, slug: 'other' }]]) {
    assert.equal(await websiteMatchesOptimisation(intent(), { fetchImpl: mock(books) }), false);
  }
  assert.equal(await websiteMatchesOptimisation(intent(), { fetchImpl: mock([row], 'wrong detail identity') }), false);
});

test('already visible catalogue updates do not issue a redundant website rebuild', async () => {
  const value = { ...intent(), details: { description: 'New description' }, status: 'catalogue_updated' };
  let hookCalls = 0;
  const result = await processOptimisation('key', value, deps({
    verifyWebsite: async () => true, rebuild: async () => { hookCalls++; return { ok: true }; },
  }));
  assert.equal(result.status, 'complete');
  assert.equal(hookCalls, 0);
});


test('legacy keyword stages remain unchanged and never count as verified or restart an external action', async () => {
  for (const status of ['publication_verified', 'catalogue_updated', 'website_pending', 'complete']) {
    const value = { ...intent(), status, submission: { published: true }, verifiedAt: date.toISOString() };
    let effects = 0;
    const result = await processOptimisation('key', value, deps({ save: async () => { effects++; },
      publish: async () => { effects++; }, updateCatalogue: async () => { effects++; } }));
    assert.equal(result.status, 'legacy_keyword_evidence_unverified');
    assert.equal(value.status, status);
    assert.equal(effects, 0);
  }
  const value = { ...intent(), status: 'complete', verifiedAt: date.toISOString() };
  const receipt = await runOptimisationUpdates({ now: () => date,
    list: async () => [{ key: 'legacy' }], trackedKeys: ['legacy'], load: async () => value,
    claim: async () => ({ claimed: true, lease: { backend: 'r2' } }), release: async () => {} });
  assert.deepEqual(receipt.results, [{
    key: 'legacy', status: 'legacy_keyword_evidence_unverified', intentStatus: 'complete', publicationVerified: false,
  }]);
});


test('a fresh origin or query variant cannot mask the stale canonical public reader response', async () => {
  const canonical = 'https://jonathan-harris.online/api/v1/ebooks.json';
  const row = { id: 1, slug: 'test', asin: book.asin, description: 'Old description' };
  const fetchImpl = async url => {
    if (!url.includes('/api/')) return new Response(book.asin);
    return Response.json({ books: [{ ...row, description: url === canonical ? row.description : 'New description' }] });
  };
  let purgeCalls = 0, rebuildCalls = 0;
  const value = { ...intent(), details: { description: 'New description' }, status: 'catalogue_updated' };
  const options = deps({ verifyWebsite: (entry) => websiteMatchesOptimisation(entry, { fetchImpl }),
    purge: async ({ files }) => { assert.deepEqual(files, [canonical]); purgeCalls++; },
    rebuild: async () => { rebuildCalls++; return { ok: true }; } });
  assert.equal((await processOptimisation('key', value, options)).status, 'website_pending');
  assert.equal(purgeCalls, 1);
  assert.equal(rebuildCalls, 1);
});


test('holding a mixed intent does not reserve the normal tick for eligible single-lane work', async () => {
  const records = { mixed: { ...intent(), prices: { GBP: '6.99' } }, single: intent() };
  const reservations = [];
  let publishes = 0;
  const options = deps({ publish: async () => { publishes++; return { published: true, errors: [], steps: [] }; } });
  const result = await runOptimisationUpdates({ now: () => date,
    list: async () => Object.keys(records).map(key => ({ key })), load: async (key) => records[key] || null,
    save: async (key) => { if (key === 'research/update-control.json') reservations.push(key); },
    claim: async () => ({ claimed: true, lease: { backend: 'r2' } }), release: async () => {},
    process: (key, value, overrides) => processOptimisation(key, value, { ...options, ...overrides }) });
  assert.deepEqual(result.results.map(x => [x.key, x.status, x.reason]),
    [['mixed', 'needs_attention', 'mixed_metadata_pricing_requires_separate_intents'], ['single', 'submitted', undefined]]);
  assert.equal(reservations.length, 1);
  assert.equal(publishes, 1);
});


test('fresh keyword submission captures transient exact provider transition before the next scheduled poll', async () => {
  const value = intent();
  let reads = 0, publishes = 0, catalogue = 0;
  const saved = [];
  const outcome = await processOptimisation('key', value, deps({
    sync: async () => ++reads === 1
      ? { ...meta, kindleKeywordSlots: slots('old'), keywords: ['old'], description: 'Old description' }
      : { ...meta, bookshelfUpdateStatus: 'live - updates in review' },
    publish: async () => { publishes++; return { published: true, errors: [], steps: [] }; },
    save: async (_key, data) => { saved.push(structuredClone(data)); },
    updateCatalogue: async () => { catalogue++; },
  }));
  assert.equal(outcome.status, 'submitted');
  assert.equal(reads, 2);
  assert.equal(publishes, 1);
  assert.equal(catalogue, 0, 'review acknowledgement alone is not publication');
  assert.equal(saved[0].status, 'submitting');
  assert.equal(saved[1].status, 'submitted');
  assert.equal(saved[1].submissionAcknowledgement, undefined);
  assert.equal(saved[2].submissionAcknowledgement.status, 'live - updates in review');
  assert.equal(saved[2].submissionAcknowledgement.changeId, value.changeId);
});

test('post-action read failure, wrong identity, mismatched slots or live-only read never establish keyword acceptance', async () => {
  const cases = [
    async () => { throw Error('private browser failure'); },
    async () => ({ ...meta, asin: 'B099999999', bookshelfUpdateStatus: 'live - updates in review' }),
    async () => ({ ...meta, kindleKeywordSlots: slots('wrong'), bookshelfUpdateStatus: 'live - updates in review' }),
    async () => ({ ...meta }),
  ];
  for (const readBack of cases) {
    let reads = 0, publishes = 0;
    const value = intent();
    const options = deps({
      sync: async () => ++reads === 1
        ? { ...meta, kindleKeywordSlots: slots('old'), keywords: ['old'], description: 'Old description' }
        : readBack(),
      publish: async () => { publishes++; return { published: true, errors: [], steps: [] }; },
      updateCatalogue: async () => assert.fail('unverified acknowledgement must not update catalogue'),
    });
    assert.equal((await processOptimisation('key', value, options)).status, 'submitted');
    assert.equal(value.submissionAcknowledgement, undefined);
    assert.equal((await processOptimisation('key', value, options)).status, 'verification_delayed');
    assert.equal(publishes, 1);
  }
});

test('new mixed research proposals queue guarded metadata and retain discretionary prices separately', async () => {
  let stored;
  const result = await queueOptimisation('2026-12-21', book, {
    ...proposal, prices: { UK: { status: 'proposed', priceMinor: 699, previousMinor: 649 } },
  }, { load: async () => null, save: async (_key, value) => { stored = structuredClone(value); } });
  assert.equal(result.status, 'prepared');
  assert.equal(result.deferredPricing, true);
  assert.deepEqual(stored.details, { description: 'New description', keywords: ['new'] });
  assert.deepEqual(stored.prices, {});
  assert.deepEqual(stored.deferredPrices, { GBP: '6.99' });
  assert.equal(stored.priceDeferralReason, 'exact_discretionary_pricing_path_unverified');
});

test('new price-only discretionary proposal cannot enter the generic publication wizard', async () => {
  let stored;
  const result = await queueOptimisation('2026-12-21', book, {
    status: 'approved', titleId: 'A123',
    prices: { US: { status: 'proposed', priceMinor: 799, previousMinor: 699 } },
  }, { load: async () => null, save: async (_key, value) => { stored = structuredClone(value); } });
  assert.equal(result.status, 'needs_attention');
  assert.deepEqual(stored.prices, { USD: '7.99' });
  assert.equal(stored.submissionStartedAt, undefined);
});

test('matching keyword slots do not obstruct a genuinely changed approved description', async () => {
  const value = { ...intent(), proposal: { basis: { description: 'Old description', keywords: ['new'] } } };
  const signedIn = { ...meta, description: 'Old description' };
  let submitted;
  const result = await processOptimisation('key', value, deps({
    readBook: async () => ({ ...book, keywords: ['new'] }),
    sync: async () => signedIn,
    publish: async (request) => { submitted = request; return { published: true, errors: [] }; },
  }));
  assert.equal(result.status, 'submitted');
  assert.deepEqual(submitted.details, { description: 'New description' });
  assert.equal(submitted.guardedKindleMetadata, true);
  assert.deepEqual(value.noChangeFields, ['keywords']);
  assert.notEqual(value.changeId, 'change-1');
  assert.equal(value.submissionAcknowledgement, undefined);
});

test('already-matching provider and catalogue fields cause no publish or invented verification', async () => {
  const value = { ...intent(), proposal: { basis: { description: 'New description', keywords: ['new'] } } };
  const result = await processOptimisation('key', value, deps({
    readBook: async () => ({ ...book, description: 'New description', keywords: ['new'] }),
    publish: async () => assert.fail('no-op must not publish'),
    updateCatalogue: async () => assert.fail('no-op must not propagate'),
  }));
  assert.equal(result.status, 'expired');
  assert.equal(result.reason, 'provider_and_catalogue_already_match');
  assert.equal(value.verifiedAt, undefined);
});

test('a matching provider field with stale D1 is not passed off as a new change', async () => {
  const value = { ...intent(), proposal: { basis: { description: 'Old description', keywords: ['new'] } } };
  const result = await processOptimisation('key', value, deps({
    readBook: async () => book,
    sync: async () => ({ ...meta, description: 'Old description' }),
    publish: async () => assert.fail('conflicting D1 needs reconciliation'),
  }));
  assert.equal(result.status, 'conflict');
  assert.equal(result.reason, 'already_matching_provider_field_catalogue_unverified');
});

test('only a typed pre-save rejection reopens a guarded metadata intent for a bounded retry', async () => {
  const value = intent();
  const result = await processOptimisation('key', value, deps({
    publish: async () => { throw new KdpGuardedMetadataPreflightError('private detail', 'metadata_description_fill_unverified'); },
  }));
  assert.equal(result.status, 'preflight_failed');
  assert.equal(value.status, 'prepared');
  assert.equal(value.submissionStartedAt, undefined);
  assert.equal(value.nextAttemptAt, new Date(+date + 30 * 60000).toISOString());
  assert.equal(value.preflight.errorCode, 'metadata_description_fill_unverified');
  assert.doesNotMatch(JSON.stringify(value), /private detail/);
});

test('an early missed Kindle keyword acknowledgement stays eligible for the next existing slot without another Publish', async () => {
  const update = { ...intent(), details: { keywords: ['new'] }, status: 'submitted',
    previousKdp: { verifiedKeywordSlots: slots('old') }, submission: { published: true, errors: [] },
    submissionStartedAt: date.toISOString() };
  let at = new Date(+date + 10 * 60000);
  let inReview = false;
  let reads = 0;
  const options = deps({ now: () => at, publish: async () => assert.fail('must never publish during verification'),
    sync: async () => { reads++; return { ...meta, ...(inReview ? { bookshelfUpdateStatus: 'live - updates in review' } : {}) }; },
    updateCatalogue: async () => assert.fail('acknowledgement is not publication') });
  assert.equal((await processOptimisation('key', update, options)).status, 'awaiting_submission_acknowledgement');
  assert.equal(Date.parse(update.nextVerificationAt), +at + 15 * 60000);
  assert.equal((await processOptimisation('key', update, options)).status, 'verification_delayed');
  at = new Date(+date + 60 * 60000);
  inReview = true;
  assert.equal((await processOptimisation('key', update, options)).status, 'awaiting_publication');
  assert.equal(update.submissionAcknowledgement?.format, 'kindle');
  assert.equal(Date.parse(update.nextVerificationAt), +at + 4 * 3600000);
  assert.equal(reads, 2);
});

test('stale, uncertain and legacy keyword receipts never gain accelerated readback', async () => {
  for (const [edit, age] of [
    [{ status: 'submission_uncertain' }, 10 * 60000],
    [{ previousKdp: {} }, 10 * 60000],
    [{}, 5 * 3600000],
  ]) {
    const update = { ...intent(), details: { keywords: ['new'] }, status: 'submitted',
      previousKdp: { verifiedKeywordSlots: slots('old') }, submission: { published: true, errors: [] },
      submissionStartedAt: date.toISOString(), ...edit };
    const now = new Date(+date + age);
    assert.equal((await processOptimisation('key', update, deps({ now: () => now }))).status,
      'awaiting_submission_acknowledgement');
    assert.equal(Date.parse(update.nextVerificationAt), +now + 4 * 3600000);
  }
});

test('retained in-window price-only intents never fall back to the generic publish wizard', async () => {
  for (const [prices, signedIn] of [
    [{ USD: '6.50' }, { ...meta, listPriceUsd: '6.00' }],
    [{ GBP: '7.49' }, { ...meta, royaltyPlan: '70_PERCENT', fileSizeKb: '350', prices: { GB: '6.99' } }],
  ]) {
    const value = { ...intent(), details: {}, prices };
    let writes = 0;
    const result = await processOptimisation('key', value, deps({
      sync: async () => signedIn,
      load: async () => null,
      publish: async () => { writes++; return { published: true, errors: [] }; },
    }));
    assert.equal(writes, 0);
    assert.equal(result.status, 'needs_attention');
    assert.equal(result.reason, 'exact_discretionary_pricing_path_unverified');
    assert.equal(value.submissionStartedAt, undefined);
    assert.deepEqual(value.prices, prices);
  }
});

test('same-session exact acknowledgement follows durable clicked action, with no duplicate read or publish', async () => {
  const value = intent();
  let refreshes = 0, publishes = 0, reads = 0;
  const saved = [];
  const outcome = await processOptimisation('key', value, deps({
    sync: async () => {
      refreshes++;
      return { ...meta, kindleKeywordSlots: slots('old'), keywords: ['old'], description: 'Old description' };
    },
    publish: async (_request, { afterGuardedPublish }) => {
      publishes++;
      const result = { published: true, errors: [], steps: [{ step: 'publish', success: true, errors: [] }] };
      await afterGuardedPublish(result, async expectedAsin => {
        assert.equal(expectedAsin, book.asin);
        assert.equal(saved.at(-1).status, 'submitted');
        assert.equal(saved.at(-1).submission.published, true);
        reads++;
        return { ...meta, bookshelfUpdateStatus: 'live - updates in review' };
      });
      return result;
    },
    save: async (_key, data) => { saved.push(structuredClone(data)); },
    updateCatalogue: async () => assert.fail('review is not publication'),
  }));
  assert.equal(outcome.status, 'submitted');
  assert.equal(refreshes, 1);
  assert.equal(publishes, 1);
  assert.equal(reads, 1);
  assert.equal(saved.at(-1).submissionAcknowledgement.status, 'live - updates in review');
  assert.deepEqual(saved.at(-1).postPublishObservation, {
    observedAt: date.toISOString(), identity: 'matched', state: 'update_in_review_or_publishing',
    description: 'matched', keywords: 'matched',
  });
});

test('same-session read failure cannot replay Publish and persists only a content-free error code', async () => {
  const value = intent();
  let publishes = 0, refreshes = 0;
  const saved = [];
  const result = { published: true, errors: [], steps: [] };
  const options = deps({
    sync: async () => { refreshes++; return { ...meta, kindleKeywordSlots: slots('old'), description: 'Old description' }; },
    publish: async (_request, { afterGuardedPublish }) => {
      publishes++;
      await afterGuardedPublish(result, async () => { throw Object.assign(Error('PRIVATE CONTENT'), { code: 'bookshelf_coverage_incomplete' }); });
      return result;
    },
    save: async (_key, data) => { saved.push(structuredClone(data)); },
    updateCatalogue: async () => assert.fail('unverified'),
  });
  assert.equal((await processOptimisation('key', value, options)).status, 'submitted');
  assert.equal(saved.at(-1).postPublishObservation.errorCode, 'bookshelf_coverage_incomplete');
  assert.equal(saved.at(-1).submissionAcknowledgement, undefined);
  assert.doesNotMatch(JSON.stringify(saved.at(-1).postPublishObservation), /PRIVATE CONTENT/);
  assert.equal((await processOptimisation('key', value, options)).status, 'verification_delayed');
  assert.equal(publishes, 1);
  assert.equal(refreshes, 1);
});

test('verification retains distinct field outcomes without certifying an unacknowledged keyword change', async () => {
  const value = { ...intent(), status: 'submission_uncertain', submissionStartedAt: date.toISOString() };
  const outcome = await processOptimisation('key', value, deps({
    sync: async () => ({ ...meta, kindleKeywordSlots: slots('wrong') }),
    publish: async () => assert.fail('no repeat action'),
    updateCatalogue: async () => assert.fail('no catalogue mutation'),
  }));
  assert.equal(outcome.status, 'awaiting_submission_acknowledgement');
  assert.deepEqual(value.lastVerificationObservation, {
    observedAt: date.toISOString(), identity: 'matched', state: 'live', description: 'matched', keywords: 'mismatch',
  });
});
