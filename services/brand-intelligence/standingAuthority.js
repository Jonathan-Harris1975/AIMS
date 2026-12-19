import { z } from "zod";

export const BRAND_NATIVE_STANDING_POLICY_KEY = "audits/brand-social-council/intelligence/approvals/standing-first-party.json";

const day = 86_400_000;
const monthLabel = z.string().regex(/^20[0-9]{2}-(0[1-9]|1[0-2])$/);
const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$/);
const sourceCustody = Object.freeze({
  podcast: "turing-torch-rss-r2",
  newsletter: "ai-edge-campaign-manifests-r2",
  social: "brand-council-retained-social-r2",
});
const policySchema = z.strictObject({
  schemaVersion: z.literal("aims-brand-native-standing-policy/v1"),
  status: z.literal("active"),
  purpose: z.literal("closed_month_brand_council"),
  reference,
  firstMonth: monthLabel, lastMonth: monthLabel,
  approvedAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  sources: z.array(z.strictObject({
    source: z.enum(Object.keys(sourceCustody)),
    custody: z.enum(Object.values(sourceCustody)),
    verificationReference: reference,
    verifiedAt: z.iso.datetime(),
  })).min(1).max(3),
});

function monthStart(label, advance = 0) {
  const [year, month] = label.split("-").map(Number);
  return Date.UTC(year, month - 1 + advance, 1);
}

function projectStandingPolicy(input, month, now) {
  const result = policySchema.safeParse(input);
  if (!result.success || !Number.isFinite(now)) return null;
  const p = result.data;
  const approved = Date.parse(p.approvedAt);
  const expiry = Date.parse(p.expiresAt);
  const first = monthStart(p.firstMonth), last = monthStart(p.lastMonth);
  const start = monthStart(month), end = monthStart(month, 1);
  const grantExpiry = Math.min(expiry, monthStart(month, 2));
  if (start < first || start > last || last >= monthStart(p.firstMonth, 6) || now < end || now >= grantExpiry ||
      approved < first - 31 * day || approved > now || expiry > monthStart(p.lastMonth, 2) ||
      new Set(p.sources.map(entry => entry.source)).size !== p.sources.length ||
      new Set([p.reference, ...p.sources.map(entry => entry.verificationReference)].map(x => x.toLowerCase())).size !== p.sources.length + 1 ||
      p.sources.some(entry => {
        const verified = Date.parse(entry.verifiedAt);
        return entry.custody !== sourceCustody[entry.source] || verified > approved || verified < approved - 31 * day;
      })) return null;
  return {
    reference: p.reference,
    approvedAt: new Date(Math.max(start, approved)).toISOString(),
    expiresAt: new Date(grantExpiry).toISOString(),
    sources: p.sources.map(entry => entry.source),
    authorizationMode: "standing_first_party",
  };
}

// Neither absent I/O nor corrupt policy is permission. Only a positively
// identified missing monthly key permits deriving the narrower standing grant.
export async function readMonthlyNativeApproval(read, key) {
  try {
    return { kind: "present", value: await read({ key, signal: AbortSignal.timeout(2000), maxBytes: 8 * 1024 }) };
  } catch (error) {
    return { kind: error?.name === "NoSuchKey" ? "missing" : "unverified" };
  }
}

export async function readStandingNativeApproval({ read, monthlyKey, month, now }) {
  const get = async at => {
    try {
      const r = await read({ key: BRAND_NATIVE_STANDING_POLICY_KEY, signal: AbortSignal.timeout(2000), maxBytes: 8 * 1024, withEtag: true });
      const value = projectStandingPolicy(r?.value, month, at);
      return typeof r?.etag === "string" && r.etag && value ? { value, etag: r.etag } : null;
    } catch { return null; }
  };
  const initial = await get(now);
  if (!initial) return null;
  return {
    ...initial.value,
    async stillAllowed(at) {
      const monthly = await readMonthlyNativeApproval(read, monthlyKey);
      if (monthly.kind !== "missing") return false;
      const latest = await get(at);
      return latest?.etag === initial.etag && JSON.stringify(latest.value) === JSON.stringify(initial.value);
    },
  };
}
