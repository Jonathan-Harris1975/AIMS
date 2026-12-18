import test from 'node:test';
import assert from 'node:assert/strict';
import { inWeeklyWindow, isMondayClosureWindow } from '../services/kdp/weeklyResearch.js';
import { runScheduledOptimisationUpdates } from '../services/kdp/researchWorker.js';
import { saveGuardedKindleOptimisation } from '../services/kdp/engine/kdpMetadataUpdate.ts';

test('one-time Monday metadata window is limited to 21 December in London', () => {
  for (const time of ['12:00', '13:05', '14:05', '14:59']) {
    const date = new Date('2026-12-21T' + time + ':00Z');
    assert.equal(isMondayClosureWindow(date), true);
    assert.equal(inWeeklyWindow(date, 'update'), true);
  }
  for (const date of ['2026-12-21T11:59:59Z', '2026-12-21T15:00:00Z', '2026-12-28T13:05:00Z', '2026-12-14T13:05:00Z']) {
    assert.equal(inWeeklyWindow(new Date(date), 'update'), false);
  }
  assert.equal(inWeeklyWindow(new Date('2026-12-22T13:05:00Z'), 'update'), true);
  assert.equal(inWeeklyWindow(new Date('2026-12-21T13:05:00Z'), 'audit'), true);
});

test('existing Monday verification route uses one bounded research tick with normal update evidence', async () => {
  let researchCalls = 0, updateCalls = 0;
  const now = () => new Date('2026-12-21T13:05:00Z');
  const outcome = await runScheduledOptimisationUpdates({ now,
    research: async ({ updateTick }) => {
      researchCalls++;
      await updateTick({ trackedKeys: ['exact-intent'] });
      return { status: 'pending', researchComplete: false, technicalFailures: 0 };
    },
    update: async (args) => { updateCalls++; assert.deepEqual(args.trackedKeys, ['exact-intent']); return { ok: true, results: [] }; },
  });
  assert.equal(researchCalls, 1);
  assert.equal(updateCalls, 1);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.research.researchComplete, false);
});

test('Monday audit failure stays visible and verification still runs independently', async () => {
  let updateCalls = 0;
  const outcome = await runScheduledOptimisationUpdates({
    now: () => new Date('2026-12-21T13:05:00Z'),
    research: async () => ({ status: 'monday_audit_unavailable' }),
    update: async () => { updateCalls++; return { ok: true }; },
  });
  assert.equal(updateCalls, 1);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.research.status, 'monday_audit_unavailable');
});

test('other days and out of window retain the original verification-only path', async () => {
  for (const stamp of ['2026-12-21T15:20:00Z', '2026-12-28T13:05:00Z', '2026-12-22T13:05:00Z']) {
    const outcome = await runScheduledOptimisationUpdates({
      now: () => new Date(stamp),
      research: async () => assert.fail('must not start research outside one-time Monday window'),
      update: async () => ({ ok: true, status: 'processed' }),
    });
    assert.deepEqual(outcome, { ok: true, status: 'processed' });
  }
});

test('description mismatch blocks the first Save even if generic filler claimed success', async () => {
  const page = {
    url: () => 'https://kdp.amazon.com/en_US/title-setup/kindle/A1234567890123/details',
    waitForFunction: async () => {}, waitForTimeout: async () => {},
    evaluate: async (expression) => typeof expression === 'string'
      ? { filled: ['description'], skipped: [] }
      : 'Unrelated provider description',
    getByRole: () => assert.fail('must not click Save'),
  };
  await assert.rejects(saveGuardedKindleOptimisation(page, 'A1234567890123',
    { description: 'Approved editorial text' }), error => error.code === 'metadata_description_fill_unverified');
});
