import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { startLegacyUnsubscribeRedirect } from '../services/newsletter/legacyUnsubscribeRedirect.js';

const token = 'aB_0-'.repeat(8) + 'xYz';

test('disabled legacy redirect does not start a listener', () => {
  for (const value of [undefined, 'false', '1', 'TRUE']) {
    assert.equal(startLegacyUnsubscribeRedirect({ env: { AIMS_LEGACY_UNSUBSCRIBE_REDIRECT_ENABLED: value } }), undefined);
  }
});

test('the actual dedicated listener redirects only strict stripped GET or HEAD token paths', async t => {
  const reports = [];
  const state = startLegacyUnsubscribeRedirect({ env: { AIMS_LEGACY_UNSUBSCRIBE_REDIRECT_ENABLED: 'true' }, host: '127.0.0.1', port: 0, report: value => reports.push(value) });
  await once(state.listener, 'listening');
  t.after(() => state.stop());
  const port = state.listener.address().port;
  const call = (path, method = 'GET', headers = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, response => {
      response.resume();
      response.on('end', () => resolve(response));
    });
    req.on('error', reject); req.end();
  });
  for (const method of ['GET', 'HEAD']) {
    const response = await call('/' + token, method);
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, 'https://confirm.jonathan-harris.online/newsletter/unsubscribe/' + token);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
  }
  for (const path of ['/', '/health', '/livez', '/ops/health', '/newsletter/unsubscribe/' + token, '/' + token + '?x=1', '/' + token + '/', '/%61' + token.slice(1), '//' + token]) {
    const response = await call(path);
    assert.equal(response.statusCode, 404, path);
    assert.equal(response.headers.location, undefined);
  }
  assert.equal((await call('/' + token, 'POST')).statusCode, 404);
  assert.equal((await call('/' + token, 'DELETE')).statusCode, 404);
  assert.deepEqual(reports, ['listener_ready']);
  assert.equal(JSON.stringify(reports).includes(token), false);
});
