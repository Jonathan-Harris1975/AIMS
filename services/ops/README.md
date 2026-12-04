# Operations service

**Live route prefix:** `/ops`

Owns AIMS weekday morning task sequences, the Friday podcast window and operational readiness endpoints. MAST calls these windows; AIMS executes the individual internal service tasks sequentially.

## HTTP contract

- `GET /ops/windows` — list available operation windows.
- `POST /ops/run/:window` — run a named window.
- `GET /ops/jobs/:id` — inspect operation job state.
- `GET /ops/health` — service health.
- `GET /ops/preflight` — readiness checks for a target service/path.
- `GET /ops/warmup` — warmup-stage readiness.
- `GET /ops/excellence` — operational-excellence snapshot.

## Behaviour

Morning task spacing uses `AIMS_OPERATION_AM_DELAY_MS`. The Friday podcast readiness check flows immediately into the pipeline through `AIMS_OPERATION_FRIDAY_PM_DELAY_MS=0`; the legacy general PM delay remains available for any future multi-service PM window. Task execution uses `AIMS_OPERATION_TASK_TIMEOUT_MS`. `AIMS_OPS_PREFLIGHT_STRICT` controls whether missing readiness inputs become hard failures. Friday AM prepares both Blotato schedule slots and Saturday/Sunday Zernio content. Friday PM runs only the podcast pipeline.

Blotato and the daily Zernio lane run independently of the RSS rewrite task. Tasks remain sequential to control load, but a content failure in one lane no longer suppresses either social provider before its API call.

Model spending reports are advisory. Configured model defaults and existing fallback routes remain active; no automatic model Council or cross-service assignment receiver is installed.

## Implementation

The service entry point, route modules and domain utilities are contained in this directory. Calls from AIMS operational windows use the same authenticated HTTP contract as external suite triggers, which keeps job logging, validation and failure handling consistent.

## Operational rules

- Treat `config/production.defaults.env`, `env.template`, `config/thresholds.js` and the relevant service config module as the configuration sources of truth.
- Secrets belong in the deployment secret store and must not be committed.
- Production HTTP access is protected by the AIMS bearer-auth middleware unless a route explicitly implements a narrower public status/redirect contract.
- Retries are for transient failures only; validation, policy and source-integrity failures fail closed.
- Generated public content must pass its content-quality gates before publication or delivery.
- Durable artefacts and job state use the configured R2/state utilities rather than process memory where a durable store is required.

Accepted async jobs are not treated as finished. The operations service polls each returned `statusUrl` until the child job reaches a terminal state. This applies to the two daily Blotato renders and the Friday podcast pipeline, ensuring MAST pauses AIMS only after actual completion. The Monday daily Zernio lane does not own the weekly mini-series: MAST separately invokes `/zernio/mini-series/weekly` at 14:30 each Monday. MAST also separately invokes `/zernio/podcast/thursday-promo` at 14:30 each Thursday. These independent editorial tasks retain their own job receipts, source/quality gates and bounded recovery, so an optional weekly failure does not falsify the outcome of daily Zernio publication.

Successful and actively heartbeating operation windows remain one-shot for the London calendar day. Failed, `completed-with-failures` and stale interrupted receipts are automatically recoverable after a bounded cooldown. Recovery carries forward successful task results and runs only failed, skipped or unfinished tasks. Configure this with `AIMS_OPERATION_AUTO_RECOVERY_ENABLED`, `AIMS_OPERATION_MAX_ATTEMPTS`, `AIMS_OPERATION_RECOVERY_COOLDOWN_MS`, `AIMS_OPERATION_STALE_AFTER_MS` and `AIMS_OPERATION_HEARTBEAT_MS`. Provider-level slot claims and request IDs remain the final duplicate guard. Terminal duplicate windows, including exhausted recovery, return a settled HTTP 200 response with `terminal=true` and `retryable=false`; only active or cooling-down windows return HTTP 202. This prevents an external scheduler from repeatedly re-triggering a terminal Friday job. If a podcast RSS item is already live and only the website rebuild or publication hand-off fails, the operation records a warning and leaves that downstream work for reconciliation instead of regenerating the episode.

The daily social-blog build hands its current dated RSS item and single generated image to `/zernio/blog-rss/daily`. This handoff waits for a successful blog build. It is separate from the daily evergreen Zernio lane. E-book and paired quiz question/answer content also remain Zernio responsibilities.

The AIMS morning operation prepares weekday social-blog and newsletter content. Friday also prepares Saturday and Sunday evergreen posts through Zernio and the two AI Edge weekend editions. MAST runs the existing social-blog editorial, artwork, QA and publication pipeline on Saturday and Sunday at 08:00 Europe/London; it supplies the London-local publication date and waits for the child job to pass its publication gate. The weekend newsletter sends remain separately scheduled for Saturday 17:10 and Sunday 05:10 Europe/London. No other weekend content-production operation windows are scheduled.


## Verified content completion and recovery

The operation window distinguishes a received HTTP acknowledgement from proof of a completed content task. A child task reporting `skipped` without a confirmed existing artefact, an already-completed provider handoff, or an intentional feature-disable policy is not recorded as finished. An unconfirmed `accepted` or `pending` status is not proof of publication. Such outcomes stay retryable and cannot unblock downstream dependencies.

Durable daily operation receipts retain the confirmed successful tasks. MAST performs bounded checks against the same operation ID; AIMS applies its normal recovery attempt/cooldown budget and resumes only incomplete steps. Never use forced reruns for ambiguous paid renders, posts, newsletters or other externally irreversible handoffs. Provider-specific lease reconciliation and expense controls remain in force.

The standard `AIMS_OPERATION_MAX_ATTEMPTS` budget is kept for the normal window. To prevent early failures from consuming every later recovery opportunity, the same-day AIMS receipt grants **one further bounded attempt** after each MAST continuity slot opens: 15:45 and 18:00 for Monday–Thursday AM; 15:45 and 17:45 for Friday AM; 17:00 and 18:00 for Friday's podcast (all Europe/London). The allowance is limited to the matching Europe/London calendar date and never overrides non-retryable provider failures, daily billing caps or confirmed publication evidence.
