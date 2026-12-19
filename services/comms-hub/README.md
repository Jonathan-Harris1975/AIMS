# AIMS Comms Hub

Comms Hub is the unified communications service inside AIMS. It is mounted at `/comms-hub` and shares the AIMS process, authentication, model routing and operational infrastructure.

## Supported channels

| Channel | Inbound | Outbound / operator actions |
|---|---|---|
| one.com `info@` email | IMAP polling and threading | governed SMTP replies |
| Jotform | verified webhook intake, fields and attachments | processed-form replies and workflow actions |
| CogniPal website chat | signed first-party intake/sync | grounded AI replies and proactive hours-aware human takeover |
| Facebook | DMs and comments | DM/comment replies and supported moderation actions |
| Instagram | DMs and comments | DM/comment replies and supported moderation actions |
| YouTube | comments | comment replies and supported moderation actions |

YouTube private DMs and live chat are outside the current adapter contract.

## Unified queue and Smart Response

Comms Hub persists channel messages and metadata in D1, exposes a filterable operator queue and keeps social `dm` and `comment` thread types explicit. AIMS-UI uses those fields to keep private messages and public comments in separate work queues.

The AI layer supports analysis, priority, response proposals, channel capability checks, idempotency, conduct/profanity controls and policy-gated autonomous responses. Safe answerable replies auto-send on enabled channels; security, legal/privacy/money risk, repeated conduct, attachment and explicit human-review cases remain fail-closed.

## Knowledge grounding and book discovery

Comms Hub uses two complementary knowledge sources. Cloudflare AI Search (`COMMS_HUB_AI_SEARCH_INSTANCES`) grounds general website/content answers from approved indexed material. The production allowlist comprises `jonathan_harris_online`, `transcripts` and `blog`; unrelated indexes remain unapproved. Existing deployment overrides take precedence, so confirm the effective runtime allowlist after rollout. The bundled Jonathan Harris ebook catalogue is a separate first-party authoritative source for book availability and book recommendations.

Book discovery is deterministic at the final drafting step when verified catalogue candidates exist. AIMS selects from the local catalogue, records those books as first-party evidence, uses the exact canonical `jonathan-harris.online/ebooks/` URLs and does not substitute third-party titles from model memory. Broad requests such as “what books are available on artificial intelligence?” return a curated general-AI starting set; specific industry requests use scored catalogue matching. If a specific request has no verified match, the model is instructed to ask a short clarifying question rather than invent a title.

`GET /comms-hub/ai/status` exposes the approved AI Search instances, the latest AI Search diagnostics and first-party catalogue integrity/counts. AI Search provider outcomes are also recorded into the operational provider-health telemetry. This makes an indexing/token/provider problem visible instead of silently presenting a configured-but-unverified knowledge layer.

Routine Comms Hub model routing is free-first but availability-first: production defaults use Dots3-Note as the common free primary and then the paid economy safety net. Optional free backup/fallback models can still be configured explicitly, but are not enabled by default because shared free pools can be rate-limited or incompatible with the mandatory ZDR/data-collection policy.

## Business-hours policy

The first substantive AIMS email response and processed Jotform reply target **30–45 minutes** during the established delivery window. Scheduled first replies use a deterministic 30–45 minute target from receipt, reserving time for polling and processing; aged replies become due promptly. Delivery remains restricted to **Monday-Friday, 09:00-17:00 Europe/London**, with the next business opening for out-of-hours messages. The worker advances unattempted legacy first replies without changing their idempotency keys or send-time controls. Email and social polling are capped at 15 minutes and delayed-action polling at five minutes. These are response objectives, not permission to bypass holds or provider limits.

Human takeover uses the same weekday 09:00-17:00 window. Inside the window CogniPal can proactively request a live hand-off when confidence, dissatisfaction or safety logic requires Jonathan. Outside the window CogniPal and supported DM flows direct the visitor to the verified Contact Me Jotform; conversational callback-email capture is disabled by default.

Primary controls include:

