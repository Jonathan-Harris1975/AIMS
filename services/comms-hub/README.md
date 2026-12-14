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

Comms Hub uses two complementary knowledge sources. Cloudflare AI Search (`COMMS_HUB_AI_SEARCH_INSTANCES`) grounds general website/content answers from approved indexed material. The bundled Jonathan Harris ebook catalogue is a separate first-party authoritative source for book availability and book recommendations.

Book discovery is deterministic at the final drafting step when verified catalogue candidates exist. AIMS selects from the local catalogue, records those books as first-party evidence, uses the exact canonical `jonathan-harris.online/ebooks/` URLs and does not substitute third-party titles from model memory. Broad requests such as “what books are available on artificial intelligence?” return a curated general-AI starting set; specific industry requests use scored catalogue matching. If a specific request has no verified match, the model is instructed to ask a short clarifying question rather than invent a title.

`GET /comms-hub/ai/status` exposes the approved AI Search instances, the latest AI Search diagnostics and first-party catalogue integrity/counts. AI Search provider outcomes are also recorded into the operational provider-health telemetry. This makes an indexing/token/provider problem visible instead of silently presenting a configured-but-unverified knowledge layer.

Routine Comms Hub model routing is free-first but availability-first: production defaults use Dots3-Note as the common free primary and then the paid economy safety net. Optional free backup/fallback models can still be configured explicitly, but are not enabled by default because shared free pools can be rate-limited or incompatible with the mandatory ZDR/data-collection policy.

## Business-hours policy

The first substantive AIMS email response and the processed Jotform reply are scheduled **2-3 calendar days after the first inbound message**. A target falling on Saturday or Sunday rolls forward to Monday. Delivery is restricted to **Monday-Friday, 09:00-17:00 Europe/London**, and the delayed-action worker re-checks that window at execution time.

Human takeover uses the same weekday 09:00-17:00 window. Inside the window CogniPal can proactively request a live hand-off when confidence, dissatisfaction or safety logic requires Jonathan. Outside the window CogniPal and supported DM flows direct the visitor to the verified Contact Me Jotform; conversational callback-email capture is disabled by default.

Primary controls include:

- `COMMS_HUB_BUSINESS_TIMEZONE=Europe/London`
- `COMMS_HUB_BUSINESS_START_HOUR=9`
- `COMMS_HUB_BUSINESS_END_HOUR=17`
- `COMMS_HUB_EMAIL_INITIAL_REPLY_DELAY_ENABLED=true`
- `COMMS_HUB_FORM_REPLY_DELAY_ENABLED=true`
- `COMMS_HUB_REPLY_DELAY_MIN_DAYS=2`
- `COMMS_HUB_REPLY_DELAY_MAX_DAYS=3`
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

Use authenticated `GET /comms-hub/workers/health` (`read_metrics`) for background-loop monitoring. A stale overall state returns HTTP 503; healthy/degraded states return 200 and retain the detailed worker statuses. `GET /comms-hub/metrics` includes the same current worker-health summary alongside historical communications metrics.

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

Comms Hub migrations are additive and are applied/checkable through the existing migration tooling; the current required manifest ends at `0032_intelligence_decision_ledger`. The runtime D1 bridge under `workers/comms-hub-data-plane/` has a narrow authenticated SQL contract. Conversation/worker operational state is durable in D1, while private attachments and workflow artefacts use the configured Comms Hub R2 lanes.

### Intelligence outcome ledger (observe only)

`COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED` defaults to `false`. When enabled, Comms Hub records allow-listed decision features and append-only hold/send outcomes in D1, including form-lane decisions, social moderation actions and operator replies. AIMS-UI lets an operator load and edit the latest unsent AI draft and select a fixed reason category. The send records a separate operator decision and links a changed draft to its prior AI decision; unchanged drafts are not labelled as overrides. Free-text justification and message bodies never enter the ledger. This does not change reply eligibility, timing, routing or delivery. Source references are hashed; message text and addresses are not copied into the ledger. Contact deletion, conversation deletion, Outreach suppression and the existing janitor remove linked rows, and D1 backups include both ledger tables. Model, prompt, policy and parameter version shifts, captured provider incidents, and Book Feature configuration transitions can mark affected decisions as confounded. Guest Article decisions now carry a privacy-safe hash of the governed campaign parameters so changes can mark affected windows as confounded. Holiday dates and provider-side moderation reversals outside recorded AIMS actions have no current source. Delivered/failed social-message status is joined to the originating decision through the hashed provider receipt; read receipts are not treated as delivery confirmation. Routed form decisions retain their ledger ID in the existing private editorial brief claim/consume contract and record publication or reconciliation. The existing metrics response includes an observe-only digest skeleton, and governed daily housekeeping expires silent Comms Hub attributions after seven days and Outreach attributions after sixty days. Coverage remains partial: post-send retractions, delivery attribution on channels without delivery status callbacks, and downstream form performance metrics are not currently sourced. Weekly reflection/digest generation belongs to a later phase.

## Production controls

Use `config/production.defaults.env`, `config/comms-hub-all-channels.env.example`, `.env.example` and `services/comms-hub/config.js` as the configuration source of truth. Keep secrets in Koyeb/Cloudflare secret stores. Outreach remains separately controlled by `AIMS_OPERATION_OUTREACH_ENABLED` and is not part of Comms Hub channel activation.

`COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED=false` by default for both Comms Hub and Outreach capture. When enabled, the shared D1 ledger records allow-listed decision snapshots and selected hold, send, qualification, classification and outcome events. It stores no message text, address, provider secret or model rationale. Ledger writes do not participate in eligibility, suppression, campaign mode or delivery; a write failure is logged in redacted form and cannot change those paths. Contact erasure, conversation deletion and Outreach suppression remove linked rows; daily housekeeping prunes expired ledger records under the seeded 365-day policy and records silence after the seven-day Comms Hub and sixty-day Outreach windows. The existing metrics response carries a schema-versioned observe-only digest skeleton marked with partial coverage. This feature does not learn, alter thresholds or change behaviour. Roll back capture by setting the flag to `false` and redeploying; removing the additive schema requires the approved D1 recovery procedure and a pre-migration backup, never manual table drops. Watch decision/outcome counts by service, channel, action, event and trust class, capture-failure warnings, retention/deletion counts and the partial-coverage label. Run `npm run verify`, `npm run secret:scan` and the configured D1 migration/restore checks before release. Full action and outcome coverage remains incomplete, so ledger aggregates are not success-rate evidence.

Before enabling a channel, verify D1, provider credentials, webhook signatures, required account/family IDs, provider health and the relevant worker flags. Missing required live configuration should fail readiness rather than silently pretending the channel is active. For production release validation, `KOYEB_TOKEN` and `KOYEB_SERVICE` are mandatory GitHub Actions secrets available to the production deployment job; the token is never emitted by the verifier.

Useful verification commands are `npm run verify`, `npm run secret:scan`, `npm audit --omit=dev --audit-level=high`, `npm run comms:migrate:status` and `npm run koyeb:min-instances:check`.


### Restore database bootstrap

When governed backups are enabled, AIMS resolves `COMMS_HUB_RESTORE_DATABASE` (default: `COMMS_HUB_RESTORE_DATABASE`) against Cloudflare D1 and creates it when absent. Monthly housekeeping deletes and recreates this isolated database before importing the latest complete backup, so every restore test starts empty. `COMMS_HUB_RESTORE_DATABASE_ID` is retained only as an optional explicit UUID override; leave it blank in production so name-based discovery follows a recreated database UUID. The production `D1_UUID` is never accepted as a restore target.

AI Search retrieval is fail-soft at runtime: missing/unindexed search evidence does not take the AI workflow offline. Evidence-required replies without retrieved evidence remain human-review-only. Book discovery does not depend on AI Search retrieval because verified catalogue records are injected as first-party evidence.
