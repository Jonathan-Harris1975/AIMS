// A storefront prices books for one or more customer territories. A complete
// set of price controls is not proof of country-level availability or linkage.
import { isKdp70RoyaltyPlan, kdpPriceBandForKey, parseKdpPriceMinorUnits,
  uk70RoyaltyPriceRange, validateKdpPriceChanges } from "./engine/kdpPriceRules.ts";

export const KDP_KINDLE_OBSERVED_STOREFRONTS = Object.freeze([
  "AU", "BR", "CA", "DE", "ES", "FR", "IN", "IT", "JP", "MX", "NL", "UK", "US",
]);

const STOREFRONTS = new Set(KDP_KINDLE_OBSERVED_STOREFRONTS);
const ALIASES = { GBP: "UK", GB: "UK", USD: "US" };

function storefrontCode(key) {
  const name = String(key).trim().toUpperCase();
  const code = Object.hasOwn(ALIASES, name) ? ALIASES[name] : name;
  return STOREFRONTS.has(code) ? code : null;
}

// Both DOM inputs and snapshots hold ungrouped amounts. Never strip a
// currency or parse a grouping separator as a decimal to accept a price.
function inputAmount(raw, market) {
  const input = typeof raw === "number" || typeof raw === "string" ? String(raw).trim() : "";
  if (!(market === "JP" ? /^\d+(?:[.,]0{1,2})?$/ : /^\d+(?:[.,]\d{1,2})?$/).test(input)) return null;
  const amount = parseKdpPriceMinorUnits(input);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

function inspectAmounts(input, useMinorUnits) {
  const values = new Map();
  const conflicts = new Set();
  const unreadable = new Set();
  let unsupported = 0;
  for (const [key, raw] of Object.entries(input ?? {})) {
    const market = storefrontCode(key);
    if (!market) { unsupported++; continue; }
    const amount = useMinorUnits
      ? Number.isSafeInteger(raw) && raw > 0 && (market !== "JP" || raw % 100 === 0) ? raw : null
      : inputAmount(raw, market);
    if (amount === null) { unreadable.add(market); continue; }
    if (values.has(market) && values.get(market) !== amount) conflicts.add(market);
    values.set(market, amount);
  }
  return { values, conflicts, unreadable, unsupported };
}

/** Read-only price inventory or validation of an explicitly supplied complete plan.
 * All amounts are fixed hundredths of the stated currency (JPY must be whole yen).
 * This does not infer conversion settings or approve the economic price targets.
 */
export function previewKindleStorefrontPrices(book, targetsMinor = null) {
  const current = inspectAmounts(book?.prices, false);
  const targets = inspectAmounts(targetsMinor, true);
  const verifiedPlan = isKdp70RoyaltyPlan(book?.royaltyPlan);
  const exactLiveTitle = /^live$/i.test(String(book?.publishingStatus ?? "")) &&
    /^B0[A-Z0-9]{8}$/.test(String(book?.asin ?? "").toUpperCase()) &&
    /^[A-Z0-9]{10,20}$/.test(String(book?.titleId ?? ""));
  const ukRange = verifiedPlan ? uk70RoyaltyPriceRange(book?.fileSizeKb) : null;
  const rows = KDP_KINDLE_OBSERVED_STOREFRONTS.map(marketplace => {
    const band = kdpPriceBandForKey(marketplace);
    const currentMinor = current.conflicts.has(marketplace) || current.unreadable.has(marketplace)
      ? null : current.values.get(marketplace) ?? null;
    const targetMinor = targets.conflicts.has(marketplace) || targets.unreadable.has(marketplace)
      ? null : targets.values.get(marketplace) ?? null;
    const minMinor = marketplace === "UK" ? ukRange?.minimumMinor ?? null : Math.round(band.minimum * 100);
    const maxMinor = marketplace === "UK" ? ukRange?.maximumMinor ?? null : Math.round(band.maximum * 100);
    const allowed = targetMinor !== null && minMinor !== null && maxMinor !== null && targetMinor >= minMinor && targetMinor <= maxMinor &&
      validateKdpPriceChanges("kindle", { prices: { [marketplace]: (targetMinor / 100).toFixed(2) } },
        book?.royaltyPlan, book?.fileSizeKb).length === 0;
    return { marketplace, currency: band.currency, currentMinor, targetMinor, minMinor, maxMinor,
      targetStatus: targetMinor === null ? "unverified" : allowed ? "within_current_rule_band" : "outside_rule_band" };
  });
  const completeCurrentAmounts = !current.unsupported && rows.every(row => row.currentMinor !== null);
  const completeRules = exactLiveTitle && verifiedPlan && Boolean(ukRange);
  const completeTargets = !targets.unsupported && rows.every(row => row.targetMinor !== null);
  const status = !completeRules ? "unverified_title_or_royalty_basis" : !completeCurrentAmounts ? "unverified_storefront_inventory" :
    targetsMinor === null ? "awaiting_approved_local_targets" : !completeTargets ? "invalid_or_incomplete_targets" :
      rows.some(row => row.targetStatus !== "within_current_rule_band") ? "target_outside_rule_band" : "requires_provider_pricing_mode_verification";
  return { status, completeCurrentAmounts, completeTargets, hasUnsupportedStorefrontKeys: Boolean(current.unsupported || targets.unsupported),
    storefrontCount: rows.length, pricingMode: "unverified", eligibleForPublication: false, rows };
}
