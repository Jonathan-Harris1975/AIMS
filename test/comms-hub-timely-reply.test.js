import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timelyBusinessReplyAt } from '../services/comms-hub/domain/businessHours.js';

test('first reply targets 30–45 elapsed minutes during the delivery window', () => {
  const receivedAt = '2026-12-18T10:00:00.000Z';
  for (let i = 0; i < 100; i += 1) {
    const due = timelyBusinessReplyAt({ receivedAt, now: receivedAt, seed: String(i) });
    const minutes = (due.getTime() - Date.parse(receivedAt)) / 60_000;
    assert.ok(minutes >= 30 && minutes <= 45);
  }
});

test('aged replies become due promptly rather than restarting the delay', () => {
  const due = timelyBusinessReplyAt({ receivedAt: '2026-12-16T10:00:00Z', now: '2026-12-18T10:00:00Z' });
  assert.equal(due.toISOString(), '2026-12-18T10:01:00.000Z');
});

test('late Friday first replies move to the next London business opening across DST', () => {
  const receivedAt = '2026-10-23T15:50:00Z';
  assert.equal(timelyBusinessReplyAt({ receivedAt, now: receivedAt }).toISOString(), '2026-10-26T09:00:00.000Z');
});
