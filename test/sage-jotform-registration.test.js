import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileSageJotformRegistrations } from '../services/comms-hub/domain/sageJotformRegistration.js';

const ids = ['262733359026055','260281179574362','262063136008044','262097861889073'];
const sage = 'https://sage.jonathan-harris.online/v1/ingress/aims';
const target = sage + '/comms-hub/intake/jotform';
const legacy = 'https://zeroth-kara-jonathanharris-3296ed37.koyeb.app/comms-hub/intake/jotform';
const healthToken = 'H'.repeat(43);
const params = { apiBaseUrl: 'https://api.jotform.com', apiKey: 'provider-key', healthToken };

function fixture({ failForm, uncertain, invalidHealth } = {}) {
  const calls = [];
  const rows = Object.fromEntries(ids.map((id, index) => [id, [legacy, `https://unrelated.example/internal-${index}`]]));
  rows[ids[0]].push(target);
  const fetchImpl = async (url, init) => {
    if (url === sage + '/comms-hub/health') {
      assert.equal(init.headers.authorization, 'Bearer ' + healthToken);
      assert.equal(init.headers.APIKEY, undefined);
      calls.push(['health']);
      return Response.json({ ok: !invalidHealth, service: 'comms-hub', runtime: { ready: !invalidHealth } });
    }
    assert.equal(init.headers.APIKEY, 'provider-key');
    assert.equal(init.headers.authorization, undefined);
    assert.equal(init.redirect, 'error');
    const match = /^https:\/\/api\.jotform\.com\/form\/(\d+)\/webhooks$/.exec(url);
    assert.ok(match && ids.includes(match[1]));
    const id = match[1]; calls.push([init.method,id]);
    if (id === failForm) return Response.json({ responseCode: 403 }, { status: 403 });
    if (init.method === 'POST') {
      assert.equal(new URLSearchParams(init.body).get('webhookURL'), target);
      rows[id].push(target);
      if (uncertain) throw new Error('ambiguous provider acceptance');
    }
    return Response.json({ responseCode: 200, content: rows[id] });
  };
  return { calls, rows, fetchImpl };
}

test('default plan reads all four exact forms, never writes or discloses unrelated URLs', async () => {
  const f = fixture(); const plan = await reconcileSageJotformRegistrations({ ...params, fetchImpl: f.fetchImpl });
  assert.equal(plan.mode, 'plan');
  assert.deepEqual(plan.forms.map(x => x.formId), ids);
  assert.deepEqual(plan.forms.map(x => x.canonical), [1,0,0,0]);
  assert.equal(f.calls.length, 5);
  assert.equal(JSON.stringify(plan).includes('unrelated.example'), false);
  assert.equal(f.calls.some(([method]) => method === 'POST'), false);
});

test('explicit apply adds only missing canonical registrations after cohort preflight, preserves others and is idempotent', async () => {
  const f = fixture(); const result = await reconcileSageJotformRegistrations({ ...params, apply: true, fetchImpl: f.fetchImpl });
  assert.deepEqual(result.forms.map(x => x.canonical), [1,1,1,1]);
  assert.deepEqual(f.calls.slice(1,5), ids.map(id => ['GET',id]));
  assert.deepEqual(f.calls.filter(([method]) => method === 'POST').map(x => x[1]), ids.slice(1));
  assert.ok(Object.values(f.rows).every(urls => urls.some(url => url === legacy) && urls.length === 3));
  const count = f.calls.filter(([method]) => method === 'POST').length;
  await reconcileSageJotformRegistrations({ ...params, apply: true, fetchImpl: f.fetchImpl });
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, count);
});

test('failed cohort preflight and unready SAGE cause no write; uncertain POST is never blindly retried', async () => {
  for (const options of [{ failForm: ids[3] }, { invalidHealth: true }]) {
    const f = fixture(options);
    await assert.rejects(reconcileSageJotformRegistrations({ ...params, apply: true, fetchImpl: f.fetchImpl }));
    assert.equal(f.calls.some(([method]) => method === 'POST'), false);
  }
  const f = fixture({ uncertain: true });
  await assert.rejects(reconcileSageJotformRegistrations({ ...params, apply: true, fetchImpl: f.fetchImpl }));
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
  const plan = await reconcileSageJotformRegistrations({ ...params, fetchImpl: f.fetchImpl });
  assert.deepEqual(plan.forms.map(x => x.canonical), [1,1,0,0]);
});
