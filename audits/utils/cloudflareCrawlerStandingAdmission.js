const DAY = 86_400_000;
const CF_API = "https://api.cloudflare.com/client/v4";
const HOST = "jonathan-harris.online";
const PLAN_POLICY = "free-website-self-identified-gptbot-v1";
const ID = /^[a-f0-9]{32}$/;
const REF = /^[A-Za-z0-9_-]{1,64}$/;
const POLICY_KEYS = [
  "schemaVersion", "scope", "ownerApprovalRef", "permissionEvidenceRef", "accountId", "tokenId", "tokenKind",
  "approvedAt", "expiresAt", "revoked", "planPolicy", "noAdditionalSpend", "readOnly", "outputUseApproved",
  "maxAnalyticsQueriesPerWeeklySlot", "maxVerificationReadsPerWeeklySlot",
];

function time(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return NaN;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() ===
    (value.length === 20 ? value.replace("Z", ".000Z") : value) ? at : NaN;
}
const match = (value, pattern) => typeof value === "string" && pattern.test(value);

// Deliberately match the MAST UTC slot instead of granting daily access to
// a weekly collection. Even a caller with both scheduler secrets cannot
// run this standing approval as an arbitrary daily or backfill allowance.
export function crawlerStandingSlotDeadline(slotDate) {
  const start = new Date(`${slotDate}T21:15:00.000Z`);
  return start.getUTCDay() === 1 ? start.getTime() + 30 * 60_000 : null;
}

export function parseCrawlerStandingPolicy(document, scope, approvalRef, at) {
  const row = document?.value;
  if (!row || typeof row !== "object" || Array.isArray(row) ||
      Object.keys(row).length !== POLICY_KEYS.length || !POLICY_KEYS.every(key => Object.hasOwn(row, key)) ||
      typeof document.etag !== "string" || !document.etag ||
      row.schemaVersion !== "website-discovery-cloudflare-ua-standing/v1" || row.revoked !== false ||
      !scope || row.scope !== scope || !match(approvalRef, REF) || row.ownerApprovalRef !== approvalRef ||
      !match(row.permissionEvidenceRef, REF) || !match(row.accountId, ID) || !match(row.tokenId, ID) ||
      !["account", "user"].includes(row.tokenKind) || row.planPolicy !== PLAN_POLICY ||
      row.noAdditionalSpend !== true || row.readOnly !== true || row.outputUseApproved !== true ||
      row.maxAnalyticsQueriesPerWeeklySlot !== 1 || row.maxVerificationReadsPerWeeklySlot !== 2 ||
      !Number.isFinite(at)) return null;
  const approvedAt = time(row.approvedAt), expiresAt = time(row.expiresAt);
  if (!(approvedAt <= at && at < expiresAt && expiresAt - approvedAt <= 90 * DAY)) return null;
  return Object.freeze({ expiresAt, accountId: row.accountId, tokenId: row.tokenId, tokenKind: row.tokenKind,
    revision: document.etag, identity: JSON.stringify(POLICY_KEYS.map(key => row[key])) });
}

// An exact current Cloudflare token/zone/plan is necessary; the standing
// policy separately attests the owner reviewed the token's narrow scope.
const successful = json => json?.success === true && Array.isArray(json.errors) && json.errors.length === 0;
export async function verifyCrawlerFreeAdmission({ policy, zone, get, check, now }) {
  if (!await check()) return null;
  const base = policy.tokenKind === "account" ? `accounts/${policy.accountId}` : "user";
  const result = await get(`${CF_API}/${base}/tokens/verify`);
  if (!successful(result) || result.result?.id !== policy.tokenId || result.result.status !== "active") return null;
  const tokenStarts = result.result.not_before === undefined ? -Infinity : time(result.result.not_before);
  const tokenExpires = result.result.expires_on === undefined ? Infinity : time(result.result.expires_on);
  if (!(tokenStarts <= now() && now() < tokenExpires) || !await check() || now() >= tokenExpires) return null;

  // Zone Details accepts an Analytics Read token. Never retry with a broader
  // permission or billing credential: absent native plan fields means no call.
  const detail = await get(`${CF_API}/zones/${zone}`);
  const site = detail?.result;
  const plan = site?.plan;
  if (!successful(detail) || site?.id !== zone || site.name !== HOST || site.status !== "active" ||
      site.account?.id !== policy.accountId || plan?.legacy_id !== "free" || plan.name !== "Free Website" ||
      plan.price !== 0 || plan.currency !== "USD" || plan.externally_managed !== false || now() >= tokenExpires) return null;
  return { tokenExpires };
}