- `COMMS_HUB_BUSINESS_TIMEZONE=Europe/London`
- `COMMS_HUB_BUSINESS_START_HOUR=9`
- `COMMS_HUB_BUSINESS_END_HOUR=17`
- `COMMS_HUB_EMAIL_INITIAL_REPLY_DELAY_ENABLED=true`
- `COMMS_HUB_FORM_REPLY_DELAY_ENABLED=true`
- Legacy `COMMS_HUB_REPLY_DELAY_MIN_DAYS` / `COMMS_HUB_REPLY_DELAY_MAX_DAYS` remain accepted for configuration compatibility but no longer determine first-reply due times.
- `COMMS_HUB_HUMAN_HANDOFF_BUSINESS_HOURS_ONLY=true`
- `COMMS_HUB_CALLBACK_EMAIL_CAPTURE_ENABLED=false`
- `COMMS_HUB_AUTO_SEND_ENABLED=true`
- `COMMS_HUB_AUTO_SEND_CHAT_ENABLED=true`
- `COMMS_HUB_AUTO_SEND_EMAIL_ENABLED=true`
- `COMMS_HUB_AUTO_SEND_SOCIAL_ENABLED=true`
- `COMMS_HUB_AUTO_SEND_FORM_ENABLED=true`

## Notification and human-handoff reliability

Operator notifications use the database-backed notification contract. Production notification types are `assignment`, `mention`, `escalation`, `sla_warning`, `sla_breach`, `failure`, `system`, `human_handoff_requested`, `human_callback` and `content_quality_review`. Unsupported values fail as database contract violations rather than being silently ignored. Callback-email capture uses the `callback_email` contact-alias type introduced by migration `0021_notification_delivery_reliability`.

When `emailRequested` is true, notification creation persists the notification first and enqueues a durable `notification_email` delayed action. Delivery state is stored on the notification as `pending`, `sending`, `retry_pending`, `sent`, `reconciliation_required` or `quarantined`; `email_sent_at` and the provider message ID are persisted on success. Temporary pre-delivery failures use bounded delayed-action backoff with a six-attempt ceiling. Permanent provider rejection is quarantined immediately. A transport failure after the SMTP DATA phase may have been accepted by the provider, so that state is **not** blindly retried: it becomes `reconciliation_required`.

The delayed-action worker repairs any missing queue row for a persisted `pending`/`retry_pending` notification, and migration `0021_notification_delivery_reliability` backfills unsent historical email-requested notifications. This means a process restart or an interrupted enqueue does not discard requested notification email. Worker leases and notification success state prevent concurrent workers or replayed work from sending the same notification repeatedly.

Human handoff from website chat, proactive CogniPal review and supported social DM flows uses `human_handoff_requested`; live handoff requests are critical and request notification email. Callback capture emits `human_callback`. These notification writes are no longer discarded behind silent promise catches.

For an uncertain SMTP outcome, inspect provider/mailbox state before taking action. An authorised operator with `manage_workflows` may reconcile with `POST /comms-hub/notifications/:id/email/reconcile` using `outcome` = `sent`, `retry` or `quarantined`. Use `sent` only when provider evidence confirms delivery (optionally include `providerMessageId`); use `retry` only when evidence confirms the original message was not accepted; otherwise keep the item quarantined for manual review.

## Email safety

Production polls only the configured `info@jonathan-harris.online` account. Admin/newsletter mailbox automation is disabled. With `COMMS_HUB_EMAIL_HISTORICAL_BACKFILL_ENABLED=false`, the first enabled poll performs a bounded recovery of the latest `COMMS_HUB_EMAIL_STARTUP_RECOVERY_UID_LOOKBACK` UIDs (default 25) and ignores recovered messages older than `COMMS_HUB_EMAIL_STARTUP_RECOVERY_MAX_AGE_DAYS` (default 14) before establishing the current watermark. This avoids silently skipping messages that arrived shortly before a deployment without turning startup into an unlimited historical import. Mailbox resets/UIDVALIDITY changes still re-baseline before new body fetches. A privileged forced drain can pass `lookbackUids` (maximum 100; default recovery replay 100) to safely re-check recent UIDs; message persistence remains idempotent.

