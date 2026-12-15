# Comms Hub and Outreach Intelligence — Phase 0 evidence gate and Phase 1 closure

**Evidence cut:** 15 December 2026, 01:45 UTC  
**Technical requirements:** `Comms_Hub_Outreach_Intelligence_Technical_Implementation_Prompt.md` (execution contract supplied 14 December 2026)  
**Scope:** Phases 0 and 1 only. This record is not evidence for Phases 2–8 or the rolling 90-day outcomes.

## Repository and live-state snapshot

| Service | Repository / ref | SHA or live evidence | Class |
|---|---|---|---|
| AIMS policy and data plane | `Jonathan-Harris1975/AIMS`, `main` | `a197399cb874082683be5badf57c48d25c84ce3e` | Source, merged |
| AIMS-UI operator console and gateway | `Jonathan-Harris1975/AIMS-UI`, `main` | `f88df442cb8e33da6d3ac286245dadf8f0806a2d` | Source, merged |
| AIMS-UI correction/digest work | same repository, PR #293, `codex/comms-intelligence-correction-flow-v1` | current head must be read from the PR before merge | In flight; not deployed |
| AIMS open PRs | AIMS | none at this evidence cut | GitHub API |
| AIMS-UI open PRs | AIMS-UI | #293 only at this evidence cut | GitHub API |
| AIMS Worker | Cloudflare `aims-comms-hub-data-plane` | 100% deployment annotation names AIMS SHA `a197399cb874082683be5badf57c48d25c84ce3e`; binding `COMMS_HUB_DB` → D1 `database-comms-hub` (`1c926f7c-4c5d-4fac-b26d-839db5e6c66e`) | Deployed |
| AIMS-UI gateway | Cloudflare `aims-ui-gateway` | latest deployment at 100%; enabled production Worker domain `chat.jonathan-harris.online`; AIMS base URL is configured to host `zeroth-kara-jonathanharris-3296ed37.koyeb.app`; D1 binding `DB` points to the same primary D1 | Deployed config; integration not live-probed here |
| Primary D1 | `database-comms-hub` | 103 user tables; schema migrations `0033_intelligence_attribution_deadlines`, `0032_intelligence_decision_ledger`, `0031_guest_article_controlled_outbox` | Deployed D1 read |
| Restore D1 | `COMMS_HUB_RESTORE_DATABASE` (`2daeac6b-2c4e-4e74-b710-2c72bf7f94ff`) | 97 user tables; latest migration `0031_guest_article_controlled_outbox`; no intelligence ledger tables | Deployed D1 read |
| R2 | `comms-hub`, `comms-hub-private`, `comms-hub-restore` | all exist; observed lifecycle rules abort incomplete multipart uploads after 7 days; no object-retention or deletion overlay observed | Deployed config |
| Koyeb | AIMS release target | `koyeb:min-instances:check` and live release metadata not run from this environment; no Koyeb connector/credentials were available | Pending |

The API key, session secrets, and D1 proxy token were checked for binding presence only; their values were not read or recorded. The zone route listing for `jonathan-harris.online` returned no Worker routes; the gateway is configured through a Worker custom domain. No AIMS Worker custom domain was returned by the Worker domains listing. Do not infer end-to-end availability from bindings alone.

## Section 3 ground-truth verification

