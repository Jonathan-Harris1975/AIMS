# Comms Hub and Outreach intelligence: operator handover

## Operating contract

AIMS is authoritative; the existing AIMS-UI integration continues to use authenticated AIMS APIs. The additive telemetry below is available in the existing authenticated `GET /comms-hub/maintenance/status` run history. It introduces no UI control, migration, vendor, provider call or scheduler. Existing MAST/housekeeping, privacy-approved AI routing, quotas, consent, suppression, human review, and Outreach campaign modes remain unchanged.

Comms social intake and replies support Facebook and Instagram (comments and direct messages), and YouTube (comments). TikTok, Threads, X and LinkedIn are not Comms lanes. Historical records remain intact. This boundary does not change Blotato, Zernio publishing or Outreach.

| What to check | Evidence and action |
| --- | --- |
| Is the worker alive? | Check AIMS `/comms-hub/workers/health` and the exact release. A healthy worker does not prove a particular action reached its destination. |
| Has an item become stuck? | In the retained telemetry stage, inspect expired/exhausted leases, actions overdue by at least 24 hours including both due and next-attempt clocks, aged sending/retries, and ambiguous notification deliveries. Compare like-for-like UTC snapshots; a count is not a delivery outcome. |
| What can be repaired without another send? | The existing housekeeping loop can close up to 25 expired, exhausted internal notification leases per invocation, only with matching action payload, idempotency key, sent state, plausible receipt timestamp, and a non-blank provider receipt. The same atomic update checks the proof and closes the lease. The durable run retains repair counts; the original notification and provider receipt remain unchanged. |
| What must be held? | Never replay a send in progress, an ambiguous response, or a job without exact provider evidence. Escalate through the existing operator reconciliation process; the persisted operations report marks this as pending review. Keep active leases alone. The runbook is not a replay tool and cannot change campaign eligibility. |
| Is a provider degraded? | Compare the existing passive provider health status (and actual last provider observation time) with aggregate current counts in the telemetry stage. Disabled, stale or unavailable evidence is not a healthy route. No test/ping is issued and these observations do not switch models. |
| What did it cost? | A 24-hour UTC projection reports measured and unknown entries separately for each Outreach campaign. Measured zero is real zero for the recorded entry only. Missing records, partial coverage, and unavailable storage are distinct; the projection is not total spend, a quote or cost per resolved case. Compare cost per independently resolved item only with matched outcome and complete attributable coverage; do not divide partially measured cost by all decisions. |

## Controlled rollout and rollback

1. Confirm the exact AIMS Worker and Koyeb release and current D1 manifest. Do not reset the restore database or alter retention.
2. Keep intelligence collection and `COMMS_HUB_INTELLIGENCE_RECEIPT_REPAIR_ENABLED` off by default. The repair setting also requires existing intelligence ledger capture. With capture authorised and repair disabled, reports preview eligible repairs only. A dry run is never eligible to close a lease, even when both settings are on.
3. Before controlled use, verify a missing receipt stays untouched, another worker cannot close the same receipt, and no provider call follows reconciliation. Only an authorised rollout may change effective flags. Audit the durable run and sample exact retained receipt identities in the authorised operator view.
4. To roll back, set the receipt-repair flag false through the existing environment path, or revert this release. Do not reopen already reconciled actions, clear idempotency or notification receipts, or replay delivery. No schema rollback is necessary.

## Governance handoff

Three flags are independently default-off. None is enabled by merging or deploying.

The environment example for this change is intentionally separate from the existing production deployment profiles:

```dotenv
COMMS_HUB_INTELLIGENCE_GOVERNANCE_HANDOFF_ENABLED=false
COMMS_HUB_INTELLIGENCE_RAMS_ADVISORY_ENABLED=false
COMMS_HUB_PROVIDER_ROUTING_SHADOW_ENABLED=false
```


| Path | Evidence contract | Safety and rollback |
| --- | --- | --- |
| HIVE operations | `COMMS_HUB_INTELLIGENCE_GOVERNANCE_HANDOFF_ENABLED` plus ledger capture. On an ordinary non-dry daily run, after the exact housekeeping record is retained, forward only the allowlisted aggregate counts to the existing HTTPS HIVE operations endpoint. One stable advisory event ID is updated rather than opening a new incident each day. Distinguish exact persistent acknowledgement from HTTP 202, memory-only acceptance, mismatch or missing configuration. Record the outcome in the AIMS housekeeping audit. | The fixed status is `observed`, not a failure signal; no repair lease, approval, campaign change or personal data can be emitted. Disable the flag to stop the handoff. HIVE's central executable skill catalogue is not mutated by AIMS. |
| RAMS audit input | `COMMS_HUB_INTELLIGENCE_RAMS_ADVISORY_ENABLED` plus ledger capture. A recent retained daily operations observation can contribute fixed `future_guidance` entries to the existing sealed monthly content audit artifact. | No additional RAMS dispatch, files to edit, code fix, model prompt input or schedulers. Turn off the flag; do not rewrite previously sealed evidence. |
| Provider routing | `COMMS_HUB_PROVIDER_ROUTING_SHADOW_ENABLED`. The existing authenticated provider-health response can recommend a configured backup for controlled review using recent standard-path validator success, exact model identity, capacity failures, latency and explicit returned costs. Only the first two distinct approved free slots on the Comms Hub triage/summary privacy chain qualify. Model replacements, missing costs, relaxed/incompatible responses and stale evidence do not inherit confidence. | Existing thresholds, provider order, paid budget, reservations, privacy rules and Outreach are untouched. No training call, probe, retry or promotion is created. Evidence is replica-local and bounded. Disable the flag or revert. Enable or approve any production routing change separately through the existing policy with an independent quality evaluation. |

## Acceptance boundaries

- **Repository/drills:** exact evidence gating, expired versus active lease, duplicate-worker close, bounded batch, disabled/preview/dry-run modes and incomplete cost evidence are covered by the runbook regression suite. The repo release gates and exact deployment receipts are checked separately.
- **Operationally pending:** live controlled repair exercise (no production fault injection), durable HIVE readback and RAMS consumption under separately authorised rollout, any central executable HIVE skill registration, independently validated provider promotion or budget changes, audited cost per resolved item, and proof of improvement over a qualifying 90-day period. Retain previous privacy, Outreach and backup/restore blockers separately; this runbook does not resolve them.
- **Owner sign-off:** only the owner can accept the operational evidence. A merged PR, configured flag, or short deployment smoke is not that sign-off.
