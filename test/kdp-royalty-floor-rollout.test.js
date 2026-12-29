import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { KdpClientError } from '../services/kdp/engine/kdpClient.ts';
import { KdpGuardedPricePreflightError } from '../services/kdp/engine/kdpPricingUpdate.ts';
import { buildRoyaltyFloorPlan, reconcileRoyaltyFloor } from '../services/kdp/royaltyFloorRollout.js';

const titleId = 'A1234567890123';
const asin = 'B012345678';
const book = (props = {}) => ({
  titleId, asin, format: 'kindle', title: 'Example', publishingStatus: 'LIVE',
  royaltyPlan: '70_PERCENT', fileSizeKb: '400', listPriceUsd: '7.12',
  prices: { UK: '4.99', US: '7.12' }, ...props,
});
const snapshot = (books = [book()]) => ({ cacheVersion: 3, syncedAt: new Date().toISOString(), books,
  stats: { complete: true, pagesScanned: 1, discoveredRefs: books.length, syncedCount: books.length, skippedCount: 0 } });
const catalogue = () => [{ ebookId: 1, asin, title: 'Example' }];

function parsePricing(selectedRadio, hiddenValue, fileSizeBytes = '409600') {
  const file = fs.readFileSync(path.resolve('services/kdp/engine/browser/parseBookPricing.js'), 'utf8');
  const document = {
    body: { innerText: 'ASIN: B012345678' },
    getElementById: () => null,
    querySelectorAll: () => [],
    querySelector: (selector) => {
      if (selector === 'input[name="data[digital][royalty_rate]-radio"]:checked') {
        return selectedRadio ? { value: selectedRadio } : null;
      }
      if (selector === 'input[type="hidden"][name="data[digital][royalty_rate]"]') {
        return hiddenValue ? { value: hiddenValue } : null;
      }
      if (selector === 'input[name="data[digital][filesize_bytes]"]') {
        return { value: fileSizeBytes };
      }
      return null;
    },
  };
  return vm.runInNewContext('(' + file + ')()', { document });
}

test('KDP pricing parser reads the selected 70% radio but never infers 70% from an unselected option', () => {
  assert.equal(parsePricing('70_PERCENT', '').royaltyPlan, '70_PERCENT');
  assert.equal(parsePricing('35_PERCENT', '').royaltyPlan, '35_PERCENT');
  assert.equal(parsePricing('', '').royaltyPlan, '');
  assert.equal(parsePricing('', '70_PERCENT').royaltyPlan, '70_PERCENT');
  assert.equal(parsePricing('', 'invalid').royaltyPlan, '');
});

test('KDP pricing parser rounds signed-in delivery file bytes up to the next KB', () => {
  assert.equal(parsePricing('70_PERCENT', '', String(400 * 1024 - 1)).fileSizeKb, '400');
  assert.equal(parsePricing('70_PERCENT', '', String(400 * 1024 + 1)).fileSizeKb, '401');
});

test('royalty-floor plan matches the complete D1 catalogue and calculates minimum-price corrections', () => {
  const plan = buildRoyaltyFloorPlan(snapshot(), catalogue());
  assert.equal(plan.total, 1);
  assert.equal(plan.belowFloor, 1);
  assert.equal(plan.unverifiedPlan, 0);
  assert.equal(plan.rows[0].priceMinor, 499);
  assert.equal(plan.rows[0].floorMinor, 647);
  assert.equal(buildRoyaltyFloorPlan(snapshot([book({ prices: { UK: '6.99' } })]), catalogue()).belowFloor, 0);
  assert.equal(buildRoyaltyFloorPlan(snapshot([book({ royaltyPlan: '' })]), catalogue()).unverifiedPlan, 1);
  assert.throws(() => buildRoyaltyFloorPlan(snapshot(), []), /catalogue/);
  assert.throws(() => buildRoyaltyFloorPlan({ syncedAt: '2026-01-01', books: [book()] }, catalogue()), /stale/);
  assert.throws(() => buildRoyaltyFloorPlan(snapshot([book({ asin: 'B000000000' })]), catalogue()), /matched/);
});

function harness({ current = book(), publishResult = { published: true, errors: [], steps: [] }, nowAt = Date.now() } = {}) {
  const saved = new Map();
  const events = [];
  let currentTime = nowAt;
  const deps = {
    now: () => new Date(currentTime), snapshot: async () => snapshot(), persistSnapshot: async () => {},
    catalogue: async () => catalogue(),
    load: async (key) => saved.get(key) || null,
    save: async (key, value) => { saved.set(key, structuredClone(value)); events.push('save:' + key); },
    claim: async () => ({ claimed: true, lease: { backend: 'r2', token: 'test' } }),
    release: async () => {},
    sync: async () => current,
    publish: async (request) => { events.push('publish'); return typeof publishResult === 'function' ? publishResult(request) : publishResult; },
    audit: async () => ({ listings: [{ publicListing: {
      status: 'captured', data: { asin, priceSource: 'kindle_price_element', price: '£6.47' },
    } }] }),
  };
  return { deps, events, saved, advance: (milliseconds) => { currentTime += milliseconds; }, setSync: (bookValue) => { deps.sync = async () => bookValue; } };
}