Monthly housekeeping may archive old mail only for the managed Info account. A message is eligible only after it has been persisted in D1, is older than `COMMS_HUB_EMAIL_ARCHIVE_AFTER_DAYS` and belongs to a closed, resolved or already archived conversation. AIMS resolves exactly one selectable server-advertised `\Archive` special-use folder, copies matching UIDs there, and marks the source messages deleted only after the copy succeeds. Missing UIDs are reconciled in metadata. Admin and Newsletter remain outside message automation and are touched only by the explicit Trash/Junk cleanup route.

Email attachments use the same private quarantine, malware scan and clean-promotion flow as form attachments. An unsafe attachment does not silently discard its parent conversation.

## Forms and attachments

Jotform intake is verified before persistence. Attachment URLs are validated, downloaded to private R2 quarantine, scanned, integrity-checked and promoted only when clean. Public exposure is not the storage contract.

Form orchestration quality-gates verified podcast and case-study submissions before editorial reuse. Completeness is scored deterministically; coherence, narrative strength, brand fit, factual risk and best-fit lane are assessed through validated structured AI output. Only one best-fit lane is selected. Below-threshold submissions are held for review; passing submissions can route to blog, social, podcast ingestion, Blotato video or the Zernio mini-series according to enabled lanes.

All five queues have production consumers. Each consumer atomically claims a brief before generation, treats its contents as untrusted editorial direction rather than factual evidence, and releases the claim when a run fails before publication. A brief moves to `consumed` only after that lane's full publication hand-off is confirmed. Irreversible partial publications move to `reconciliation_required`, stale pending briefs expire after the configured age limit, and queue-storage errors fail closed rather than silently falling back to self-directed output. Blotato and Zernio claim one brief per short or series; the long-form blog, social-blog and podcast lanes use the general brief limit.

## Podcast contribution workflow

The contribution state machine covers pre-check, asset requests/review, acceptance/rejection, episode-link recording, backlink request, optional social offer and completion. Routes exist to start and advance the workflow.

The Friday podcast ingestion pipeline claims its editorial brief before script generation and carries the brief IDs and fingerprint through the podcast session metadata. It automatically advances accepted `podcast_contribution` workflows only after RSS publication and the website rebuild have both confirmed success. The episode URL, backlink-request state, social-post offer state and terminal completion are recorded idempotently against the publication session. If RSS is already live but the rebuild or contribution hand-off fails, the brief is held for reconciliation rather than retried as a second episode.

## Website chat

CogniPal is first-party. The website calls same-origin Pages Functions, which sign server-to-server requests into AIMS. AIMS persists the transcript and exposes sync/reply state through the Comms Hub contract. The public copy and operator flow are designed for Jonathan as a solo operator.

## Social monitoring and actions

Facebook/Instagram DMs are supported; Facebook/Instagram/YouTube comments are supported. Social polling is forward-only: the first poll establishes a freshness watermark without importing provider history, and later polls may overlap only as far back as that watermark. Per-message and per-comment timestamps are checked again before persistence, so older DMs/comments returned by a provider page are discarded. This applies to Facebook and Instagram DMs/comments and YouTube comments. Provider writes remain behind policy, approval, channel capability and idempotency controls. The machine-readable capability matrix is exported from `services/comms-hub/config.js` and surfaced through the social status routes.

## Main route groups

Public exact-path intake/health routes have their own verification contract. Other Comms Hub routes are AIMS-authenticated. Important operator/workflow routes include:

- conversation AI analysis and AI-status routes;
- unified queue and priority routes;
- approval and draft-send routes;
- form status/process routes;
- social status/reconciliation/action routes;
- podcast workflow start/advance routes;
- follow-up drain routes;
- chat status, reply and takeover routes;
- provider-health snapshot routes;
- backup/status/restore-validation routes.
- housekeeping status/run/quarantine-review routes;
- explicit quarantine replay, resolve and dismiss routes.

