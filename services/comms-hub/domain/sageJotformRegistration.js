// Fixed ecosystem forms only. Plan by default; explicit apply creates only
// missing canonical SAGE registrations. Never remove existing webhooks here.
import { COMMS_HUB_FORM_ROUTES } from '../config.js';

const SAGE = 'https://sage.jonathan-harris.online/v1/ingress/aims';
const TARGET = SAGE + '/comms-hub/intake/jotform';
const LEGACY = 'https://zeroth-kara-jonathanharris-3296ed37.koyeb.app/comms-hub/intake/jotform';
const ORIGINS = new Set(['https://api.jotform.com', 'https://eu-api.jotform.com']);
const FORMS = Object.freeze(['262733359026055', '260281179574362', '262063136008044', '262097861889073']);
const failure = code => Object.assign(new Error(code), { code });

async function boundedJson(response, maximum = 262144) {
  if (!response.body || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) throw failure('registration_response_invalid');
  const reader = response.body.getReader();
  let total = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) throw failure('registration_response_invalid');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { throw failure('registration_response_invalid'); }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function inventory(payload) {
  if (!payload || !Number.isInteger(Number(payload.responseCode)) || ![200, 201].includes(Number(payload.responseCode)) ||
      !payload.content || typeof payload.content !== 'object') throw failure('registration_inventory_invalid');
  const urls = Object.values(payload.content);
  if (urls.length > 100 || urls.some(value => typeof value !== 'string' || value.length > 4096)) throw failure('registration_inventory_invalid');
  const canonical = urls.filter(value => value === TARGET).length;
  const legacy = urls.filter(value => value === LEGACY).length;
  const legacyVariants = urls.filter(value => {
    try { return value !== LEGACY && new URL(value).origin === new URL(LEGACY).origin; } catch { return false; }
  }).length;
  if (canonical > 1 || legacy > 1) throw failure('registration_duplicate_requires_review');
  return { counts: { canonical, legacy, legacyVariants, other: urls.length - canonical - legacy - legacyVariants },
    preserved: urls.filter(value => value !== TARGET).sort() };

}

export async function reconcileSageJotformRegistrations({ apiBaseUrl, apiKey, healthToken, apply = false, fetchImpl = fetch } = {}) {
  const provider = String(apiBaseUrl || '').replace(/\/+$/, '');
  if (!ORIGINS.has(provider) || typeof apiKey !== 'string' || !apiKey || !/^[A-Za-z0-9_-]{43,128}$/.test(healthToken || '') ||
      typeof apply !== 'boolean' || FORMS.some(id => !Object.hasOwn(COMMS_HUB_FORM_ROUTES, id))) throw failure('registration_configuration_invalid');
  const ready = await fetchImpl(SAGE + '/comms-hub/health', { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { accept: 'application/json', authorization: `Bearer ${healthToken}` } });
  const health = await boundedJson(ready);
  if (!ready.ok || health?.ok !== true || health?.service !== 'comms-hub' || health?.runtime?.ready !== true) throw failure('registration_sage_not_ready');
  async function request(id, method) {
    const body = method === 'POST' ? new URLSearchParams({ webhookURL: TARGET }).toString() : undefined;
    const response = await fetchImpl(`${provider}/form/${id}/webhooks`, { method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { accept: 'application/json', APIKEY: apiKey, ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, ...(body ? { body } : {}) });
    const payload = await boundedJson(response);
    if (!response.ok || ![200, 201].includes(Number(payload?.responseCode))) throw failure('registration_provider_refused');
    return payload;
  }
  const plan = [];
  // Verify the full cohort before the first mutation.
  for (const id of FORMS) plan.push({ formId: id, lane: COMMS_HUB_FORM_ROUTES[id].key, ...inventory(await request(id, 'GET')).counts });
  if (!apply) return { ok: true, mode: 'plan', forms: plan };
  const result = [];
  for (const entry of plan) {
    // Refresh exact registration immediately before any write; no blind retry.
    const before = inventory(await request(entry.formId, 'GET'));
    if (!before.counts.canonical) await request(entry.formId, 'POST');
    const after = inventory(await request(entry.formId, 'GET'));
    if (after.counts.canonical !== 1 || JSON.stringify(after.preserved) !== JSON.stringify(before.preserved)) throw failure('registration_post_readback_mismatch');
    result.push({ formId: entry.formId, lane: entry.lane, ...after.counts, operation: before.counts.canonical ? 'already_registered' : 'registered' });
  }
  return { ok: true, mode: 'apply', forms: result };
}