test('dry run is read-only even with below-floor catalogue prices', async () => {
  const h = harness();
  h.deps.claim = () => { throw new Error('A dry run must not claim the write lease'); };
  const report = await reconcileRoyaltyFloor({ ...h.deps, dryRun: true });
  assert.equal(report.ok, true);
  assert.equal(report.kdpWritesPerformed, false);
  assert.equal(report.belowFloor, 1);
  assert.equal(h.events.length, 0);
});

test('live run saves an exact-title intent before a single UK price submission', async () => {
  const h = harness();
  const report = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(report.kdpWritesPerformed, true);
  assert.equal(report.results[0].status, 'submitted');
  assert.equal(report.results[0].targetMinor, 647);
  assert.ok(h.events.indexOf('save:pricing/royalty-floor/ledger.json') < h.events.indexOf('publish'));
  const ledger = h.saved.get('pricing/royalty-floor/ledger.json');
  assert.equal(ledger.entries[titleId].status, 'submitted');
});

test('unknown royalty selection blocks publication without inventing 70%', async () => {
  const h = harness({ current: book({ royaltyPlan: '' }) });
  const result = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(result.ok, false);
  assert.equal(result.results[0].status, 'blocked');
  assert.ok(!h.events.includes('publish'));
});

test('uncertain submission is never automatically replayed', async () => {
  const h = harness({ publishResult: { published: false, errors: ['button uncertain'], steps: [] } });
  const first = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(first.results[0].status, 'submission_uncertain');
  h.advance(5 * 3600000);
  const next = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(next.results[0].status, 'awaiting_signed_in_price');
  assert.equal(h.events.filter((event) => event === 'publish').length, 1);
});

test('signed-in and public UK price verification completes a submitted correction', async () => {
  const h = harness();
  await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  h.advance(5 * 3600000);
  h.setSync(book({ prices: { UK: '6.47' } }));
  const checked = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(checked.results[0].status, 'verified');
  assert.equal(checked.completed, 1);
  assert.equal(h.events.filter((event) => event === 'publish').length, 1);
});

test('royalty preflight passes exact ASIN to signed-in refresh, not a full Bookshelf rescan', async () => {
  const h = harness();
  const calls = [];
  h.deps.sync = async (id, format, expectedAsin) => {
    calls.push([id, format, expectedAsin]);
    return book();
  };
  await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.deepEqual(calls, [[titleId, 'kindle', asin]]);
  assert.ok(h.events.includes('publish'));
});

test('browser timeout during read-only royalty preflight is reported and retried without publishing', async () => {
  const h = harness();
  let calls = 0;
  h.deps.sync = async () => {
    calls++;
    const error = new Error('private browser text must not be stored');
    error.name = 'TimeoutError';
    throw error;
  };
  const first = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(first.ok, false);
  assert.equal(first.blocked, 1);
  assert.equal(first.kdpWritesPerformed, false);
  assert.equal(first.results[0].reason, 'signed_in_refresh_failed');
  assert.equal(first.results[0].errorCode, 'TimeoutError');
  assert.equal(h.saved.get('pricing/royalty-floor/ledger.json').entries[titleId].status, 'blocked');
  assert.equal(JSON.stringify(h.saved.get('pricing/royalty-floor/ledger.json')).includes('private browser text'), false);
  const next = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(next.ok, false);
  assert.equal(next.blocked, 1);
  assert.equal(calls, 1);
  assert.ok(!h.events.includes('publish'));
});

test('live royalty preflight failure records a failed report without publishing', async () => {
  const h = harness();
  h.deps.snapshot = async () => { throw new Error('snapshot unavailable'); };
  const result = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'preflight_failed');
  assert.equal(result.kdpWritesPerformed, false);
  assert.equal(result.preflightStep, 'read_snapshot');
  assert.equal(h.saved.get('pricing/royalty-floor/latest.json').failureStage, 'signed_in_metadata_plan');
  assert.equal(h.events.includes('publish'), false);
});

