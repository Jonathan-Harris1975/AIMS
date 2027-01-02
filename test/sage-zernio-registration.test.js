import test from 'node:test';
import assert from 'node:assert/strict';
import { planZernioRegistrations } from '../services/comms-hub/domain/sageZernioRegistration.js';
import { CommsHubWebhookReconcileWorker } from "../services/comms-hub/workers/webhookReconcileWorker.js";
import { reconcileZernioWebhook } from '../services/comms-hub/socialService.js';
import { SAGE_AIMS_PUBLIC_BASE as sage, LEGACY_AIMS_PUBLIC_BASE as old } from '../config/aimsIngressContract.js';

function fixture() {
  const calls = []; const context = { config: { publicBaseUrl: sage, sagePrivateIngressEnabled: false, zernioFamilies: {} }, zernio: {} };
  const rows = {};
  for (const [family, name] of [['meta','AIMS Comms Hub Meta'],['video','AIMS Comms Hub Video']]) {
    context.config.zernioFamilies[family] = { family, enabled: true, webhookName: name, webhookSecret: 'fixture-secret' };
    rows[family] = [{ _id: family + '-one', name, url: old + '/comms-hub/intake/zernio/' + family, isActive: true }, { _id: 'other', name: 'Other', url: 'https://unrelated.example' }];
    context.zernio[family] = { async listWebhooks() { calls.push(['GET',family]); return { webhooks: rows[family] }; },
      async updateWebhook(input) { calls.push(['PUT',family,input._id]); rows[family][0].url = input.url; return { webhook: {} }; },
      async createWebhook() { calls.push(['POST',family]); return { webhook: {} }; } };
  }
  return { context, rows, calls };
}

test('named plan reads both families and selected-but-held SAGE causes zero provider writes', async () => {
  const f = fixture(); const plan = await planZernioRegistrations(f.context);
  assert.equal(plan.ok, true); assert.deepEqual(plan.families.map(row => row.oldCanonicalCount), [1,1]);
  assert.deepEqual(plan.families.map(row => row.unrelatedCount), [1,1]);
  assert.equal(JSON.stringify(plan).includes('unrelated.example'), false);
  const held = await reconcileZernioWebhook({ family: 'meta', context: f.context });
  assert.equal(held.operation, 'held_pending_sage_cutover');
  assert.deepEqual(f.calls.map(row => row[0]), ['GET','GET','GET']);
});

test('selected SAGE updates only exact existing named registration; ambiguity or foreign destination is held', async () => {
  const f = fixture(); f.context.config.sagePrivateIngressEnabled = true;
  await reconcileZernioWebhook({ family: 'meta', context: f.context });
  assert.deepEqual(f.calls, [['GET','meta'],['PUT','meta','meta-one'],['GET','meta']]);
  for (const mutation of [row => { row.url = 'https://foreign.example'; }, row => { row.name = 'Other'; }]) {
    const x = fixture(); x.context.config.sagePrivateIngressEnabled = true; mutation(x.rows.meta[0]);
    await assert.rejects(reconcileZernioWebhook({ family: 'meta', context: x.context }), { code: 'zernio_registration_ambiguous' });
    assert.deepEqual(x.calls,[['GET','meta']]);
  }
});


test('ordinary reconcile worker explicitly reports held, not provider registration success, before selection', async () => {
  const f = fixture(); f.context.config.zernioWebhookReconcileEnabled = true;
  const records = [];
  const worker = new CommsHubWebhookReconcileWorker({ context: f.context, writeLog: async (level, event, data) => records.push({ level,event,data }) });
  const outcome = await worker.runOnce();
  assert.deepEqual(outcome.held, ['meta','video']);
  assert.deepEqual(outcome.succeeded, []);
  assert.equal(records.at(-1).level, 'warn');
  assert.deepEqual(f.calls,[['GET','meta'],['GET','video']]);
});
