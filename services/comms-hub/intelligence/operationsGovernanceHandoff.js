import { sendOperationalEvent } from "../../shared/utils/operationalExcellence.js";

const EVENT_ID = "aims:comms-hub:intelligence-operations:v1";
const VERSION = "comms-intelligence-operations/v1";
const integer = n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000;
const amount = n => Number.isFinite(n) && n >= 0;
const COUNTS = ["expired_leases", "exhausted_leases", "overdue_actions", "aged_sending", "aged_retries", "ambiguous_deliveries"];
const PROVIDERS = ["healthy", "degraded", "unavailable", "rate_limited", "unknown"];

function projectedCounts(source, fields) {
  if (!source || !fields.every(k => integer(source[k]))) return null;
  return Object.fromEntries(fields.map(k => [k, source[k]]));
}

export function projectOperationsForGovernance(operations) {
  if (operations?.state !== "observed" || operations.dryRun !== false) return null;
  const backlog = projectedCounts(operations.backlog, COUNTS);
  if (!backlog) return null;
  const providerHealth = projectedCounts(operations.providerCounts, PROVIDERS);
  const breakdown = operations.outreachCost?.byCampaign;
  let costEvidence = null;
  if (operations.outreachCost?.state === "observed" && Array.isArray(breakdown)
      && breakdown.length > 0 && breakdown.length <= 2
      && new Set(breakdown.map(r => r?.campaign)).size === breakdown.length
      && breakdown.every(r => ["guest_article", "book_feature"].includes(r?.campaign)
        && integer(r.measured) && integer(r.unknown) && r.entries === r.measured + r.unknown
        && (r.measured > 0 ? amount(r.measuredUsd) : r.measuredUsd === null))) {
    // Do not export transaction or aggregate USD figures to the HIVE event.
    costEvidence = { measured: breakdown.reduce((n, r) => n + r.measured, 0),
      unknown: breakdown.reduce((n, r) => n + r.unknown, 0) };
  }
  const reconciliationRequired = backlog.exhausted_leases + backlog.aged_sending + backlog.ambiguous_deliveries > 0;
  const degradedProviders = providerHealth ? providerHealth.degraded + providerHealth.rate_limited + providerHealth.unavailable : null;
  return { version: VERSION, backlog, reconciliationRequired, degradedProviders, costEvidence };
}

export async function deliverOperationsGovernanceHandoff(operations, {
  occurredAt, deliver = sendOperationalEvent,
} = {}) {
  const evidence = projectOperationsForGovernance(operations);
  if (!evidence || !Number.isFinite(Date.parse(occurredAt))) return { state: "unavailable" };
  // One stable HIVE watch item with latest evidence, not a new owner approval
  // or repair incident per tick. Status 'observed' is not a HIVE failure state.
  const attention = evidence.reconciliationRequired || evidence.degradedProviders > 0 || evidence.costEvidence?.unknown > 0;
  const envelope = {
    event_id: EVENT_ID,
    event_type: "comms_intelligence_operations_observed",
    status: "observed",
    occurred_at: occurredAt,
    severity: attention ? "warning" : "info",
    title: "Comms Hub intelligence operations",
    summary: "Read-only evidence. No new job, delivery, code repair or model change has been authorised.",
    details: evidence,
  };
  const result = await deliver(envelope, { verifyPersistence: true });
  return { state: result?.ok === true && result.persisted === true ? "persisted"
    : result?.skipped === true ? "unconfigured" : "unverified",
    eventId: EVENT_ID };
}