test('royalty preflight retains the authenticated refresh failure code without logging provider text', async () => {
  const h = harness();
  h.deps.snapshot = async () => null;
  h.deps.refreshSnapshot = async () => {
    throw new KdpClientError('private browser text', 'bookshelf_pagination_stalled');
  };
  const result = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(result.preflightStep, 'refresh_authenticated_snapshot');
  assert.equal(result.errorCode, 'bookshelf_pagination_stalled');
  assert.equal(result.kdpWritesPerformed, false);
  assert.deepEqual(h.saved.get('pricing/royalty-floor/latest.json'), result);
  assert.doesNotMatch(JSON.stringify(result), /private browser text/);
  assert.equal(h.events.includes('publish'), false);
});

test('live royalty preflight recovers a missing snapshot before claiming the write lease', async () => {
  const h = harness();
  h.deps.snapshot = async () => null;
  let refreshed = 0;
  const result = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false,
    refreshSnapshot: async () => { refreshed++; return snapshot(); } });
  assert.equal(refreshed, 1);
  assert.equal(result.total, 1);
  assert.equal(h.events.includes('publish'), true);
});


test('signed-in completeness and one-to-one Kindle ASIN coverage are mandatory', () => {
  const source = snapshot();
  assert.throws(() => buildRoyaltyFloorPlan({ ...source, stats: { ...source.stats, complete: false } }, catalogue()), /complete Bookshelf/);
  assert.throws(() => buildRoyaltyFloorPlan(snapshot([book(), book({ titleId: 'A1234567890999' })]),
    [...catalogue(), { ebookId: 2, asin: 'B099999999', title: 'Other' }]), /duplicate Kindle/);
  assert.equal(buildRoyaltyFloorPlan(snapshot([book(), book({ titleId: 'A1234567890999', asin: '', publishingStatus: 'Draft' })]), catalogue()).total, 1);
});

test('only a declared selected 70% plan can set an eligible target', () => {
  const r = buildRoyaltyFloorPlan(snapshot([book({ royaltyPlan: 'unknown70', prices: { UK: '4.99' } })]), catalogue());
  assert.equal(r.belowFloor, 0);
  assert.equal(r.rows[0].eligibility, 'unverified_plan');
  assert.equal(buildRoyaltyFloorPlan(snapshot([book({ royaltyPlan: '35_PERCENT' })]), catalogue()).rows[0].eligibility, 'not_on_70_percent');
  assert.equal(buildRoyaltyFloorPlan(snapshot([book({ fileSizeKb: '100000' })]), catalogue()).rows[0].eligibility, 'outside_70_percent_band');
});

test('a failed immediate exact pricing preflight was never a write and can safely retry', async () => {
  const h = harness({ publishResult: () => { throw new KdpGuardedPricePreflightError('private upstream text'); } });
  const before = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(before.ok, false);
  assert.equal(before.kdpWritesPerformed, false);
  assert.equal(before.kdpWriteAttempted, false);
  assert.equal(before.results[0].status, 'blocked');
  assert.equal(JSON.stringify(h.saved.get('pricing/royalty-floor/ledger.json')).includes('private upstream text'), false);
  h.advance(25 * 3600000);
  await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(h.events.filter(x => x === 'publish').length, 2);
});

test('a different signed-in title is never dispatched even if its ASIN matches', async () => {
  const h = harness({ current: book({ titleId: 'A1234567890999' }) });
  const r = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(r.results[0].status, 'blocked');
  assert.equal(h.events.includes('publish'), false);
});

test('a public price above the target is not inferred to be the submitted correction', async () => {
  const h = harness();
  await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  h.advance(5 * 3600000);
  h.setSync(book({ prices: { UK: '6.47' } }));
  h.deps.audit = async () => ({ listings: [{ publicListing: {
    status: 'captured', data: { asin, priceSource: 'kindle_price_element', price: '£6.99' },
  } }] });
  const result = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(result.results[0].status, 'awaiting_public_price');
  assert.equal(result.status, 'publication_pending');
});


test('guarded pricing reason codes persist without provider text or a KDP write', async () => {
  const h = harness({
    publishResult: () => {
      throw new KdpGuardedPricePreflightError(
        'private provider page detail',
        'pricing_identity_content_link_mismatch',
      );
    },
  });
  const report = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  const entry = h.saved.get('pricing/royalty-floor/ledger.json').entries[titleId];
  assert.equal(entry.status, 'blocked');
  assert.equal(entry.errorCode, 'pricing_identity_content_link_mismatch');
  assert.equal(report.kdpWritesPerformed, false);
  assert.doesNotMatch(JSON.stringify(entry), /private provider page detail/);
});