Use the route modules under `services/comms-hub/routes/` as the exact HTTP contract rather than duplicating a long endpoint catalogue here.

## Runtime workers and durable freshness

The current service can run email polling, social polling, workflow evaluation, delayed actions, follow-ups, provider health and runtime supervision. Continuous polling/delayed work requires an AIMS instance to remain available; the retired public wake relay is not part of the current design.

Production Koyeb scaling is release-gated. `.github/workflows/koyeb-deployment-watch.yml` requires `KOYEB_TOKEN` and `KOYEB_SERVICE`, queries the actual service definition and runs `npm run koyeb:min-instances:check` before and after the deployment watch. The verifier fails closed when the service cannot be queried/identified, scaling cannot be parsed or any configured scaling scope has a minimum below 1. A scale-to-zero production definition therefore makes the deployment validation fail.

Migration `0022_worker_heartbeat` stores per-instance heartbeat records for critical continuous worker classes: inbound email, social polling, delayed actions, controlled Outreach dispatch, follow-ups, provider monitoring, intake archive, webhook reconciliation, backup, retention, month-end archive and housekeeping. Each enabled worker exposes its poll cadence, last attempt, last success, last failure, freshness age, instance count and a cadence-derived `healthy`, `degraded` or `stale` state. Disabled worker classes are reported as `disabled`. No message body, address, token or provider secret is stored in this heartbeat table.

Use authenticated `GET /comms-hub/workers/health` (`read_metrics`) for background-loop monitoring. A stale overall state returns HTTP 503; healthy/degraded states return 200 and retain the detailed worker statuses. `GET /comms-hub/metrics` includes the same current worker-health summary alongside historical communications metrics. Its additive `intelligenceSummary` field reports bounded attribution counts, `Disabled`, or `Unavailable`; ledger-query failure does not fail the existing metrics response. The response is not cached.

Phase 1 intelligence decision/outcome capture is opt-in through `COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED` (Comms Hub, default `false`) and `OUTREACH_INTELLIGENCE_LEDGER_ENABLED` (Outreach dispatch, default `false`). It records bounded decision codes and outcome/correction categories only; message bodies, addresses and raw before/after diffs are excluded. The append-only fact tables are separate from the erasable source-link table, which contact/conversation deletion and Outreach suppression clear. Enabling capture does not change reply, review, suppression or Outreach policy.

Migration `0033_intelligence_attribution_deadlines` assigns bounded attribution windows (chat: one hour; held decisions: seven days; other actions: fourteen days). Existing daily housekeeping marks still-pending rows `expired_no_signal` and appends an immutable status event. Silence is recorded as no observed signal, never as success or failure. No scheduler or behavioural change is introduced.

The read-only `GET /comms-hub/intelligence/digest` route (AIMS-authenticated, `read_metrics`) returns a seven-day observe-only summary. It distinguishes disabled capture from measured zero, reports missing/pending/expired/confounded attribution separately, and marks cost as not recorded where no ledger evidence exists. A later autonomous reply within an earlier decision's attribution window appends `confounded` status evidence; no learned behaviour or campaign progression is enabled.

These signals are deliberately separate:

- `/health` and `/livez` prove the AIMS HTTP process is alive;
- `/readyz` proves application/runtime readiness;
- `/comms-hub/workers/health` proves the durable background loops are continuing to advance.

Email polling still honours business hours for mailbox work. Its timer now enters the worker on every configured cadence even outside the delivery window, allowing a safe `outside_business_hours` cycle to record an attempt without fetching mail or claiming a successful poll.

A completed controlled Outreach tick keeps its loop heartbeat fresh even when no campaign is due; it does not imply that any email was sent. Use the campaign outboxes and provider evidence to distinguish a queued message, acceptance, delivery or reply.

## Governed housekeeping

Migration `0023_housekeeping` seeds a conservative 365-day archive-only retention policy and adds durable housekeeping-run and audit-archive checkpoint tables. The daily worker expires stale approvals/forms and webhook nonces, prunes only safe completed records and rolls off provider-health samples while retaining each provider's latest state. The monthly MAST run adds restore validation and backup rotation, private-R2 reconciliation, checksummed audit archival, subject-access export expiry and resolved Info-mail archival. The weekly review reports unresolved quarantine; it never automatically deletes unresolved items.

