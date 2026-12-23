import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { reconcileRoyaltyFloor } from '../services/kdp/royaltyFloorRollout.js';
import { KdpGuardedPricePreflightError } from '../services/kdp/engine/kdpPricingUpdate.ts';
import { saveGuardedKindleOptimisation, readGuardedKindleSave } from '../services/kdp/engine/kdpMetadataUpdate.ts';

const ledgerKey = 'pricing/royalty-floor/ledger.json';
const stamp = '2026-12-21T12:05:00Z';
const rows = Array.from({ length: 4 }, (_, i) => ({
  titleId: 'A123456789012' + i, asin: 'B01234567' + i, format: 'kindle',
  title: 'Fixture ' + i, publishingStatus: 'LIVE', royaltyPlan: '70_PERCENT',
  fileSizeKb: '400', prices: { UK: '4.99', US: '7.12' },
}));
const ids = rows.map(row => row.titleId);
const compliant = row => ({ ...row, prices: { ...row.prices, UK: '6.47' } });
const drift = (nonPriceFields = []) => new KdpGuardedPricePreflightError(
  'fixture drift', 'pricing_other_marketplace_changed', { marketFields: ['DE'], nonPriceFields });
const forbidden = () => assert.fail('unexpected external operation');

function fixture({ refresh = row => row, publish = () => ({ published: true, errors: [] }) } = {}) {
  const saved = new Map();
  const inspected = [], dispatched = [];
  let time = Date.parse(stamp);
  const deps = {
    dryRun: false, now: () => new Date(time),
    snapshot: async () => ({ cacheVersion: 3, syncedAt: stamp, books: rows,
      stats: { complete: true, pagesScanned: 1, discoveredRefs: rows.length,
        syncedCount: rows.length, skippedCount: 0 } }),
    catalogue: async () => rows.map((row, i) => ({ ebookId: i + 1, asin: row.asin, title: row.title })),
    refreshSnapshot: forbidden, persistSnapshot: forbidden, audit: forbidden,
    claim: async () => ({ claimed: true, lease: { backend: 'r2', token: 'fixture' } }),
    release: async () => {},
    load: async key => structuredClone(saved.get(key) || null),
    save: async (key, value) => { saved.set(key, structuredClone(value)); },
    sync: async (id, format, asin) => {
      const row = rows.find(r => r.titleId === id);
      assert.equal(format, 'kindle');
      assert.equal(asin, row.asin);
      inspected.push(id);
      return refresh(row);
    },
    publish: async request => {
      dispatched.push(request.titleId);
      const intent = saved.get(ledgerKey).entries[request.titleId];
      assert.equal(intent.status, 'submitting');
      assert.equal(intent.asin, request.asin);
      assert.equal(intent.targetMinor, 647);
      assert.equal(request.targetMinor, 647);
      assert.equal(request.previousMinor, 499);
      return publish(request);
    },
  };
  return { deps, saved, inspected, dispatched, advance: ms => { time += ms; },
    run: () => reconcileRoyaltyFloor(deps) };
}

test('compliant refresh continues to the next title without consuming a submission', async () => {
  const h = fixture({ refresh: row => row === rows[0] ? compliant(row) : row });
  const report = await h.run();
  assert.deepEqual(h.inspected, ids.slice(0, 2));
  assert.deepEqual(h.dispatched, [ids[1]]);
  assert.deepEqual(report.results.map(r => r.status), ['verified_without_change', 'submitted']);
  assert.equal(h.saved.get(ledgerKey).entries[ids[0]].reason, 'already_at_floor');
  assert.equal(report.kdpWriteAttempted, true);
});

test('compliant refreshes count toward the three-candidate cap, without writing', async () => {
  const h = fixture({ refresh: row => row === rows[3] ? row : compliant(row) });
  const report = await h.run();
  assert.deepEqual(h.inspected, ids.slice(0, 3));
  assert.deepEqual(h.dispatched, []);
  assert.equal(h.saved.get(ledgerKey).lastSubmissionAt, null);
  assert.equal(report.kdpWriteAttempted, false);
});

test('compliant refresh and proven local drift allow exactly one later submission', async () => {
  const h = fixture({ refresh: row => row === rows[0] ? compliant(row) : row,
    publish: ({ titleId }) => { if (titleId === ids[1]) throw drift(); return { published: true }; } });
  const report = await h.run();
  assert.deepEqual(h.inspected, ids.slice(0, 3));
  assert.deepEqual(h.dispatched, ids.slice(1, 3));
  assert.deepEqual(report.results.map(r => r.status), ['verified_without_change', 'blocked', 'submitted']);
  assert.equal(report.ok, false);
  assert.equal(report.blocked, 1);
});

test('non-price drift stops dispatch and restores the submission timestamp', async () => {
  const h = fixture({ publish: () => { throw drift(['territory']); } });
  const report = await h.run();
  assert.deepEqual(h.inspected, [ids[0]]);
  assert.deepEqual(h.dispatched, [ids[0]]);
  assert.equal(report.kdpWriteAttempted, false);
  assert.equal(h.saved.get(ledgerKey).lastSubmissionAt, null);
});

