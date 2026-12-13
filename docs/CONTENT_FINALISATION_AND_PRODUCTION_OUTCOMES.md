# Content finalisation and production outcome evidence

This document records the compatible runtime contracts for G01/G04 WP01, WP03
and WP07. It is an implementation/runbook description, not a claim that a
particular release, historical recovery or acceptance window has passed.

## Content Council finalisation

A Content source transaction now saves its exact private source bundle before
Council calls. The immutable source snapshot lives at
`audits/content-master/<month>/<session>/source-snapshot.json`. It includes the
original six source sessions and exact report/evidence keys, content digests,
published-content scan, media evidence, original generation/capture times,
report schema and validation-policy version. Moving a `latest` pointer cannot
select different sources during finalisation. Recovery rereads each original
report/evidence object and checks its digest. Missing, changed, incompatible or
more than 14-day-old snapshots are held.

`finalisation-state.json` uses R2 conditional writes and an owned claim. It saves
validated evidence reviews and accepted editorial, specialist and remediation
sections. A saved section is revalidated before reuse. One malformed or
truncated section gets at most one correction during that finalisation attempt;
the precise validation failure accompanies the original evidence constraints.
Valid earlier sections survive a later section or independent-review failure.

The two monthly **full source-run** attempts remain unchanged. The existing
monthly recovery adapter can schedule exactly one additional **finalisation**
attempt. The operator endpoint
`POST /audits/content-master/jobs/<session>/finalise` with `{"auditMonth":"YYYY-MM"}`
uses the same private claim and allowance. Suite bearer authentication remains
upstream. Duplicate requests, restarts and further monthly recovery events do
not renew this allowance.

Each finalisation attempt has hard limits of 25 minutes, 48 model-attempt
reservations, 90,000 requested output tokens and 1,200,000 input characters. A
route request reserves its first attempt before queue/Headroom waiting. Every
actual provider POST, including compatibility, Flex and provider fallback,
consumes that reservation or durably reserves an additional attempt and its
full token/input allowance before transmission. Routed calls are counted
separately. Lost responses and aborted reservations remain consumed; historical
attempt counters without actual-provider accounting cannot authorise new model
work. Existing HIVE routing, Headroom, authorised models,
provider credit and stricter spending limits remain authoritative. A composed
deadline signal spans queue waiting, Headroom and provider failover; a request
cannot wait past expiry and then begin paid work. These are
bounded request/token allowances, not a claim about a fixed currency cost.
They are separate from the existing five-attempt content-quality policy.

Recovery writes new PDF/HTML files under `finalisation-1/`, retains the original
PDF/HTML, and archives the original JSON at `history/content-audit-initial.json`.
The canonical `content-audit.json` remains the RAMS input. Conditional writes
fence both the canonical report and latest pointer against a late original
worker overwriting a replacement. The JSON manifest
binds the PDF/HTML digests, source snapshot and finalisation provenance. Exact
readback validates all three before changing the canonical latest pointer or
handing off to RAMS. Monthly recovery also verifies the retained PDF/HTML hashes.

RAMS handoff keeps `content-audit:<original session>` and the original canonical
JSON key. RAMS's durable idempotency contract binds that key to the original
operation/run; its existing completion consumer keeps the parent pending until
verified repair/no-action evidence is available. A scheduling/processing
acknowledgement does not close the audit.

### December 2026 legacy report

The inspected failed December report retained JSON/HTML/PDF, its six source
session references, media evidence, visual-quality and podcast-growth results,
and coverage totals. It did not retain the exact original direct
published-content scan or an accepted Council section checkpoint. The missing
scan comprises the original window, 21 page keys and modification times,
normalised page content and links. The pre-change scanner collected that bundle
in memory. Coverage counts and current object listings cannot reconstruct the
bytes observed at that time.
`freshnessLocked` records the original transaction; it is not a substitute for
missing immutable evidence. The adapter therefore returns
`hold-content-exact-input-snapshot-unavailable` for that historical record and
never purchases a third source run or labels newly acquired data as original.
If additional exact retained inputs are found, their provenance must be
established before a separately reviewed import/recovery can be considered.

## Governed linked Website SEO recovery

The historical Website session
`AUD-WEBSITE-acceptance-cea52942ed8f4a12-website` has a failed SEO stage. The
retained stage report, workflow artefacts and job-store tombstone do not contain
its complete analysis request: only 28 priority records remain from the 227
original route records. The missing full route fields and exact original
analysis observation time cannot be reconstructed from those artefacts.
Existing exact-input checkpoint reuse is therefore unavailable for that
historical attempt. Its job, failed reports and source evidence remain intact.