`GET /comms-hub/maintenance/status` exposes policy health and recent run results. `POST /comms-hub/maintenance/run` requires `confirmation=run-comms-hub-monthly-housekeeping` for a mutating monthly run. `POST /comms-hub/maintenance/quarantine-review` generates the bounded weekly report. Authorised reviewers resolve or dismiss individual records through `/comms-hub/quarantine/:id/resolve` and `/dismiss`, preserving an audit attempt.

## D1 and storage

Comms Hub migrations are additive and are applied/checkable through the existing migration tooling; the current required manifest ends at `0031_guest_article_controlled_outbox`. The runtime D1 bridge under `workers/comms-hub-data-plane/` has a narrow authenticated SQL contract. Conversation/worker operational state is durable in D1, while private attachments and workflow artefacts use the configured Comms Hub R2 lanes.

## Production controls

Use `config/production.defaults.env`, `config/comms-hub-all-channels.env.example`, `.env.example` and `services/comms-hub/config.js` as the configuration source of truth. Keep secrets in Koyeb/Cloudflare secret stores. Outreach remains separately controlled by `AIMS_OPERATION_OUTREACH_ENABLED` and is not part of Comms Hub channel activation.

Before enabling a channel, verify D1, provider credentials, webhook signatures, required account/family IDs, provider health and the relevant worker flags. Missing required live configuration should fail readiness rather than silently pretending the channel is active. For production release validation, `KOYEB_TOKEN` and `KOYEB_SERVICE` are mandatory GitHub Actions secrets available to the production deployment job; the token is never emitted by the verifier.

Useful verification commands are `npm run verify`, `npm run secret:scan`, `npm audit --omit=dev --audit-level=high`, `npm run comms:migrate:status` and `npm run koyeb:min-instances:check`.


### Restore database bootstrap

When governed backups are enabled, AIMS resolves `COMMS_HUB_RESTORE_DATABASE` (default: `COMMS_HUB_RESTORE_DATABASE`) against Cloudflare D1 and creates it when absent. Monthly housekeeping deletes and recreates this isolated database before importing the latest complete backup, so every restore test starts empty. `COMMS_HUB_RESTORE_DATABASE_ID` is retained only as an optional explicit UUID override; leave it blank in production so name-based discovery follows a recreated database UUID. The production `D1_UUID` is never accepted as a restore target.

AI Search retrieval is fail-soft at runtime: missing/unindexed search evidence does not take the AI workflow offline. Evidence-required replies without retrieved evidence remain human-review-only. Book discovery does not depend on AI Search retrieval because verified catalogue records are injected as first-party evidence.

### Intelligence evaluation and self-model (Phase 2–3)

The deterministic replay corpus at `services/comms-hub/intelligence/goldenCases.json` is synthetic, contains no conversation data and is exercised in CI against the existing prompt-injection, URL-grounding, conduct and interaction-signal guards. The scorecard is a regression baseline for those tested safeguards; it is not a claim about live resolution quality. Replay and competence calculations are reporting-only.

Authenticated `GET /intelligence/self-model` (`read_metrics`) reports the supported channel/action registry, 90-day competence cells, worker freshness and whether attribution data is available. A cell stays `insufficient_data` until the minimum observed sample is met; missing, pending and expired attribution do not count as success. `GET /intelligence/self-audit/latest` exposes the most recent redacted weekly reflection report.

MAST invokes the existing `POST /maintenance/run` endpoint with `runType=daily` each Monday, after the prior Monday-to-Sunday window is complete. A weekly key and the existing housekeeping lease make report creation idempotent. It runs only when ledger capture is enabled, stores aggregate reports for at most 365 days, and never changes policy, thresholds, prompts, routing or autonomy. Keep `COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED=false` until the migration and restore/deletion checks are verified in the target environment.

