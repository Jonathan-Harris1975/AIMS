const SAGE_CALLBACK_BASE = 'https://sage.jonathan-harris.online/v1/ingress/aims';
const LEGACY_CALLBACK_BASE = 'https://zeroth-kara-jonathanharris-3296ed37.koyeb.app';
const ANALYSIS_TYPES = new Set(['seo-aeo-geo', 'digital-growth']);

// Derive the polling receipt from the selected public callback contract, never
// from reverse-proxy Host or X-Forwarded-Proto in production.
export function auditPublicStatusUrl(req, auditType, sessionId, env = process.env) {
  if (!ANALYSIS_TYPES.has(auditType) || !/^[A-Za-z0-9_-]{1,120}$/.test(sessionId || '')) {
    throw Object.assign(new Error('Invalid audit polling identity'), { status: 400 });
  }
  const configured = String(env.AUDIT_CALLBACK_BASE_URL || env.APP_URL || '').trim().replace(/\/+$/, '');
  const production = String(env.NODE_ENV || '').toLowerCase() === 'production';
  if (production && ![SAGE_CALLBACK_BASE, LEGACY_CALLBACK_BASE].includes(configured)) {
    throw Object.assign(new Error('Audit callback origin is unverified'), { status: 503 });
  }
  const base = configured || `${req.protocol}://${req.get('host')}`;
  return `${base}/audits/${auditType}/analysis/${encodeURIComponent(sessionId)}`;
}