The supported alternative is the narrower, explicitly versioned
`website-seo-recovery/v1` policy. It permits **one SEO-only source dispatch per
original failed Website session**, with no successor-of-successor allowance.
It neither purchases another full audit nor changes the monthly recovery
ledger, full-source attempt count or its adopted original session. The original
Digital Growth and Mobile UX observations must be complete, loaded from their
exact original private keys, unchanged and at most 14 days old. This age limit
belongs to the linked-recovery policy; it does not certify those observations
as current. Other failed required source stages prevent admission.

### Admission and evidence

Use suite bearer authentication for both routes. An audit workflow callback
credential cannot authorise new source acquisition.

```text
GET  /audits/website/jobs/<original-session>/seo-recovery
POST /audits/website/jobs/<original-session>/seo-recovery
```

The POST body contains exactly:

```json
{
  "reason": "exact-analysis-inputs-unavailable",
  "originalReportDigest": "<64-character canonical SHA-256 of the original final JSON>"
}
```

`websiteRecoveryDigest()` sorts object keys recursively and hashes the resulting
JSON. A raw object-storage ETag or a hash of prettified JSON is not that digest.
The server verifies the real failed parent, original complete report identity,
fixed website URL, absence of an accepted RAMS handoff and every required
original source key/digest. Callers cannot choose another source URL, workflow,
ref, model, source date or budget. Existing Website readiness and RAMS
configuration gates apply before dispatch.

The immutable original-source snapshot and conditional state are stored below
`audits/_recovery/website-seo/<original-session>/`; a digest-bound successor index
supports restart. The new session is deterministic:
`AUD-WEBSITE-seo-recovery-<first 20 hex characters of websiteRecoveryDigest(original-session)>`.
A permanent conditional dispatch claim is saved before the existing SEO
workflow is called. Concurrent POSTs, a lost response, a restarted process or
an expired deadline cannot dispatch a second source. An interrupted index write
can be repaired without renewing the claim. Unknown dispatch stays held and
can be resolved only through its genuine retained workflow/source evidence.

The existing SEO analysis route persists the exact new request and its existing
forensic policy/evidence digest, checkpoints and completed result. Durable phase
claims prevent callbacks, GET reconciliation and manual finalisation from
starting another analysis or Council. The real SEO workflow callback must match
the admitted child/session/prefix, exact workflow path/event/ref/head and run
identity. Its source timestamps must follow the admitted dispatch, and its
report must contain the digest-verified real analysis result. A later
contradictory child callback cannot replace the immutable accepted source
receipt. Receipt replay can restore a lost successor projection without calling
a model again.

### Bounded work and report truth

One original 75-minute deadline covers source observation, SEO analysis and
Website Council. Across both phases the allowance is at most 64 model-attempt
reservations, 20 paid model-attempt reservations, 240,000 requested output
tokens and 3,000,000 input characters, with at most 12,000 requested output
tokens per attempt. Each route request reserves before queue/Headroom work;
every actual additional provider POST, including a compatibility or tier
fallback, reserves again before network dispatch. `routeCalls` is recorded
separately from `modelCalls`/`paidCalls`. Reservations remain consumed if a call
never leaves the queue, is aborted, fails or has an uncertain response. Existing
model assignments, Headroom, provider privacy/credit controls and stricter
policies remain in force. Expiry aborts queued and active requests and projects
`held-expired-unknown`; it never creates a new allowance.

Only a genuinely completed new SEO source permits the existing Website Council
to run. Independent Council verification remains required. JSON, HTML and the
PDF rendered from that HTML all identify the original failed session, its
retained source dates, the separate new SEO date/revision, source digests and
recovery policy. They state that this is mixed observation evidence and does
not certify a new current-production audit. Mixed linked reports cannot be
adopted as a fresh monthly full run. The source snapshot and both old/new source
artefacts survive successful RAMS completion and ordinary temporary cleanup.

The existing RAMS dispatch uses the new linked report/session identity. Its
stable idempotency contract and verified remediation completion remain
authoritative. A durable readback-verified report manifest permits the existing
`POST /audits/website/jobs/<successor>/rams/retry` to recover only a lost handoff;
it cannot resynthesise the report or reacquire sources. An accepted dispatch,
complete report or recorded finalisation is not itself verified RAMS success.