### Intelligence calibration and shadow governance

The shadow report requires both `COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED=true` and `COMMS_HUB_INTELLIGENCE_SHADOW_ENABLED=true`. Both default to false. Keep the report disabled until restore/deletion and controlled-test readiness are verified. The authenticated intelligence digest includes `shadowGovernance` when enabled; the existing weekly reflection includes the same read-only report. Neither path admits a send or modifies a policy. The registry owns four existing confidence/qualification defaults, supplies immutable bounds for prospective tightening, and rejects unknown keys, invalid values and loosening. Actual policy configuration remains authoritative. Roll back by disabling this flag (or reverting the code); leave additive migration 0036 in place. Existing decisions keep a NULL exact score. No historical rows are rewritten.

Calibration uses only trusted system/operator outcome facts, never provider acceptance or silence. Confidence bands remain ordinal. Migration 0036 stores the bounded Smart Response raw pre-action score only while the shadow flag is enabled. The authenticated reviewer/admin endpoint `POST /intelligence/decisions/:decisionId/outcomes` requires a fixed outcome and explicit independent-evidence confirmation. Positive resolution requires an open attribution window; late harm remains harm evidence without rewriting a terminal attribution. Calibration only uses independently adjudicated, attributable autonomous actions, at most one observation per linked contact for the window, with a fixed contact-level training/holdout split. Brier, ECE and cost-weighted Brier are measured on the holdout, never on the training set; fitted maps are not put into effect. The report caps samples to one linked subject/day and only emits structured aggregates, excludes erased subjects, and exposes truncated evidence. Correction categories reaching five distinct contacts create inactive candidate summaries, not instructions or active lessons. Trusted harm recommends demotion; critical harm recommends freeze. No promotion is eligible on this path, irrespective of replay score.

Monitor labelled sample count, evidence truncation, replay failures, correction candidates, proposed demotions and critical harms. No new scheduler, model call, external provider or dependency is introduced. Reviewer-adjudicated outcome capture and exact raw score evaluation are available for controlled testing only. Automated external outcome capture, durable promotion lifecycle, governed entity/playbook memory, hybrid model lanes and actual autonomy actuation remain prerequisites for full phases 4–6. Restore/deletion verification remains required before activation. Never enable live learning merely because this reporting feature is available.


The optional Comms Hub delivery breaker (`COMMS_HUB_INTELLIGENCE_CIRCUIT_BREAKER_ENABLED=false`) is a separate restriction, never permission to send. If explicitly enabled for controlled testing, it requires both evidence flags and verifies the durable, content-free trusted critical outcome latch immediately before autonomous provider handoff (including delayed drafts). Critical harm or unavailable evidence holds delivery at T0 and emits a stable channel-level alert; a favourable event or elapsed time cannot automatically clear critical harm. Existing manual replies, eligibility, approval, suppression, consent and delivery checks remain authoritative. The feature is not activated and does not govern Outreach's separate dispatch routes. The authenticated administrator-only release route requires the exact current incident token and explicit review confirmation, stores release authority in the existing audit chain, and cannot clear any newly arrived critical outcome. The read route reports current state. Release does not grant new autonomy or bypass existing policy. Do not activate pending controlled-test and restore/deletion readiness. Rollback is the existing disabled configuration, with the owner retaining control of any later recovery decision.

### Governed correction lessons (Phase 5 candidate lifecycle)

With the existing ledger and shadow flags explicitly enabled, the existing daily housekeeping reflection stage reconciles persisted scope-level candidates. Five distinct training contacts with structured operator corrections in a 90-day window are required. Permanent holdout contacts, repeated corrections from one contact, unlinked/deleted/suppressed subjects, untrusted feedback and Outreach are excluded. Only a code-owned category/template, scope, lifecycle and timestamps are stored by additive migration 0037; evidence and support are resolved live from the existing erasable subject links. No user text is copied into learning memory or prompts. Insufficient evidence hides support immediately and the daily reconciliation retires the candidate. Neither candidate nor retirement changes delivery. No automatic promotion is possible.

