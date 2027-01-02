import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPublicStatusUrl } from '../audits/utils/auditPublicStatusUrl.js';

const request = { protocol: 'http', get: () => 'untrusted-relay.internal:3000' };
const Sage = 'https://sage.jonathan-harris.online/v1/ingress/aims';
test('both production analysis receipts use canonical selected SAGE domain, never relay Host', () => {
  for (const type of ['seo-aeo-geo', 'digital-growth']) {
    assert.equal(auditPublicStatusUrl(request, type, 'audit-safe_01', { NODE_ENV: 'production', AUDIT_CALLBACK_BASE_URL: Sage }), `${Sage}/audits/${type}/analysis/audit-safe_01`);
  }
});
test('reject unverified production origin and path or session traversal', () => {
  assert.throws(() => auditPublicStatusUrl(request, 'seo-aeo-geo', 'safe', { NODE_ENV: 'production' }), /origin is unverified/);
  assert.throws(() => auditPublicStatusUrl(request, 'seo-aeo-geo', 'safe', { NODE_ENV: 'production', AUDIT_CALLBACK_BASE_URL: 'https://evil.example' }), /origin is unverified/);
  for (const id of ['../../evil', 'x%2fy', 'x y', 'x'.repeat(121)]) {
    assert.throws(() => auditPublicStatusUrl(request, 'digital-growth', id,
      { NODE_ENV: 'production', AUDIT_CALLBACK_BASE_URL: Sage }), /polling identity/);
  }
  assert.throws(() => auditPublicStatusUrl(request, 'mobile-ux', 'safe', { NODE_ENV: 'production', AUDIT_CALLBACK_BASE_URL: Sage }), /polling identity/);
});
