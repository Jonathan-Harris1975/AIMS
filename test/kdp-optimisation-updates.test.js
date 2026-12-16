import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

test('price plus keyword intent writes verifiedKeywordSlots from the signed-in readback at submission', async () => {
  const value = { ...intent(), details: { keywords: ['new'] }, prices: { USD: '6.50' }, status: 'prepared',
    createdAt: date.toISOString() };
  let published = false;
  let syncReads = 0;
  const result = await processOptimisation('key', value, deps({
    sync: async () => {
      syncReads++;
      return { ...meta, listPriceUsd: '6.00', kindleKeywordSlots: slots('old') };
    },
    publish: async () => { published = true; return { published: true, errors: [], steps: [] }; },
  }));
  assert.equal(result.status, 'submitted');
  assert.equal(published, true);
  assert.equal(syncReads, 1);
  assert.deepEqual(value.previousKdp.verifiedKeywordSlots, slots('old'));
});

test('price plus keyword submission completes through slot acknowledgement instead of deadlocking', async () => {
  const value = { ...intent(), details: { keywords: ['new'] }, prices: { USD: '6.50' }, status: 'submitted',
    previousKdp: { verifiedKeywordSlots: slots('old') },
    submission: { published: true, errors: [] }, submissionStartedAt: date.toISOString() };
  let catalogueWrites = 0;
  const options = deps({ updateCatalogue: async () => { catalogueWrites++; return { status: 'updated' }; },
    audit: async () => ({ listings: [{ publicListing: { status: 'captured', data: { asin: book.asin, priceSource: 'kindle_price_element', price: '$6.50' } } }] }),
    purge: async () => {}, rebuild: async () => ({ ok: true }), verifyWebsite: async () => true });
  const inReview = { ...meta, bookshelfUpdateStatus: 'live - updates in review' };
  assert.equal((await processOptimisation('key', value, { ...options,
    sync: async () => inReview })).status, 'awaiting_publication');
  assert.equal(value.submissionAcknowledgement.changeId, 'change-1');
  delete value.nextVerificationAt;
  assert.equal((await processOptimisation('key', value, { ...options,
    sync: async () => ({ ...meta, listPriceUsd: '6.50' }) })).status, 'complete');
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
  const value = { ...intent(), prices: { GBP: '6.52' } };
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
  const value = { ...intent(), prices: { GBP: '6.99' } };
  let published = false;
  const result = await processOptimisation('key', value, deps({
    sync: async () => ({ ...meta, royaltyPlan: '70_PERCENT', prices: { GB: '6.99' } }),
    publish: async () => { published = true; },
  }));
  assert.equal(result.status, 'conflict');
  assert.equal(value.reason, 'royalty_floor_invalid');
  assert.equal(published, false);
});

test('prepared KDP metadata update passes exact identity to the signed-in refresh', async () => {
  const calls = [];
  const value = intent();
  const result = await processOptimisation('key', value, deps({
    sync: async (titleId, format, asin) => {
      calls.push([titleId, format, asin]);
      return meta;
    },
    publish: async () => ({ published: true, errors: [], steps: [] }),
  }));
  assert.equal(result.status, 'submitted');
  assert.deepEqual(calls, [['A123', 'kindle', 'B012345678']]);
  // The exact readback matters: dropping kindleKeywordSlots from a metadata-only
  // refresh must block submission, not merely record the call shape.
  const valueNoSlots = intent();
  const resultNoSlots = await processOptimisation('key', valueNoSlots, deps({
    sync: async () => ({ ...meta, kindleKeywordSlots: undefined }),
    publish: async () => ({ published: true, errors: [], steps: [] }),
  }));
  assert.equal(resultNoSlots.status, 'keyword_slots_unverified');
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
    async url => new URL(url).pathname === '/api/v1/ebooks.json'
      ? Response.json({ books }) : new Response(detail);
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
    purge: async () => {},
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
