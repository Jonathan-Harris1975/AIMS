# Comms Hub and Outreach intelligence: operator handover

## Operating contract

AIMS is authoritative; the existing AIMS-UI integration continues to use authenticated AIMS APIs. The additive telemetry below is available in the existing authenticated `GET /comms-hub/maintenance/status` run history. It introduces no UI control, migration, vendor, provider call or scheduler. Existing MAST/housekeeping, privacy-approved AI routing, quotas, consent, suppression, human review, and Outreach campaign modes remain unchanged.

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

Supply the redacted, retained run/time and evidence classification to RAMS as advisory audit input through its existing governed intake. Do not dispatch a source-code remediation solely from an operational count. HIVE retains ownership of skill registration, action approval and exact-head protected merges. This change does not write its private skill manifest or register an executable capability without the established HIVE review. Any cheaper-model or failover change requires measured reliability, quality and cost on the allowed privacy route and must pass the existing replay and promotion gates. There is no automatic routing change or substitute budget.

## Acceptance boundaries

- **Repository/drills:** exact evidence gating, expired versus active lease, duplicate-worker close, bounded batch, disabled/preview/dry-run modes and incomplete cost evidence are covered by the runbook regression suite. The repo release gates and exact deployment receipts are checked separately.
- **Operationally pending:** live controlled repair exercise (no production fault injection), authorised registration of any new HIVE skill or RAMS automated import, provider routing or budget changes supported by controlled evidence, audited cost per resolved item, and proof of improvement over a qualifying 90-day period. Retain previous privacy, Outreach and backup/restore blockers separately; this runbook does not resolve them.
- **Owner sign-off:** only the owner can accept the operational evidence. A merged PR, configured flag, or short deployment smoke is not that sign-off.