test('blocked preview retains only guarded marketplace and field codes in private pricing evidence', async () => {
  const fieldDrift = { marketFields: ['DE'], nonPriceFields: ['territory'] };
  const probe = [{ marketplace: 'DE', count: 1, visible: true, editable: false, disabled: true,
    providerPricingMode: 'unverified', beforeMinor: 649, afterMinor: 689 }];
  const h = harness({ publishResult: () => {
    throw new KdpGuardedPricePreflightError('sensitive provider detail', 'pricing_other_marketplace_changed', fieldDrift, probe);
  } });
  const report = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(report.kdpWriteAttempted, false);
  assert.equal(report.kdpWritesPerformed, false);
  assert.deepEqual(report.results[0], { titleId, status: 'blocked', targetMinor: 647,
    reason: 'guarded_pricing_preflight_failed', errorCode: 'pricing_other_marketplace_changed', fieldDrift });
  const ledger = h.saved.get('pricing/royalty-floor/ledger.json');
  assert.deepEqual(ledger.entries[titleId].fieldDrift, fieldDrift);
  assert.deepEqual(ledger.entries[titleId].storefrontPriceProbe, probe);
  assert.equal(report.results[0].storefrontPriceProbe, undefined);
  assert.doesNotMatch(JSON.stringify({ report, ledger }), /sensitive provider detail/);
});

test('Monday royalty tick moves past proven title-local price drift, submits at most once and retains blockers', async () => {
  const rows = [book(), book({ titleId: 'A1234567890124', asin: 'B012345679' }),
    book({ titleId: 'A1234567890125', asin: 'B012345670' })];
  const h = harness();
  h.deps.snapshot = async () => snapshot(rows);
  h.deps.catalogue = async () => rows.map((row, i) => ({ ebookId: i + 1, asin: row.asin, title: row.title }));
  h.deps.sync = async (id) => rows.find(row => row.titleId === id);
  const inspected = [];
  h.deps.publish = async ({ titleId: id }) => {
    inspected.push(id);
    if (id === titleId) throw new KdpGuardedPricePreflightError('local price preview drift', 'pricing_other_marketplace_changed',
      { marketFields: ['DE'], nonPriceFields: [] });
    return { published: true, errors: [] };
  };
  const report = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.deepEqual(inspected, rows.slice(0, 2).map(row => row.titleId));
  assert.deepEqual(report.results.map(row => row.status), ['blocked', 'submitted']);
  assert.equal(report.kdpWritesPerformed, true);
  assert.equal(report.ok, false); // the blocked title must not be hidden
});

test('Monday royalty preflight cap is three and unknown publish outcomes stop further attempts', async () => {
  const rows = Array.from({ length: 4 }, (_, i) => book({ titleId: 'A123456789012' + (i + 3), asin: 'B01234567' + (i + 1) }));
  for (const uncertain of [false, true]) {
    const h = harness();
    h.deps.snapshot = async () => snapshot(rows);
    h.deps.catalogue = async () => rows.map((row, i) => ({ ebookId: i + 1, asin: row.asin, title: row.title }));
    h.deps.sync = async id => rows.find(row => row.titleId === id);
    let calls = 0;
    h.deps.publish = async () => {
      calls++;
      if (uncertain) throw Error('lost response');
      throw new KdpGuardedPricePreflightError('preview drift', 'pricing_other_marketplace_changed',
        { marketFields: ['DE'], nonPriceFields: [] });
    };
    const report = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
    assert.equal(calls, uncertain ? 1 : 3);
    assert.equal(report.kdpWriteAttempted, uncertain);
    assert.equal(report.kdpWritesPerformed, false);
  }
});

test('a USD-primary correction requires durable USD evidence and verified public prices in both currencies', async () => {
  const h = harness({ current: book({ homeMarketplace: 'Amazon.com' }), publishResult: async request => {
    assert.equal(request.homeMarketplace, 'Amazon.com');
    await request.recordLinkedConversions([{ marketplace: 'US', beforeMinor: 712, afterMinor: 899, providerPricingMode: 'primary' }]);
    return { published: true, errors: [] };
  } });
  await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(h.saved.get('pricing/royalty-floor/ledger.json').entries[titleId].linkedConversions[0].afterMinor, 899);
  h.advance(5 * 3600000);
  h.setSync(book({ prices: { UK: '6.47', US: '8.99' }, listPriceUsd: '8.99' }));
  let usPrice = '$7.12';
  const markets = [];
  h.deps.audit = async (_, { marketplace }) => {
    markets.push(marketplace);
    return { listings: [{ publicListing: { status: 'captured', data: { asin, priceSource: 'kindle_price_element',
      price: marketplace === 'US' ? usPrice : '£6.47' } } }] };
  };
  const pending = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(pending.results[0].status, 'awaiting_public_us_price');
  assert.deepEqual(markets, ['UK', 'US']);
  usPrice = '$8.99';
  const accepted = await reconcileRoyaltyFloor({ ...h.deps, dryRun: false });
  assert.equal(accepted.results[0].status, 'verified');
  assert.equal(h.events.filter(event => event === 'publish').length, 1);
});
