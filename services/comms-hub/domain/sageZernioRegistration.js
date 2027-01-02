import { LEGACY_AIMS_PUBLIC_BASE, SAGE_AIMS_PUBLIC_BASE } from '../../../config/aimsIngressContract.js';

const NAMES = Object.freeze({ meta: 'AIMS Comms Hub Meta', video: 'AIMS Comms Hub Video' });
const fail = () => Object.assign(new Error('Zernio registration requires exact owner review'), { code: 'zernio_registration_ambiguous' });

// Keep raw provider URLs, IDs, secrets and accounts inside the provider caller.
// Only the fixed named registration and aggregate cardinality can leave this function.
export function inspectZernioRegistration(family, listing) {
  if (!Object.hasOwn(NAMES, family) || !Array.isArray(listing?.webhooks) || listing.webhooks.length > 100) throw fail();
  const name = NAMES[family];
  const suffix = '/comms-hub/intake/zernio/' + family;
  const legacy = LEGACY_AIMS_PUBLIC_BASE + suffix;
  const sage = SAGE_AIMS_PUBLIC_BASE + suffix;
  const rows = listing.webhooks;
  if (rows.some(row => !row || typeof row.name !== 'string' || typeof row.url !== 'string')) throw fail();
  const named = rows.filter(row => row.name === name);
  const old = rows.filter(row => row.url === legacy);
  const next = rows.filter(row => row.url === sage);
  const variants = rows.filter(row => {
    try { return row.url !== legacy && new URL(row.url).origin === LEGACY_AIMS_PUBLIC_BASE; } catch { return false; }
  });
  const related = rows.filter(row => row.name === name || row.url === legacy || row.url === sage || variants.includes(row));
  const ambiguous = named.length > 1 || old.length > 1 || next.length > 1 || related.length > 1 || variants.length > 0 ||
    related.some(row => row.name !== name || ![legacy, sage].includes(row.url)) ||
    named.some(row => !/^[A-Za-z0-9_-]{1,128}$/.test(row._id || row.id || ''));
  const candidate = !ambiguous && named.length === 1 ? named[0] : null;
  const unrelated = rows.filter(row => !related.includes(row)).map(row => JSON.stringify([row._id || row.id || null, row.name, row.url, row.isActive === true])).sort();
  return { candidate, unrelated, projection: { family, name, namedCount: named.length, oldCanonicalCount: old.length, legacyVariantCount: variants.length, sageCanonicalCount: next.length,
    unrelatedCount: rows.length - related.length, namedActive: candidate?.isActive === true, ambiguous } };
}

export async function planZernioRegistrations(context) {
  const rows = [];
  for (const family of Object.keys(NAMES)) {
    if (context.config?.zernioFamilies?.[family]?.webhookName !== NAMES[family] || !context.zernio?.[family]) throw fail();
    rows.push(inspectZernioRegistration(family, await context.zernio[family].listWebhooks()).projection);
  }
  return { ok: rows.every(row => !row.ambiguous), mode: 'read_only_plan', families: rows };
}
