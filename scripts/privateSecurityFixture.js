import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';

// This entry point is only for an ephemeral, network-none CI container.
// No real credentials or operational startup/workers are used.
if (process.argv.length !== 3 || process.argv[2] !== '--isolated-security-fixture' || existsSync('.env')) {
  throw new Error('Isolated security fixture invocation required');
}
const allowedEnvironment = new Set(['PATH', 'HOME', 'HOSTNAME', 'TERM', 'NODE_ENV', 'TZ', 'NODE_VERSION',
  'YARN_VERSION', 'PORT', 'NPM_CONFIG_REGISTRY', 'NPM_CONFIG_AUDIT', 'NPM_CONFIG_FUND',
  'NPM_CONFIG_FETCH_RETRIES', 'NPM_CONFIG_FETCH_RETRY_MINTIMEOUT', 'NPM_CONFIG_FETCH_RETRY_MAXTIMEOUT',
  'NPM_CONFIG_FETCH_TIMEOUT', 'RSS_INIT_ON_BOOT', 'CHROMIUM_PATH', 'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH']);
for (const key of Object.keys(process.env)) {
  if (!allowedEnvironment.has(key)) throw new Error('Unexpected fixture environment');
}
const suite = randomBytes(32).toString('base64url');
const audit = randomBytes(32).toString('base64url');
Object.assign(process.env, {
  NODE_ENV: 'production',
  STATE_BACKEND: 'local',
  ALLOW_EPHEMERAL_STATE: 'true',
  AIMS_API_KEY: suite,
  AUDIT_CALLBACK_TOKEN: audit,
  AIMS_ALLOW_UNAUTHENTICATED_DEV: 'false',
  CLOUDFLARE_PURGE_ALLOW_PUBLIC: 'false',
  BLOTATO_ALLOW_PUBLIC_PUBLISH_HOOKS: 'false',
  AIMS_SAGE_PRIVATE_INGRESS_ENABLED: 'true',
  AIMS_SAGE_LEGACY_INGRESS_ROLLBACK: 'false',
});
const { app } = await import('../server.js');
const { assertAimsIngressContract } = await import('../config/aimsIngressContract.js');
assertAimsIngressContract(process.env, { productionStartup: true });
const server = app.listen(3000, '127.0.0.1');
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const root = 'http://127.0.0.1:3000';
async function check(path, status, { method = 'GET', token, body, expected } = {}) {
  const response = await fetch(root + path, {
    method, redirect: 'manual', signal: AbortSignal.timeout(5000),
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body } : {}),
  });
  assert.equal(response.status, status, path);
  if (expected) assert.ok(expected(await response.json()), path + ' response contract');
  else await response.body?.cancel();
}
try {
  await check('/health', 200, { expected: body => body.ok === true && body.service === 'AIMS' });
  await check('/livez', 200, { expected: body => body.status === 'alive' });
  await check('/tts/status/SAFE-PRIVATE-SCAN-NOT-FOUND', 401);
  await check('/tts/status/SAFE-PRIVATE-SCAN-NOT-FOUND', 401, { token: audit });
  await check('/tts/status/SAFE-PRIVATE-SCAN-NOT-FOUND', 404, { token: suite });
  for (const path of ['/audits/digital-growth/callback', '/audits/seo-aeo-geo/callback',
    '/audits/mobile-ux/callback', '/audits/digital-growth/analysis', '/audits/seo-aeo-geo/analysis']) {
    await check(path, 401, { method: 'POST', body: '{}' });
    await check(path, 400, { method: 'POST', body: '{}', token: audit, expected: body => body.ok === false });
  }
  await check('/cloudflare/purge', 401, { method: 'POST', body: '{}' });
  await check('/blotato/shorts/news-insight/publish-now', 401, { method: 'POST', body: '{}' });
  await check('/.git/config', 404);
  await check('/newsletter/unsubscribe/' + 'X'.repeat(43), 204, { method: 'HEAD' });
  console.log('AIMS isolated private HTTP boundary passed');
} catch (error) {
  server.close();
  throw error;
}
process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