| Prompt claim | Current evidence and correction |
|---|---|
| Unified channel model, explicit DM/comment type, adapters do not own policy | Confirmed in AIMS Comms Hub channel/domain code and the current operator console. Policy remains in AIMS. Evidence class: source. |
| Intake → analysis → strategy/context/intelligence → draft → governance → delivery/audit | The code contains these distinct Comms Hub services and delivery checks. The path is distributed across services rather than one linear call; follow actual request/worker paths when adding capture. Evidence class: source. |
| Grounding, provider health, durable jobs, quarantine, backups and form routing already exist | Confirmed in the AIMS service tree, runtime config and backup/housekeeping services. They are reuse points, not authorization to create new sinks or schedulers. Evidence class: source. |
| Smart Response and governance use fixed thresholds | Static policy/score constants remain source-defined; no outcome-calibration or learning path is part of this release. Do not treat the proposal's example numbers as current values without checking the exact call path. Evidence class: source. |
| `comms_hub_autonomy_outcomes` is the append-only longitudinal record | Incorrect. It is a current per-conversation projection. Migrations `0032`/ `0033` add append-only decision, outcome and attribution-state events plus a projection. Current send/hold capture still needs a complete action-path inventory. Evidence class: source/test. |
| No correction capture exists | Incorrect. AIMS has authenticated, fixed-category correction capture associated with a decision; raw message text/diffs are not stored. AIMS-UI PR #293 completes the operator correction surface and digest presentation. Evidence class: source/test/in-flight. |
| No outcome after an autonomous reply exists | Partially corrected. AIMS captures held/autonomous outcomes and can expire or confound attribution. It does not yet establish a complete taxonomy for repeat questions, confusion, complaints, human requests, conversion, form starts, or silence across all paths. Silence stays ambiguous absent an explicit signal/deadline. Evidence class: source/test. |
| Memory, content-gap loop, self-model, replay harness, experiments and post-send quality review are absent | Confirmed as future work; these belong to later phases and remain disabled/out of scope here. Evidence class: source review. |
| Outreach has deterministic qualification, hard gates, outbox, suppression and controlled mode | Confirmed. Outreach is a separate service; it is not routed through Comms Hub auto-replies. Existing rubric and reply classification remain fixed and are not trained by the new ledger. Evidence class: source/test. |
| The repositories share a need for D1/R2, MAST, routing, audit and RBAC | Confirmed. AIMS owns policy, authorisation, persistence and worker logic; AIMS-UI is a client/presentation surface. No independent UI learning store is permitted. Evidence class: source. |

## Immutable safety and privacy invariant map

Evidence links below point to the current AIMS `main` SHA above. A test filename names the checked suite; source inspection alone is not treated as a test result.

| Invariant | Enforcing surface | Named regression evidence / remaining gap |
|---|---|---|
| Fail closed for safety, legal, privacy, money, repeated conduct, attachments and human review | AIMS reply-safety, conduct, moderation, governance and delivery checks | `test/comms-autonomy-newsletter-verification.test.js` includes takeover, attachment, delay and durable-dispatch cases. Capture additions must not change these outcomes. |
| Prompt injection and all inbound/retrieved text stay untrusted | AIMS prompt-security and reply-safety domains; central model router | `test/openrouter-service-routing.test.js`; preserve existing prompt-security/reply-safety suites when changing a call path. |
| Comms Hub email is reply-only; Outreach remains separate | Separate AIMS service paths, campaign/outbox dispatch and Comms Hub reply draft delivery | `test/outreach-controlled-background-dispatch.test.js` and `test/comms-autonomy-newsletter-verification.test.js`. No shared auto-reply dispatch. |
| Outreach hard gates, suppression, opt-out, decline, bounce, caps, idempotency, leases, one follow-up, no paid-placement acceptance | Outreach qualification, suppression, atomic outbox and controlled dispatch | `test/outreach-controlled-background-dispatch.test.js`; `test/book-feature-campaign.test.js`; existing campaign hard-gate suites. |
| London business hours and reply delay remain hard bounds | Existing delayed-action/MAST delivery path | `test/comms-autonomy-newsletter-verification.test.js` cases “retained calendar-day reply delay rolls DST weekends to Monday business hours” and “real durable scheduler waits until the retained due time and dispatches once across DST”. |
| ZDR-only, `data_collection=deny`, no provider or data sink added | Existing central OpenRouter route and configuration | `test/openrouter-service-routing.test.js`; Outreach uses the same central privacy router. |
| MAST is the only scheduled-job owner | Existing governed housekeeping/worker loops | `services/comms-hub/housekeepingService.js` dispatches `intelligence_attribution_expiry`; no new scheduler introduced. |
| Ledger facts append-only, idempotent and content-free; current projection may advance | `recordAutonomyOutcome`, `recordIntelligenceDecision`, event and projection tables | `test/comms-hub-intelligence-ledger.test.js`: bounded idempotent decisions, append-only expiry, confounding, missing vs zero, suppression, disabled capture and storage failure. |
| Correction payload is fixed and content-free | AIMS authenticated correction endpoint and repository validation | `test/comms-hub-intelligence-ledger.test.js`: approved correction categories, linked decision, no message/body/address fields. UI contract is tested in PR #293. |
| Subject deletion/suppression removes identity links | AIMS identity archive repository and suppression trigger | `test/comms-hub-contact-conversation-lifecycle.test.js`: live deletion and suppression unlinking. A candidate restore-time tombstone overlay and tests are now in PR #677. Exact-head CI is pending; historical R2 SQL bytes are still retained, with no expiry policy observed, so this is not yet a full stored-backup deletion claim. |
| Backup/restore validates checksums, manifests and counts | `services/comms-hub/backupService.js` | `test/comms-hub-phase4-hardening.test.js`: checksum/count/empty-target failure paths. Restore D1 currently trails production schema by two migrations. |

