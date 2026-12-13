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

Each finalisation attempt has hard limits of 25 minutes, 48 routed model
requests, 90,000 requested output tokens and 1,200,000 input characters. A
request reserves its counters durably before leaving the process; lost responses
consume the reservation. Existing HIVE routing, Headroom, authorised models,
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

The inspected failed December report retained JSON/HTML/PDF, its source session
references and coverage totals, but not the exact original direct
published-content scan, Council prompts, section checkpoint or media snapshot.
The pre-change scanner collected page bodies in memory. Coverage counts and
current object listings cannot reconstruct the bytes observed at that time.
`freshnessLocked` records the original transaction; it is not a substitute for
missing immutable evidence. The adapter therefore returns
`hold-content-exact-input-snapshot-unavailable` for that historical record and
never purchases a third source run or labels newly acquired data as original.
If additional exact retained inputs are found, their provenance must be
established before a separately reviewed import/recovery can be considered.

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
