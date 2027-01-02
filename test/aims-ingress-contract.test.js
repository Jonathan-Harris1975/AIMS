import test from 'node:test';
import assert from 'node:assert/strict';
import { assertAimsIngressContract, SAGE_AIMS_PUBLIC_BASE as sage, LEGACY_AIMS_PUBLIC_BASE as legacy } from '../config/aimsIngressContract.js';

const selected = { NODE_ENV: 'production', AIMS_SAGE_PRIVATE_INGRESS_ENABLED: 'true', AIMS_SAGE_LEGACY_INGRESS_ROLLBACK: 'false',
  COMMS_HUB_PUBLIC_BASE_URL: sage, AUDIT_CALLBACK_BASE_URL: sage, NEWSLETTER_CONFIRMATION_BASE_URL: 'https://confirm.jonathan-harris.online', APP_URL: 'https://jonathan-harris.online' };

test('strict production SAGE ingress requires exact callback, communications and branded confirmation origins', () => {
  assert.doesNotThrow(() => assertAimsIngressContract(selected));
  for (const mismatch of [{ COMMS_HUB_PUBLIC_BASE_URL: legacy }, { AUDIT_CALLBACK_BASE_URL: sage + '/' }, { NEWSLETTER_CONFIRMATION_BASE_URL: sage },
    { APP_URL: legacy }, { AIMS_SAGE_LEGACY_INGRESS_ROLLBACK: 'true' }, { AIMS_SAGE_PRIVATE_INGRESS_ENABLED: 'TRUE' }]) {
    assert.throws(() => assertAimsIngressContract({ ...selected, ...mismatch }, { productionStartup: true }), /ingress/);
  }
});

test('production startup permits exact staged legacy only when explicitly selected; nonproduction fixtures stay independent', () => {
  const held = { ...selected, AIMS_SAGE_PRIVATE_INGRESS_ENABLED: 'false' };
  assert.doesNotThrow(() => assertAimsIngressContract(held, { productionStartup: true }));
  assert.throws(() => assertAimsIngressContract({ ...held, COMMS_HUB_PUBLIC_BASE_URL: legacy }, { productionStartup: true }));
  const rollback = { ...held, AIMS_SAGE_LEGACY_INGRESS_ROLLBACK: 'true', COMMS_HUB_PUBLIC_BASE_URL: legacy, AUDIT_CALLBACK_BASE_URL: legacy };
  assert.doesNotThrow(() => assertAimsIngressContract(rollback, { productionStartup: true }));
  assert.throws(() => assertAimsIngressContract({ ...rollback, AUDIT_CALLBACK_BASE_URL: 'https://unknown.example' }));
  assert.doesNotThrow(() => assertAimsIngressContract({ NODE_ENV: 'test', COMMS_HUB_PUBLIC_BASE_URL: 'https://fixture.example' }, { productionStartup: true }));
});
