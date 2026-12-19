const DAY = 86_400_000;
const WINDOW = /^20\d{2}-(?:0[1-9]|1[0-2])$/;
const DATE = /^20\d{2}-\d{2}-\d{2}$/;
const STAMP = /^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const REFERENCE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/;
const CURRENCY = /^[A-Z]{3}$/;
const MAX_MONEY = 10_000_000_000;
const MAX_ROWS = 2_000;
const MAX_COUNTER = 100_000_000_000;
const STATES = new Set(["complete", "partial", "unavailable"]);
export const MONTHLY_COMMERCIAL_SOURCES = Object.freeze(["kdpEarned", "kdpPaid", "affiliateActions", "affiliatePaid", "costs", "discovery"]);
export const MONTHLY_COMMERCIAL_MAX_BYTES = 512 * 1024;
const CATEGORIES = ["hosting", "model", "api", "subscription"];
const ACTIONS = ["locked", "locked_adjustment", "pending", "reversed", "not_commissionable"];
const METRICS = {
  referralSessions: "first_party_referral_sessions",
  outboundRetailerClicks: "first_party_outbound_retailer_clicks",
  verifiedBacklinks: "independently_verified_link_urls",
  verifiedReferringDomains: "independently_verified_referring_domains",
};
const AUDIENCE = {
  appleShowListeners: "apple_show_unique_listeners",
  spotifyShowListeners: "spotify_show_unique_listeners",
  newsletterActiveSubscribers: "newsletter_active_unsuppressed_subscribers",
};
const COST_CATEGORIES = new Set(CATEGORIES);