### Safe deployed operation

Inside the exact verified AIMS Koyeb runtime, use:

```sh
node -- scripts/recoverWebsiteSeo.js inspect ORIGINAL_SESSION ORIGINAL_REPORT_DIGEST EXPECTED_DEPLOYED_SHA
node -- scripts/recoverWebsiteSeo.js start ORIGINAL_SESSION ORIGINAL_REPORT_DIGEST EXPECTED_DEPLOYED_SHA
```

The fixed script accepts only `none`, `inspect` and `start`. It compares the
expected SHA with the runtime's own `KOYEB_GIT_SHA`, verifies the actual original
job and private report digest, and uses only the local AIMS server. Suite
credentials stay inside the runtime. There is no arbitrary URL, shell command,
callback payload or state-edit option. `start` makes at most one POST, and a
timeout or uncertain acknowledgement switches to GET inspection only. Repeating
the workflow does not reset the server's permanent source claim. Logs expose
identities, outcomes and counters rather than credentials or source content.

When the existing deployment watch invokes this script, the recovery inputs
must default to `none`, be eligible only on a manually requested main run, and
execute after exact production revision verification. Automated CI/release
reconciliation must leave this operational action disabled. A failed/uncertain
operation must be recorded separately from successful deployment verification.
Use `inspect` after uncertainty; do not change the original session/digest or
delete its claim to buy another attempt. Missing original evidence, expiry,
failed independent verification or an unresolved provider/RAMS receipt remains
an explicit hold for the existing operations process.

## RAMS verified replacements

AIMS understands the additive `verified_replacement` resolution supplied by the
authenticated RAMS completion API. It checks the versioned replacement receipt,
original batch/plan and provider digest, original PR/head, actual replacement
head/merge, same pipeline/run/repository, source findings and verified release
fields. The original PR remains recorded as closed and unmerged. Both the RAMS
status reader and monthly completion gate use this contract; unresolved
mandatory `manualReview` findings still prevent completion. AIMS does not infer
replacement success from an unrelated healthy main revision.

## Production coverage and SLO

The existing Brand/Social Council production collector now invokes
`assessSocialPublishingSlo()`. Expected slots come from `OPERATION_WINDOWS`,
current AIMS publish-time/channel configuration and the existing MAST standalone
promotion schedule. Missing jobs still create required rows. Friday preparation
retains Saturday/Sunday target dates and original deadlines. Newsletter
promotions on Monday, Wednesday and Friday and the Thursday podcast promotion
remain expected even when no invocation survived. Optional mini-series parts
are assessed when their retained plan establishes them; missing optional
editorial suitability is not invented as a mandatory post.

Configured platforms cannot disappear because a surviving receipt contains only
one destination. Publication is joined through the original job/provider
identity and exact target accounts. Repeated receipts for one native post are
deduplicated; distinct published posts at one destination remain duplicates.
Retries and refreshes retain original deadlines and earlier provider identities.

Authenticated operations endpoints:

- `GET /ops/publishing-outcomes?fromDate=YYYY-MM-DD&toDate=YYYY-MM-DD` reads the
  exact interval snapshot, or constructs coverage from retained stores. It does
  not write state, query providers, render or publish.
- `POST /ops/publishing-outcomes/refresh` takes those dates in JSON. It performs
  bounded, read-only provider reconciliation and persists a private observation.
  The existing monthly Brand/Social coverage collector uses this same refresh.
  There is no additional scheduler or production slot.

The default interval is the last seven London dates; the maximum is 46 dates.
The versioned response is `social-publishing-outcomes/v1`, with `period`,
`observedAt`, `publishingSlo`, per-slot destination receipts, `operationWindows`,
source keys/ages and explicit limitations. A missing original configured time
makes the headline rate unavailable; any computable subset is labelled
separately. Zero due slots also returns an unavailable target result.

The established calculation remains:

```
unsuccessful = due required original slots - on-time complete slots
unsuccessfulRate = unsuccessful / due required original slots
meetsObservedTarget = unsuccessfulRate < 0.005
```

Late, missing/unverified and duplicate slots all count as unsuccessful. A single
unverified required destination prevents a slot passing. Offset-free, invalid
or future-dated publication timestamps cannot establish success. The shared
validator rejects impossible calendar dates while preserving real offsets.
Receipts retain their original observation time; future-dated evidence cannot
mature into a success merely because the report is reloaded later.