## Phase 1 design and current implementation status

### Signal and attribution contract

- A decision represents one idempotent action keyed by an opaque source reference; service key is `comms_hub` or `outreach`. It stores bounded channel/intent/action/decision/risk/confidence/policy-version fields, not message text, addresses, recipient details or raw content.
- System outcome facts are immutable events. Attribution changes are immutable status events with a derived projection. Existing states are `pending`, `observed`, `expired_no_signal`, `confounded`; absence of a projection is `missing`. A measured zero is a count value only when collection is enabled and a query succeeded. Disabled, unavailable, error and zero are distinct.
- Current deadlines: chat 1 hour; held action 7 days; other actions 14 days. A later autonomous reply during an earlier pending window marks the earlier attribution `confounded`. Housekeeping runs expiry through the existing worker path.
- Do not infer “resolved” or positive outcome from silence. No learning/calibration/self-model/campaign progression is active in Phase 1.

### AIMS and AIMS-UI contract

- AIMS is authoritative for RBAC and routes. Current backend has the authenticated decision lookup and correction endpoints, plus `GET /comms-hub/intelligence/digest` with `read_metrics` authorisation.
- Correction request is fixed category/type plus idempotency key; response links `correction.decisionId`. UI sends no message text, raw before/after text, diff, policy, capability or authorisation fields.
- Digest is a seven-day, read-only aggregate. It distinguishes capture disabled/unavailable from measured zero and exposes handled/outcome/correction totals and each attribution state; learning and cost remain explicit inactive/not-recorded states.
- `COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED` and `OUTREACH_INTELLIGENCE_LEDGER_ENABLED` default to false in AIMS config. Effective Koyeb environment values were not available; do not claim the production flags are off until checked. All behaviour-change/learning/campaign flags remain off.

### Phase 1 coverage and closure criteria

| Requirement | Current status |
|---|---|
| Additive schema and manifest entries | Implemented through migrations `0032` and `0033`; both are present on primary D1. |
| Idempotent Comms Hub held/send and Outreach dispatch capture | Implemented for the current call sites; `recordAutonomyOutcome` and Outreach dispatch tests exist. A complete autonomous-action call-site inventory plus one-record-per-action coverage test is still required. |
| Correction capture and digest metrics | AIMS backend implemented and tested. UI is in PR #293; exact-head validation and Trusted Autonomy admission must pass before merge. |
| Attribution expiry, confounding and missing/zero distinction | Implemented and tested in AIMS. |
| Live contact/suppression deletion | Implemented for live D1 identity links and tested. |
| Historical backup and restore deletion safety | Candidate implemented in PR #677: migration 0034 records erased subject references and restore validation reapplies them to historical intelligence links. Exact-head CI is pending. Old R2 export bytes are not rewritten or expired; physical deletion across stored backup bytes remains unresolved. |
| Backup/restore schema parity | Primary D1 is at `0033`; restore D1 is at `0031`. Fresh restore import uses the archived schema and validates current optional tables; test and run the migration/restore path before claiming operational readiness. |
| Koyeb min instances, effective flags, live gateway-to-AIMS API probe | Pending: deployment metadata/credentials were not available from the current environment. |

## Repository gates, rollout and rollback

