export const SAGE_AIMS_PUBLIC_BASE = 'https://sage.jonathan-harris.online/v1/ingress/aims';
export const LEGACY_AIMS_PUBLIC_BASE = 'https://zeroth-kara-jonathanharris-3296ed37.koyeb.app';
export const NEWSLETTER_BRANDED_BASE = 'https://confirm.jonathan-harris.online';

// Production startup is canonical by default. During the ordered replacement
// only an explicit, exact historical rollback can keep the original callbacks.
// Strict SAGE mode never falls back, including on transport/provider failure.
export function assertAimsIngressContract(env = process.env, { productionStartup = false } = {}) {
  const strict = env.AIMS_SAGE_PRIVATE_INGRESS_ENABLED === 'true';
  const rollback = env.AIMS_SAGE_LEGACY_INGRESS_ROLLBACK === 'true';
  const production = ['production', 'prod'].includes(String(env.NODE_ENV || '').toLowerCase());
  if (!strict && !rollback && !(production && productionStartup)) return;
  if ((strict && rollback) || [env.AIMS_SAGE_PRIVATE_INGRESS_ENABLED, env.AIMS_SAGE_LEGACY_INGRESS_ROLLBACK].some(value =>
    value !== undefined && value !== 'true' && value !== 'false')) throw new Error('AIMS ingress selection is invalid');
  const expected = rollback ? LEGACY_AIMS_PUBLIC_BASE : SAGE_AIMS_PUBLIC_BASE;
  if (env.COMMS_HUB_PUBLIC_BASE_URL !== expected || env.AUDIT_CALLBACK_BASE_URL !== expected ||
      env.NEWSLETTER_CONFIRMATION_BASE_URL !== NEWSLETTER_BRANDED_BASE ||
      (env.APP_URL && env.APP_URL !== 'https://jonathan-harris.online')) {
    throw new Error('AIMS ingress configuration conflicts with the selected canonical origin');
  }
}
