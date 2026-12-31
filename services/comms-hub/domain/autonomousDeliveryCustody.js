import { CommsHubError } from "../errors.js";

const activeStatus = "((status IN ('processing','reconciliation_required','quarantined')) OR (status = 'complete' AND updated_at >= ?))";

// The provider claim is the reservation: in-flight or uncertain sends consume
// a slot until durably resolved. A completed send counts for one hour from its
// receipt, not from scheduling. Legacy audit events remain counted until they
// age out; newly audited receipts already occupy the durable action table.
export function autonomousUsageSql(policyKey, since) {
  return {
    sql: `(SELECT COUNT(*) FROM comms_hub_channel_outbound_actions WHERE autonomous_policy_key = ? AND ${activeStatus})
      + (SELECT COUNT(*) FROM comms_hub_social_outbound_actions WHERE autonomous_policy_key = ? AND ${activeStatus})
      + (SELECT COUNT(*) FROM comms_hub_audit_events WHERE action = 'autonomous_reply_sent' AND occurred_at >= ?
          AND json_extract(details_json, '$.policyKey') = ? AND json_extract(details_json, '$.deliveryKey') IS NULL)`,
    params: [policyKey, since, policyKey, since, since, policyKey],
  };
}

export function autonomousAdmissionSql(policyKey, at) {
  if (!policyKey) return { sql: "1 = 1", params: [] };
  const window = autonomousUsageSql(policyKey, new Date(Date.parse(at) - 3600000).toISOString());
  return {
    sql: `EXISTS (SELECT 1 FROM comms_hub_autonomous_reply_policies
      WHERE policy_key = ? AND status = 'active' AND (${window.sql}) < maximum_per_hour)`,
    params: [policyKey, ...window.params],
  };
}

export function assertAutonomousClaimScope(existing, custody) {
  const actualDraft = existing?.autonomous_draft_id || null;
  const actualPolicy = existing?.autonomous_policy_key || null;
  if (actualDraft !== (custody?.draftId || null) || actualPolicy !== (custody?.policyKey || null)) {
    throw new CommsHubError(409, "autonomous_delivery_scope_conflict", "Provider claim belongs to another or unverified delivery scope.");
  }
}

export function autonomousAdmissionDenied() {
  return new CommsHubError(429, "autonomous_reply_rate_limited", "Autonomous policy is inactive or its durable hourly handoff limit has been reached.", {
    failureClass: "recoverable", retryable: true, publicMessage: "The autonomous delivery is held by its current policy.",
  });
}