- Current AIMS gates are the pinned Node/npm workflow plus `npm run verify`, `npm run verify:release`, `npm run secret:scan`, `npm audit --omit=dev --audit-level=high`, `npm run comms:migrate:status`, migration/reliability/import-graph/outbound-timeout suites, and `npm run koyeb:min-instances:check` where the environment is available. Run on exact PR HEADs; never reinterpret a missing check as passed.
- AIMS-UI uses `npm run validate`, exact-SHA artifact verification and deployed integration only when release metadata/credentials exist. Do not run AIMS `npm run verify` in AIMS-UI.
- Keep both capture flags default-off and behaviour-change flags off. Roll back Phase 1 by reverting the AIMS code commit and additive migration consumers; do not delete/rewrite shipped migrations. The AIMS-UI PR can be reverted independently. No flags are enabled as part of merge.
- Observe only: capture-failure count, decisions by service/action/status, attribution state counts, corrections by fixed category/type, backup/restore validation and deletion-overlay mismatch count. Never treat missing/disabled/error as zero.
- Before Phase 1 completion, add and pass restore/deletion tests using a backup created before deletion and verify the restored target contains no deleted subject links; enumerate every autonomous send/hold/dispatch path and assert one decision plus an outcome status; verify primary and restore migration state; update the exact-head PR bodies with actual results.

## Review state and blockers at this evidence cut

- PR #293 must remain unmerged until its current exact-head `npm run validate`, exact-SHA artifact job, and Trusted Autonomy admission all pass. The observed Trusted gate failure says the required `Validate AIMS UI` workflow has no successful `pull_request` event for the exact head; its `pull_request_target` attempt ended in `startup_failure` without jobs. This is a merge blocker and is not to be bypassed.
- The live primary/restore schema discrepancy and unverified restore-time tombstone overlay block a “Phase 1 complete” claim. Historical R2 export bytes remain a deletion/retention risk.
- No 90-day operational result is claimed. The 90-day acceptance remains pending by definition.

## Evidence references (AIMS `main` at `a197399cb874082683be5badf57c48d25c84ce3e`)