Authenticated reviewer/admin `GET /intelligence/lessons` and `GET /intelligence/lessons/:lessonId` expose bounded current candidates and, on inspection only, up to 20 redacted training decision/correction IDs. Administrator `POST /intelligence/lessons/:lessonId/disposition` accepts only `retired` or `deleted` and records audited restrictive dispositions even when learning is paused. Deleted lessons are no longer exposed; their non-personal scope tombstone prevents recreation. Restore validation reapplies the live terminal lifecycle to both newer and older snapshots after checking original manifest counts. No historical archive is rewritten by this change. Rollback: disable shadow collection and revert code; retain migration/tombstones. Monitor candidate support, expiry, disposition, restore overlay and audit evidence. Active lessons, model/prompt injection, canary and live rollout require the separate promotion gate and are not enabled.

#### Shadow conversation understanding and counterfactual critique

With both intelligence ledger and shadow flags enabled, AI runs retain only
bounded hybrid understanding signals: raw model intent/confidence (distinguishing
missing from zero), deterministic clarification/context evidence, approved evidence
count and disagreement codes. These observations do not change routing, priority,
autonomy, approvals or delivery. Conversation deletion removes the linked AI run.

An additional opt-in `COMMS_HUB_INTELLIGENCE_CRITIQUE_SHADOW_ENABLED` defaults to
false. Only validated, non-deterministic, non-held replies are eligible. The
existing privacy router selects at most one independently namespaced, explicitly
configured free critic and, for a strict revision verdict, at most one free
original-writer attempt. Each request has an eight-second deadline, no paid
fallback, and mandatory denial of data collection and zero-data-retention.
Unavailable independent capacity is recorded, not interpreted as a pass. A
hypothetical revision must pass length, approved evidence, URL, language, security
and explicit no-link checks; its text is never persisted or used to deliver a
reply. Only bounded verdict/defect/revision-status codes are stored. Disable the
additional flag to stop model work; disable the shadow flag to stop hybrid capture.
No schema change or activation is required. Controlled evaluation, validated
quality uplift and production readiness remain separate gates.

#### Evidence-gated competence restriction

The additional `COMMS_HUB_INTELLIGENCE_COMPETENCE_GATE_ENABLED=false` restriction
requires the existing circuit breaker, ledger and shadow flags. When explicitly
enabled, the final autonomous delivery boundary evaluates the exact current
channel/intent/risk/policy-version cell using distinct live linked contacts and
mature attribution cohorts (14-day lag). Credit requires one contact link and
a resolution within its closed attribution window. Future facts cannot
influence historical evaluations; late trusted harm can still trip the separate
recent-harm check. Any recent independently trusted harm,
statistically separated harm or override rate, override ceiling or independently
labelled holdout calibration drift demotes the affected cell to T0. Unknown,
truncated or insufficient evidence holds at T0/T1 rather than being a measured
zero. A result inside control limits is not promotion or permission to send;
existing policy and critical latch remain authoritative. A stable, content-free
per-cell alert records the reason. Manual authorised replies are unchanged.
Authenticated administrator/reviewer `GET /intelligence/competence-control/:channel`
reads the exact cell using intent, risk and policyVersion query parameters.
Rollback by disabling the additional flag; no schema or scheduler change.
Provider/cost anomalies and actual controlled tier promotion remain separate gates.

#### FAQ candidate observations

Reviewer/admin `GET /intelligence/faq-candidates` provides a shadow-only editorial
input. Enable `COMMS_HUB_INTELLIGENCE_FAQ_CANDIDATES_ENABLED` only alongside the
existing ledger and shadow flags; all default off. The fixed four completed UTC
weeks are limited to low-risk autonomous Comms Hub decisions with independently
verified resolutions and an intact action link. Harm, corrections, ambiguous
contact links, current email/domain suppressions and erased subjects are excluded. At least five distinct contacts support a fixed FAQ topic
before it appears, and only a support band is exposed. Disabled, unavailable and
no candidate above the privacy floor are distinct. Bounded or unavailable reads
cannot generate recommendations. No new persistence, model, scheduler, source
text, outbound action, campaign action or automatic editorial intake is added.
Rollback by disabling the dedicated flag. Watch unavailable reads and candidate
stability against independent editorial review before any content integration.