function matches(regex, value) {
  return typeof value === "string" && regex.test(value);
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function day(input) {
  if (!matches(DATE, input)) return NaN;
  const ms = Date.parse(input);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === input ? ms / DAY : NaN;
}

function time(input) {
  if (!matches(STAMP, input)) return NaN;
  const ms = Date.parse(input);
  const canonical = input.length === 20 ? input.replace("Z", ".000Z") : input;
  return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? ms : NaN;
}

export function monthlyWindow(month, now) {
  if (!matches(WINDOW, month) || !(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
  const [year, number] = month.split("-").map(Number);
  const start = Date.UTC(year, number - 1, 1) / DAY;
  const end = Date.UTC(year, number, 1) / DAY;
  return end * DAY <= now.getTime() ? { start, end } : null;
}

function integer(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function checked(condition, reason) {
  if (!condition) throw new Error(reason);
}

function knownFields(value, fields) {
  return object(value) && Object.keys(value).every(key => fields.includes(key));
}

function monetary(row) {
  checked(matches(CURRENCY, row.currency) && integer(row.amountMinor, -MAX_MONEY, MAX_MONEY), "invalid_native_amount");
  if (row.currency === "GBP") {
    checked(!Object.hasOwn(row, "gbpMinor") && !Object.hasOwn(row, "fxRef"), "unexpected_gbp_conversion");
    return row.amountMinor;
  }
  const result = row.gbpMinor;
  checked((result === undefined) === (row.fxRef === undefined), "incomplete_fx_evidence");
  if (result === undefined) return null;
  checked(integer(result, -MAX_MONEY, MAX_MONEY) && matches(REFERENCE, row.fxRef), "invalid_fx_evidence");
  checked(result === 0 || Math.sign(result) === Math.sign(row.amountMinor), "invalid_fx_sign");
  return result;
}

function state(source, missingValue) {
  if (source.state === "unavailable") return "unavailable";
  return missingValue ? "partial" : source.state;
}

function total(values, status) {
  if (values.length === 0) return status === "complete" ? 0 : null;
  const result = values.reduce((sum, val) => sum + val, 0);
  checked(Number.isSafeInteger(result), "report_amount_out_of_bounds");
  return result;
}

const BASE = ["id", "ref", "currency", "amountMinor", "gbpMinor", "fxRef"];
const BASIC = [...BASE, "date"];
const PERIOD = [...BASE, "serviceStart", "serviceEnd", "allocation", "category", "vendor"];
const DISCOVERY = ["id", "ref", "metric", "definition", "value", "scope"];

function classify(source, group, fields, required = []) {
  checked(knownFields(source, ["state", "refs", "rows", ...required]), "invalid_source_envelope");
  checked(STATES.has(source.state) && Array.isArray(source.refs) && Array.isArray(source.rows), "invalid_source");
  checked(source.refs.length <= 32 && source.refs.every(ref => matches(REFERENCE, ref)), "invalid_source_reference");
  checked(source.state === "unavailable" ? !source.rows.length && !source.refs.length : source.refs.length > 0, "missing_source_coverage");
  checked(source.rows.length <= MAX_ROWS, "too_many_rows");
  const seen = new Set();
  for (const row of source.rows) {
    checked(knownFields(row, fields) && matches(REFERENCE, row.id) && matches(REFERENCE, row.ref), "invalid_row_evidence");
    const key = group === "costs" ? JSON.stringify([row.vendor, row.id]) : row.id;
    checked(!seen.has(key), "duplicate_source_row");
    seen.add(key);
  }
}

function empty() {
  return { state: "unavailable", refs: [], rows: [] };
}

function aggregateBasic(source, group, bounds) {
  const affiliate = group === "affiliateActions";
  classify(source, group, affiliate ? [...BASIC, "action"] : BASIC);
  const values = new Map();
  let missing = false;
  for (const row of source.rows) {
    const date = day(row.date);
    checked(date >= bounds.start && date < bounds.end, "wrong_transaction_period");
    if (affiliate) {
      checked(ACTIONS.includes(row.action), "invalid_affiliate_action");
      if (row.action === "not_commissionable") {
        checked(row.amountMinor === 0 && monetary(row) === 0, "noncommissionable_nonzero");
        continue;
      }
      checked(row.action !== "locked_adjustment" || row.amountMinor < 0, "invalid_affiliate_adjustment");
      checked(!["locked", "pending", "reversed"].includes(row.action) || row.amountMinor >= 0, "invalid_affiliate_amount");
    }
    const amount = monetary(row);
    if (amount === null) { missing = true; continue; }
    const key = affiliate && row.action === "locked_adjustment" ? "locked" : affiliate ? row.action : "total";
    const list = values.get(key) || [];
    list.push(amount);
    values.set(key, list);
  }
  const outcome = state(source, missing);
  return { status: outcome, amount: key => total(values.get(key) || [], outcome) };
}

function costAllocation(amount, row, period, bounds) {
  const { start, end } = period;
  if (row.allocation !== "daily_prorata") {
    checked(row.allocation === "within_month" && start >= bounds.start && end <= bounds.end, "unallocated_mixed_service_period");
    return amount;
  }
  const duration = BigInt(end - start);
  const portion = edge => BigInt(amount) * BigInt(edge - start) / duration;
  return Number(portion(Math.min(end, bounds.end)) - portion(Math.max(start, bounds.start)));
}

function aggregateCosts(source, bounds) {
  classify(source, "costs", PERIOD, ["categoryCoverage"]);
  const supplied = source.categoryCoverage;
  checked(source.state === "unavailable" ? supplied === undefined : knownFields(supplied, CATEGORIES), "invalid_cost_coverage");
  checked(source.state === "unavailable" || CATEGORIES.every(category => STATES.has(supplied[category])), "missing_cost_coverage");
  if (source.state === "complete") checked(CATEGORIES.every(category => supplied[category] === "complete"), "incomplete_cost_coverage");
  const values = new Map();
  const missing = new Set();
  for (const row of source.rows) {
    checked(COST_CATEGORIES.has(row.category) && matches(REFERENCE, row.vendor), "invalid_cost_category");
    checked(supplied[row.category] !== "unavailable", "unavailable_cost_has_rows");
    const start = day(row.serviceStart);
    const end = day(row.serviceEnd) + 1;
    checked(start < end && end - start <= 366 && start < bounds.end && end > bounds.start, "invalid_cost_service_period");
    const amount = monetary(row);
    // Validate allocations before considering whether conversion is available.
    const allocation = costAllocation(amount ?? 0, row, { start, end }, bounds);
    if (amount === null) { missing.add(row.category); continue; }
    const list = values.get(row.category) || [];
    list.push(allocation);
    values.set(row.category, list);
  }
  const byCategory = {};
  const categoryStatus = {};
  for (const category of CATEGORIES) {
    const outcome = missing.has(category) ? "partial" : supplied?.[category] || "unavailable";
    categoryStatus[category] = outcome;
    byCategory[category] = total(values.get(category) || [], outcome);
  }
  const status = state(source, missing.size > 0);
  const knownTotalMinor = total(Object.values(byCategory).filter(Number.isSafeInteger), status);
  return { status, totalMinor: status === "complete" ? knownTotalMinor : null, knownTotalMinor, byCategory, categoryStatus };
}

function aggregateDiscovery(source) {
  classify(source, "discovery", DISCOVERY);
  const totals = {};
  const audienceMetricRows = [];
  const metricSet = new Set();
  for (const row of source.rows) {
    const definition = Object.hasOwn(METRICS, row.metric) ? METRICS[row.metric] : AUDIENCE[row.metric];
    checked(matches(REFERENCE, row.metric) && definition === row.definition
      && typeof definition === "string" && integer(row.value, 0, MAX_COUNTER), "invalid_discovery_metric");
    checked(!metricSet.has(row.metric), "duplicate_discovery_metric");
    metricSet.add(row.metric);
    if (Object.hasOwn(METRICS, row.metric)) {
      checked(row.scope === "website", "invalid_discovery_scope");
      totals[row.metric] = row.value;
    } else {
      checked(row.scope === (row.metric === "newsletterActiveSubscribers" ? "newsletter" : "show"), "invalid_audience_scope");
      audienceMetricRows.push({ metric: row.metric, definition, scope: row.scope, value: row.value });
    }
  }
  const status = state(source, Object.keys(METRICS).some(key => !metricSet.has(key)));
  const counters = Object.fromEntries(Object.keys(METRICS).map(key => [key, totals[key] ?? null]));
  checked(counters.verifiedBacklinks === null || counters.verifiedReferringDomains === null
    || counters.verifiedReferringDomains <= counters.verifiedBacklinks, "inconsistent_backlink_counts");
  return { status, ...counters, audienceMetricRows };
}

function joinedStatus(statuses) {
  if (statuses.every(status => status === "complete")) return "complete";
  return statuses.some(status => status !== "unavailable") ? "partial" : "unavailable";
}

function recoveryRatio(amount, cost) {
  const numerator = BigInt(amount) * 10_000n;
  const denominator = BigInt(cost);
  const sign = numerator < 0n ? -1n : 1n;
  const rounded = sign * ((sign * numerator * 2n + denominator) / (2n * denominator));
  const value = Number(rounded);
  return Number.isSafeInteger(value) ? value : null;
}

function normalReport(data, month, bounds, now) {
  const fields = ["version", "month", "asOf", "basis", "sources"];
  checked(knownFields(data, fields) && data.version === 1 && data.month === month && data.basis === "calendar_month_utc", "invalid_snapshot");
  const asOf = time(data.asOf);
  checked(asOf >= bounds.end * DAY && asOf <= now.getTime(), "invalid_observation_period");
  checked(knownFields(data.sources, MONTHLY_COMMERCIAL_SOURCES), "unknown_commercial_source");
  const input = key => Object.hasOwn(data.sources, key) ? data.sources[key] : empty();
  const kdpEarned = aggregateBasic(input("kdpEarned"), "kdpEarned", bounds);
  const kdpPaid = aggregateBasic(input("kdpPaid"), "kdpPaid", bounds);
  const affiliateActions = aggregateBasic(input("affiliateActions"), "affiliateActions", bounds);
  const affiliatePaid = aggregateBasic(input("affiliatePaid"), "affiliatePaid", bounds);
  const costs = aggregateCosts(input("costs"), bounds);
  const discovery = aggregateDiscovery(input("discovery"));
  const kdpRoyaltyMinor = kdpEarned.amount("total");
  const affiliateLockedMinor = affiliateActions.amount("locked");
  const financeComplete = [kdpEarned.status, affiliateActions.status, costs.status].every(status => status === "complete");
  const knownEarningsMinor = total([kdpRoyaltyMinor, affiliateLockedMinor].filter(Number.isSafeInteger), "partial");
  const totalMinor = [kdpEarned, affiliateActions].every(value => value.status === "complete") ? knownEarningsMinor : null;
  const cost = financeComplete ? costs.totalMinor : null;
  const coverage = {
    kdp: joinedStatus([kdpEarned.status, kdpPaid.status]),
    affiliate: joinedStatus([affiliateActions.status, affiliatePaid.status]),
    costs: costs.status,
    discovery: discovery.status,
  };
  return {
    version: 1, month, status: joinedStatus(Object.values(coverage)), currency: "GBP", asOf: new Date(asOf).toISOString(), coverage,
    earnings: { kdpRoyaltyMinor, affiliateLockedMinor, totalMinor, knownEarningsMinor },
    cash: { kdpPaidMinor: kdpPaid.amount("total"), affiliatePaidMinor: affiliatePaid.amount("total") },
    affiliate: { pendingMinor: affiliateActions.amount("pending"), reversedMinor: affiliateActions.amount("reversed") },
    costs,
    economics: {
      surplusMinor: financeComplete ? totalMinor - cost : null,
      breakEvenRevenueMinor: financeComplete && cost >= 0 ? cost : null,
      costRecoveryBps: financeComplete && cost > 0 ? recoveryRatio(totalMinor, cost) : null,
    },
    discovery,
    components: { kdpEarned: kdpEarned.status, kdpPaid: kdpPaid.status, affiliateActions: affiliateActions.status, affiliatePaid: affiliatePaid.status },
  };
}

export function summariseMonthlyCommercial(data, { month, now = new Date() } = {}) {
  const bounds = monthlyWindow(month, now);
  if (!bounds) return { month: null, status: "invalid", reason: "invalid_or_open_month" };
  if (data === null) return { month, status: "unavailable", reason: "snapshot_not_present" };
  try {
    return normalReport(data, month, bounds, now);
  } catch {
    // Never echo ledger rows, input references, or arbitrary upstream errors.
    return { month, status: "invalid", reason: "invalid_commercial_snapshot" };
  }
}