- [Default-off intelligence flags](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/services/comms-hub/config.js#L684)
- [Held/send ledger capture, append-only events, deadlines, and confounding](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/services/comms-hub/repositories/commsOperationsRepository.js#L1717)
- [General decision capture and metrics aggregation](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/services/comms-hub/repositories/commsOperationsRepository.js#L1923)
- [Authenticated decisions/correction/digest routes](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/services/comms-hub/routes/index.js#L1391)
- [MAST-owned attribution expiry dispatch](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/services/comms-hub/housekeepingService.js#L278)
- [D1 ledger schema, suppression unlink trigger and correction schema](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/services/comms-hub/migrations/0032_intelligence_decision_ledger.sql#L5)
- [Attribution deadline migration](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/services/comms-hub/migrations/0033_intelligence_attribution_deadlines.sql)
- [Live contact deletion and conversation hard-deletion paths](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/services/comms-hub/repositories/commsIdentityArchiveRepository.js#L55)
- [Backup restore checksums, schema and record-count validation](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/services/comms-hub/backupService.js#L174)
- [Ledger, attribution, correction, suppression and failure-path tests](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/test/comms-hub-intelligence-ledger.test.js#L71)
- [Live deletion and suppression tests](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/test/comms-hub-contact-conversation-lifecycle.test.js#L112)
- [Backup and restore validation tests](https://github.com/Jonathan-Harris1975/AIMS/blob/a197399cb874082683be5badf57c48d25c84ce3e/test/comms-hub-phase4-hardening.test.js#L260)

## Implementation update on the Phase 1 closure branch

The AIMS same-repository branch `codex/comms-intelligence-phase0-1-closure` adds migration `0034_intelligence_subject_deletion_tombstones`, registers it in the migration manifest, records deleted subject references before a decision link is removed, reapplies the current tombstone ledger to restored historical decision links, and adds a regression test using a pre-deletion backup fixture. Its exact-head tests and migration gates are pending. The previous statements about restore reintroduction describe the verified main baseline; they are not evidence that this candidate change has passed.

This change prevents reintroduction of tombstoned intelligence links during a validated restore while the primary D1 tombstone ledger is available. It does not rewrite or physically remove those rows from immutable historical R2 SQL objects. Current R2 lifecycle configuration only aborts incomplete multipart uploads; no expiry policy was observed. Full deletion across stored backup bytes still requires an approved retention/deletion mechanism and is not claimed complete by this candidate.

### PR #677 candidate implementation (15 December 2026)

- Added `0034_intelligence_subject_deletion_tombstones` with an append-only opaque-reference tombstone table and BEFORE DELETE capture trigger.
- Registered migration 0034 in the migration manifest.
- Restore validation applies current primary-D1 tombstones in bounded parameter batches after validating the source export's manifest/counts; it verifies no matching decision links remain before marking restore validation successful.
- Added live contact deletion/suppression tombstone assertions and a pre-deletion backup restore regression test.
- Exact-head CI is in progress; this candidate is not yet accepted evidence. Historical R2 SQL blobs still contain their original bytes and this candidate does not physically rewrite them. Keep that retention/deletion issue explicit until an approved policy and verified implementation resolve it.


## Current evidence update — 15 December 2026, 03:15 UTC

This section supersedes the 01:45 UTC status text above wherever it describes repository heads, PR state, migration state, deployment verification or completion.

### Repository and review state

- AIMS main is 9fda5203515f40bd761bb26180b8c90fe21924ac. PR #677 (merge SHA 47630fe5ab0fc204b16025b8c66f24370574a208) merged the Phase 0 audit and additive tombstone/restore overlay; PR #679 (merge SHA b15a79b31b9d62252516d5a09d4637580c95c0a5) merged action-capture tests and the evidence refresh; PR #678 (merge SHA 9fda5203515f40bd761bb26180b8c90fe21924ac) reconciled its superseded branch with no code delta. AIMS-UI main is df8051cdccf2ef4e8d4571e80df606dccdcf06b2; PR #293 merged the authenticated correction client and read-only digest surface.
- There are no open AIMS or AIMS-UI PRs at this evidence cut. PR #679 exact-head AIMS CI run 49451746751, CodeQL run 49451746666, security/repository-quality run 49451746776, Item 6 hardening run 49451746735 and Trusted autonomy admission passed at head 80e1356af7774a6617bdbc91a72343f121cdf5d1; it had no review threads. PR #678 reconciliation head 6b6183a412a439e9c67e2c7616f0a4154cd5b490 passed AIMS CI run 49452648889, CodeQL run 49452648664, security/repository-quality run 49452648937, Item 6 hardening run 49452648777 and Trusted autonomy admission. Its final tree had no code delta from the then-current main.
- The initial #678 branch was not merged with its stale migration edit: the applied 0034 source/checksum remained unchanged. The reconciled no-code-delta head passed normal exact-head checks and merged as #678.
- A Cloudflare Workers build check can be attached to a PR head; that check alone does not establish that the production deployment serves that SHA. Current production version attribution and live API/UI health have not been independently confirmed here.

### Live Cloudflare state checked read-only

- Primary D1 database-comms-hub (1c926f7c-4c5d-4fac-b26d-839db5e6c66e) records migration 0034_intelligence_subject_deletion_tombstones applied at 2026-12-15T02:32:06.369Z, after 0033, 0032 and 0031.
- Restore D1 COMMS_HUB_RESTORE_DATABASE (2daeac6b-2c4e-4e74-b710-2c72bf7f94ff) remains at 0031_guest_article_controlled_outbox; it has none of the intelligence ledger/tombstone tables. Do not run restore or claim operational restore parity until the supported migration/restore procedure is completed and verified.
- R2 buckets comms-hub, comms-hub-private and comms-hub-restore exist. Observed lifecycle rules abort incomplete multipart uploads after seven days; no object-expiry or physical deletion policy was observed. The tombstone overlay protects a validated restore only while the primary tombstone ledger is available; it does not erase historical R2 object bytes.
- AIMS and AIMS-UI Worker names and their D1 bindings were observed in the prior read-only inventory; current live build-to-production SHA attribution and live gateway-to-AIMS request health remain unverified. No secret values were read.
- Koyeb release metadata, minimum-instance check and effective runtime flags remain unverified because this environment has no Koyeb credentials/release metadata. Source defaults for both intelligence capture flags are false; effective deployed values are not claimed.

### Phase 0 design gate disposition

The audit verified the Section 3 statements against source and tests, corrected the projection/append-only distinction, and mapped safety, prompt-security, separation of Comms Hub replies from Outreach, dispatch caps/suppression/consent, London scheduling bounds, ZDR routing, MAST-only scheduling, content-free/idempotent ledger capture, fixed-category correction capture, deletion and restore validation, and backup integrity. The signal/attribution taxonomy and deadlines, distinction among missing/pending/expired/confounded/measured-zero/unavailable, D1 and authenticated AIMS API ownership, UI request/response contract, default-off rollout, metrics and rollback are specified above.

Phase 0 evidence review and the Phase 1 source/test scope are merged and exact-head CI verified. Production is not described as operationally ready: restore D1 remains behind, effective Koyeb flags and minimum-instance state are unavailable, production Worker-to-source attribution and live gateway-to-AIMS health are unverified, and historical R2 bytes remain retained. Rolling 90-day outcome criteria are not yet measurable.

### Phase 1 acceptance ledger

| Criterion | Evidence at this cut |
|---|---|
| D1 decision/outcome/attribution schema and authenticated API contract | Merged AIMS main; migrations 0032–0034 recorded on primary D1; restore D1 remains at 0031. |
| Default-off, content-free and idempotent capture; held/send/Outreach path inventory and action evidence | Merged capture implementation plus #679 exact-head runtime and inventory tests; its AIMS CI and Trusted admission passed. |
| Attribution deadlines, expiry, confounding and missing-versus-zero metrics | Merged AIMS implementation and passing AIMS CI; no learning or behaviour-change flag enabled by this work. |
| Correction endpoint and operator correction/digest flow | AIMS #677 and AIMS-UI #293 merged; exact AIMS contract is authoritative. |
| Live deletion and restore overlay | Merged migration 0034 and restore validation code; primary D1 applied. Restore database is behind and physical deletion from historical R2 objects is not provided. |
| Exact-head checks and open PR reconciliation | #679 checks listed above green; #678 admission failed/high risk and CI absent. Neither branch protection nor Trusted admission may be bypassed. |
| Deployment and operational demonstration | Pending: production Worker SHA attribution, Koyeb gates/effective flags, restore database migration/restore exercise and gateway-to-AIMS health probe. |
| Rolling 90-day outcome criteria | Pending; no qualifying 90-day operating window has elapsed. |



### Post-merge verification details (15 December 2026, 03:15 UTC)

- AIMS #679 exact head 80e1356af7774a6617bdbc91a72343f121cdf5d1 merged as b15a79b31b9d62252516d5a09d4637580c95c0a5. AIMS CI run 49451746751 passed verify, docker, Headroom image, exact-SHA release gate and ci-gate; CodeQL, security/repository-quality, Item 6 hardening and Trusted autonomy admission passed.
- AIMS #678 exact head 6b6183a412a439e9c67e2c7616f0a4154cd5b490 merged as 9fda5203515f40bd761bb26180b8c90fe21924ac after AIMS CI run 49452648889 and security, CodeQL, Item 6 and Trusted autonomy checks passed. It merged a tree identical to current main at reconciliation time; no migration 0034 change was shipped by that PR.
- AIMS-UI #293 merged at df8051cdccf2ef4e8d4571e80df606dccdcf06b2. Exact-head Validate AIMS UI run 49449127870 passed its five jobs, including validation, artifact verification, release gate and ci-gate.
- Current package metadata: both repositories specify Node 24.24.0. AIMS CI installs npm 12.2.2 (the earlier prompt snapshot's 12.2.3 was stale); AIMS-UI defines npm run validate and does not define npm run verify.
- AIMS verify:release passed in exact-head CI. The current AIMS workflow does not invoke npm run comms:migrate:status or npm run koyeb:min-instances:check. Primary and restore migration manifests were read directly in D1; the Koyeb script/live release check could not be run because release metadata/credentials are unavailable.
- Latest observed AIMS deployment: deployment fa3d2116-0f75-428d-8d90-905f6ccd3260, 100% version c49df906-5d55-4e72-bfeb-f10064d858ab, created 03:09:07Z. Latest AIMS-UI gateway deployment: 1e6e5d87-f154-4f65-8b55-4a784cef260b, 100% version 4c991674-a15b-4f73-bd51-ea3a28f36b94, created 02:46:16Z. Version metadata did not provide a source SHA, so neither deployment is attributed to a repository commit here. Both Worker settings bind to primary D1; the gateway AIMS_API_BASE_URL points to the documented Koyeb host. Secret values were not read.
- Source defaults for both intelligence capture flags are false. The AIMS Worker settings have no intelligence flag bindings; effective backend/Koyeb values were not observable, so production flag state remains unverified. No feature or campaign flags were enabled as part of these merges.