#### Shadow institutional playbooks

Reviewer/admin `GET /intelligence/playbook-candidates` uses the existing
default-off FAQ, ledger and shadow flags. The four closed UTC weeks consider
only distinct non-holdout contacts with an intact action, an independently
adjudicated resolution within a closed attribution deadline, and no recorded
harm, correction, suppression or deletion. Each above-floor topic maps to a
fixed, versioned procedure with required evidence and British-English wording
guidance. The procedure may suggest a clarification or compare a grounded
response pattern; ambiguity and hard gates retain the original hold. Reviewers
can retain or withhold the exact version and closed period through the audited
shadow review route; a review no longer applies if evidence disappears or the
period advances. No raw user wording, references, new tables, model work, live
action or promotion.
Disable the FAQ observation flag to withdraw the view. Monitor availability
and independent reviewer agreement, not sent volume or outcome improvement.

#### CogniPal handoff observations

Reviewer/admin `GET /intelligence/chat-handoff-observations` reads existing
audited in-hours requests and attributable staff takeover evidence. It is
disabled unless ledger, shadow and
`COMMS_HUB_INTELLIGENCE_CHAT_HANDOFF_OBSERVE_ENABLED` are enabled. The four
completed UTC weeks use one request per active contact; suppressed or erased
contacts are excluded. A successful staff mode change must follow the request
within an hour without an intervening request. Published results are bands
with a privacy floor of five, including a separate floor for matched takeovers.
Null means the matched count is below its publication floor, not zero.
Staff takeover does not prove a reply, user satisfaction or resolution.
Out-of-hours form offers are not treated as live requests. There is no chat
routing, model, scheduling, capture or notification change. Disable the
dedicated flag to roll the view back; monitor unavailable reads and evidence
coverage rather than interpreting an absent cohort as a quality outcome.


#### Weekly shadow content-gap brief

Reviewer/admin `GET /intelligence/content-gap-brief/latest` recomputes the last
closed UTC week with the intelligence ledger, shadow and
`COMMS_HUB_INTELLIGENCE_CONTENT_GAP_BRIEF_ENABLED` flags enabled. All remain off
by default. The fixed topic and signal vocabulary ranks coarse support bands,
severity and editorial business value; each displayed signal requires five
distinct, unambiguous live training contacts. Suppressed and erased subjects
cannot contribute. Expired is explicitly no attributed signal, not failure;
repeated decisions do not prove semantic repetition. Factual corrections and
staff handoffs are review leads, not automatically verified first-party
contradictions, rewritten answers or changes to grounding. No raw inbound
content, contact identifiers or exact group counts are read or returned.
An oversized or unverifiable read reports unavailable rather than zero.

The result previews the existing editorial brief envelope and fingerprint.
A default-off internal adapter can re-read the same closed week after an
authenticated, audited administrator decision and verify the exact fingerprint
before invoking the existing blog queue contract. The queue independently
rejects unapproved, stale-status or disabled shadow briefs and atomically
reserves each reviewed week before any pending write. A failed or uncertain
handoff is never replayed without reconciliation. Pickup also requires a
consumer binding that rechecks the fixed week and privacy floor; the existing
production queue does not opt in and will fail closed. No live endpoint or worker
invokes the adapter and there is no automatic publish, enqueue or scheduler.
Roll back by leaving the enqueue flag off or disabling the observation flag.
Monitor unavailable reads and which topics cross the floor; the read audit
contains status only.

Receipt-backed notification lease reconciliation and read-only operational evidence are documented in the [intelligence operations handover](../../docs/COMMS_HUB_INTELLIGENCE_OPERATIONS_HANDOVER.md). The additive maintenance telemetry uses the existing intelligence ledger gate. Automated receipt-only reconciliation is separately default-off and never sends or retries a notification.