for (const code of ['auth_required', 'TimeoutError']) {
  test('provider refresh failure stops remaining candidates: ' + code, async () => {
    const h = fixture({ refresh: () => { throw Object.assign(new Error('fixture'), { code }); } });
    const report = await h.run();
    assert.deepEqual(h.inspected, [ids[0]]);
    assert.deepEqual(h.dispatched, []);
    const entry = h.saved.get(ledgerKey).entries[ids[0]];
    assert.equal(entry.errorCode, code);
    assert.equal(entry.nextAttemptAt, '2026-12-22T12:05:00.000Z');
    assert.equal(report.ok, false);
  });
}

for (const publish of [() => { throw new Error('lost acknowledgement'); }, () => ({ published: false })]) {
  test('uncertain publication stops the tick and cannot replay the same title', async () => {
    const h = fixture({ publish });
    const first = await h.run();
    assert.equal(first.results[0].status, 'submission_uncertain');
    assert.equal(first.kdpWriteAttempted, true);
    assert.equal(first.kdpWritesPerformed, false);
    assert.deepEqual(h.dispatched, [ids[0]]);
    h.advance(5 * 3600000);
    await h.run();
    assert.deepEqual(h.dispatched, ids.slice(0, 2));
    assert.equal(h.saved.get(ledgerKey).entries[ids[0]].status, 'submission_uncertain');
  });
}

test('intent persistence failure prevents publication', async () => {
  const h = fixture();
  h.deps.save = async () => { throw new Error('ledger unavailable'); };
  await assert.rejects(h.run(), /ledger unavailable/);
  assert.deepEqual(h.dispatched, []);
});

test('active cooldown and unavailable lease prevent publication', async () => {
  const h = fixture();
  h.saved.set(ledgerKey, { version: 1, entries: {}, lastSubmissionAt: stamp });
  await h.run();
  assert.deepEqual(h.inspected, []);
  h.deps.claim = async () => ({ claimed: false });
  assert.equal((await h.run()).status, 'already_running');
  assert.deepEqual(h.dispatched, []);
});

function descriptionPage(values) {
  let evaluations = 0;
  let actionCalls = 0;
  const stop = new Error('fixture reached Save boundary');
  const page = {
    url: () => 'https://kdp.amazon.com/en_US/title-setup/kindle/' + ids[0] + '/details',
    waitForFunction: async () => {}, waitForTimeout: async () => {},
    evaluate: async expression => {
      if (typeof expression === 'string') {
        return evaluations++ === 0 ? { filled: ['description'], skipped: [] } : 100;
      }
      return vm.runInNewContext('(' + expression.toString() + ')()', {
        document: { querySelectorAll: () => values.map(value => ({ value })) },
      });
    },
    getByRole: () => { actionCalls++; throw stop; },
  };
  return { page, stop, calls: () => actionCalls };
}

for (const [name, values, requested] of [
  ['missing', [], 'Approved text'],
  ['duplicate', ['Approved text', 'Approved text'], 'Approved text'],
  ['mismatch', ['Unrelated text'], 'Approved text'],
  ['empty', [''], ''],
]) {
  test('guarded description refuses ' + name + ' before Save', async () => {
    const h = descriptionPage(values);
    await assert.rejects(saveGuardedKindleOptimisation(h.page, ids[0], { description: requested }),
      error => error.code === 'metadata_description_fill_unverified');
    assert.equal(h.calls(), 0);
  });
}

test('guarded description accepts equivalent HTML up to the isolated Save boundary', async () => {
  const h = descriptionPage(['<p>Approved &amp; verified</p>']);
  await assert.rejects(saveGuardedKindleOptimisation(h.page, ids[0], { description: 'Approved & verified' }),
    error => error === h.stop);
  assert.equal(h.calls(), 1);
});


test('guarded Kindle save tolerates a delayed exact keyword readback without retrying any action', async () => {
  const titleId = ids[0];
  const approved = { keywords: ['first', 'second'] };
  const stale = { titleId, format: 'kindle', keywords: ['old'], kindleKeywordSlots: ['old', '', '', '', '', '', ''] };
  const fresh = { ...stale, kindleKeywordSlots: ['first', 'second', '', '', '', '', ''] };
  let reads = 0;
  const result = await readGuardedKindleSave(async () => ++reads === 1 ? stale : fresh, titleId, approved);
  assert.equal(reads, 2);
  assert.equal(result.verified, true);
  assert.deepEqual(result.book, fresh);
});

test('guarded Kindle save stops after three stale reads and never accepts incomplete or wrong identity', async () => {
  const titleId = ids[0];
  const changes = { keywords: ['approved'] };
  const stale = { titleId, format: 'kindle', keywords: ['old'], kindleKeywordSlots: ['old', '', '', '', '', '', ''] };
  let reads = 0;
  assert.equal((await readGuardedKindleSave(async () => { reads++; return stale; }, titleId, changes)).verified, false);
  assert.equal(reads, 3);
  for (const wrong of [null, { ...stale, titleId: ids[1] }, { ...stale, format: 'paperback' }]) {
    reads = 0;
    assert.equal((await readGuardedKindleSave(async () => { reads++; return wrong; }, titleId, changes)).verified, false);
    assert.equal(reads, 1);
  }
  assert.equal((await readGuardedKindleSave(async () => ({ ...stale, keywords: ['approved'], kindleKeywordSlots: ['approved'] }), titleId, changes)).verified, false);
  const failure = new Error('provider read failure');
  await assert.rejects(readGuardedKindleSave(async () => { throw failure; }, titleId, changes), error => error === failure);
});