### Supported provider evidence and bounds

Zernio readback uses its existing `GET /posts/<original ID>` client. Only exact
`platforms[].accountId`, `status: published`, `platformPostId` and offset-aware
**per-target** `publishedAt` produce a receipt. Aggregate status/timestamps,
accepted HTTP responses and scheduled times are insufficient.

Blotato's documented `GET /posts/<original submission ID>` returns terminal
status and an optional published URL, but no publication timestamp. Readback
matches that exact URL and platform to the documented `GET /published-posts`
record; its `id` and `createdAt` establish actual publication. Text similarity,
schedule IDs, planned times or guessed identifiers are never used. Missing or
ambiguous matches remain unverified.

References inspected for these contracts:

- https://docs.zernio.com/cli/posting
- https://docs.zernio.com/changelog
- https://help.blotato.com/rest-api-reference/publish-post/get-post
- https://help.blotato.com/rest-api-reference/publish-post/list-published-posts

One refresh makes at most 48 provider requests in 45 seconds, with no client
retry inside those requests. Blotato history is capped at four pages of 100.
Unavailable credentials, provider errors and exhausted read allowances remain
explicit limitations. A conditional claim and ten-minute interval cooldown
prevent duplicate concurrent/restarted refreshes from renewing the allowance.
The exact interval projection is stored at
`metasystem/state/social-publishing-outcomes/<from>_<to>.json`; immutable
observations are retained below that interval prefix. Provider identity and
successful publication evidence survive restart, and already verified identities
need no repeat provider query. These are evidence reads, never permission for
another render or publish request.

### Other production services

The same response includes every required operation-window task, including blog,
newsletter and podcast work, from existing receipts. It preserves completed,
incomplete, absent and stale-running distinctions. The existing
`operationWindowPollStatus()` performs stale projection without changing the
underlying receipt during GET. SMTP acceptance is expressly distinct from inbox
delivery. Social publication counts do not certify unrelated service output or
future reliability. Quality/cost/recovery fields are retained when the task
receipt provides them; missing measures remain unavailable.

### Deployed publishing-evidence readback

The fixed runtime helper exposes the same reporting paths inside the exact
verified AIMS deployment:

```sh
node -- scripts/collectPublishingOutcomeEvidence.js inspect 2026-12-07 2026-12-13 EXPECTED_DEPLOYED_SHA
node -- scripts/collectPublishingOutcomeEvidence.js refresh 2026-12-07 2026-12-13 EXPECTED_DEPLOYED_SHA
```

Only `none`, `inspect` and `refresh` are accepted. The dates must be explicit,
valid calendar dates spanning at most 46 days. The helper checks the runtime's
own `KOYEB_GIT_SHA` and uses its existing suite bearer on the fixed loopback
reporting paths. It cannot call a publish, render, recovery or scheduling route.
`refresh` makes at most one POST; an uncertain acknowledgement is followed only
by GET inspection. The endpoint's existing conditional cooldown, 48-request /
45-second provider-read bound and private snapshot retention remain unchanged.

Output contains only the requested period, observation timestamps, source ages,
SLO counts/rates, operation-window status counts, provider request counts and
the private projection/archive identity. Full slot receipts, account/provider
IDs, page content and credentials remain outside workflow logs. A new archived
snapshot is claimed only when the real refresh response identifies it; a
cooldown or lost response is reported explicitly. `inspect` does not imply a
new provider observation, and future/not-due slots remain visible in the counts.
The existing deployment watch must default this optional operational action to
`none` and require a manual main invocation after exact deployment verification.

## Verification and rollback

Meaningful regression suites cover partial Council recovery, unchanged full-run
budget, source drift, concurrent/restarted claims, uncertain model responses,
late independent-review holds, coherent report readback, one logical RAMS
handoff, verified replacements and mandatory holds. Production-outcome fixtures
exercise the real evaluator with Friday-prepared slots, all destinations,
schedule-only responses, missing/late/duplicate posts, invalid/future timestamps,
provider outage, request bounds, restart and stale read projection.

Use the repository's normal `npm run verify` and release gates. Merge SHA,
deployed revision, live recovery and ordinary scheduled acceptance are separate
evidence fields; test fixtures are not production passes. A code rollback uses
the established deployment workflow and leaves private checkpoints, original
reports and observation history intact. Do not delete a claim or change its
identity to buy another attempt. No credentials, scheduler, channel strategy,
publication deadline or mandatory quality/security gate is changed here.
