# Outreach service

**Live route prefix:** `/outreach`

## Book Feature Outreach

This is a separate service under `/outreach/book-feature`. It shares Comms Hub D1 suppression, email delivery and inbound infrastructure. Migrations `0028_book_feature_outreach` and `0030_outreach_production_controls` own campaigns, occurrence leases, evidence, verified organisations, contacts, opportunities, immutable pitch/QA versions, cross-campaign reservations, outbox delivery, inbound events, cost attribution and audit evidence.

The initial effective mode is `assessment` with the kill switch engaged. Environment `disabled` or `suspended` overrides database state.
Authenticated, administrator-only controls can select `disabled`, `assessment` or `suspended`.
`controlled_test` requires exactly one expressly approved test inbox, caps of one per run and day,
an approval reason and the expected configuration version through `PUT /outreach/book-feature/controlled-test`.
Each campaign can queue one controlled item independently per approval version; both campaigns share the daily provider cap of one.
The outbox stores the approved inbox separately from the intended verified contact. Controlled tests cannot deliver to prospects.
Pilot enrolment requires a separate explicit release after controlled acceptance, and there is no operator endpoint to enable it.

MAST owns the Tuesday/Thursday 09:00 Europe/London schedule. It remains manual by default until the controlled test passes. `POST /outreach/book-feature/run` accepts the 09:00–11:00 local catch-up window, claims and renews a durable per-date lease, verifies the catalogue/PDF, classifies exact passages, performs bounded current-source research, safely fetches source pages, requires corroborated identity/domain evidence, persists deterministic scoring, discovers traceable contacts, requires valid address verification and a private lawful-basis assessment, then drafts and independently reviews a private pitch through the central model router. One repair is permitted. Failed or missing gates stop the workflow.

Only QA-passed work can enter the transactional outbox. The worker rechecks effective mode, kill switch, allowlist, contact expiry, suppression and archived content immediately before provider handoff. Provider acceptance remains `accepted`, not `delivered`; uncertain post-handoff failures become `unknown` and require reconciliation. Signed inbound events are replay-bounded, stored privately and processed idempotently. Opt-outs, declines and bounces create durable suppression and cancel queued work. Ambiguous inbound content never receives an automatic response.

`POST /outreach/book-feature/assessment/three-books` runs a reproducible read-only feasibility sample, retaining failures rather than replacing selected books. Private R2 keys and message bodies are never returned by status endpoints. Production acceptance remains tracked in issue #498.

`GET /outreach/book-feature/overview` exposes recent campaign, occurrence, outbox and cost states to authenticated operators. Unknown or unreported cost is distinct from zero. `POST /outreach/book-feature/dispatch/once` processes at most one already authorised outbox item. Delivery reconciliation is explicit at `/outreach/book-feature/delivery/:outboxId/reconcile`.

### Diagnosing blocked Book Feature entity output

When schema validation blocks an ordinary occurrence, the authenticated overview
can include an `outputDiagnostic` for the current attempt: a fixed rejection
category and bounded request/row ordinals, never model output, private
passages, entity identities, contact information or parser errors. This
occurrence audit receipt survives transient job-status retention and does not
change eligibility, retries, recipients, bounces, monitoring or dispatch.
Older coarse error codes do not prove a field-level cause. Use the next
ordinary scheduled occurrence for live evidence; do not replay an old run just
to obtain the receipt.


AIMS Outreach is a guest-article acquisition pipeline. Discovery and qualification remain deterministic; qualified business editorial contacts can then move through an automated cold pitch, one restrained follow-up, inbound-reply classification, article research, premium drafting, independent editorial review, bounded repair, revision handling and threaded delivery.

## HTTP contract

- `GET /outreach/health`
- `GET /outreach/automation/status` — authenticated automation/model/safety status.
- `POST /outreach/keyword` — discovery for one supplied topic.
- `POST /outreach/batch/next` — advance the keyword batch. This mutation is always protected by suite bearer authentication.
- `POST /outreach/batch/reset` — reset durable keyword progress.

## External scheduler ownership

`AIMS_OPERATION_OUTREACH_ENABLED=true` keeps the authenticated Outreach lane available while MAST remains the single schedule owner. MAST invokes `POST /outreach/batch/next` exactly three times weekly at 09:00 Europe/London on Monday, Wednesday and Friday. Tuesday, Thursday, Saturday and Sunday are reserved or disabled for this campaign. A durable trigger cooldown, request idempotency, overlap guard, bounded concurrency and send caps reduce duplicate execution risk. There is no afternoon Outreach trigger.

## Discovery and contact eligibility

SERP contributor-intent discovery is followed by a bounded public editorial-page check before paid enrichment. URLScan, Hunter and ZeroBounce-style validation are supporting signals only; Outreach no longer calls a domain-authority API. A blog or high search rank is never treated as proof of accepting contributions. Evidence is classified as confirmed, strong probable, unconfirmed or unsuitable and persisted with URL, excerpt, retrieval time and policy version. Only confirmed or strong probable evidence can reach contact selection.

Cold email defaults are deliberately conservative:

- candidate email domain must match the discovered target domain;
- free-mail addresses are rejected;
- ZeroBounce `valid` is required by default;
- catch-all is disabled by default;
- role/editorial business addresses are allowed only when the verified editorial route supports them;
- named business contacts are disabled until explicitly enabled;
- suppression is durable and checked before every initial/follow-up send;
- every cold email clearly identifies Jonathan and provides a simple reply-based opt-out;
- only one automated follow-up is sent by default.

Qualification uses the versioned `outreach-qualification-v1.1` rubric. Contribution evidence, topical relevance, editorial contact suitability, recent activity and historical engagement keep their original weights. Unblocked candidates keep the original five-point no-provider credibility baseline; legacy vendor scores give no bonus. The 75-point threshold and all mandatory evidence, recipient, validation, suppression and compliance gates are unchanged. Do not compare old authority tiers against new batches.

Eligible opportunities are ranked by topic relevance first, then confirmed editorial evidence and freshness. Authority is only a late tie-breaker; SERP position is retained as diagnostic context and is excluded from the authority total to avoid counting it twice. A lower-authority specialist publication can therefore outrank a larger, less relevant outlet.

## Automated editorial workflow

1. A qualified lead is stored in R2 and checked against D1 outreach/suppression state.
2. `commsHubOutreachPitch` writes a short British-English guest-article pitch from verified target context only.
3. one.com sends the initial email and AIMS creates a normal Comms Hub email conversation/thread with workflow `outreach_guest_article`.
4. Replies are ingested by the normal email poller but routed to the Outreach reply processor rather than the generic Comms Hub auto-reply path.
5. Opt-outs/declines suppress future outreach; out-of-office responses pause; paid placement is declined by default; questions/positive replies are answered dynamically.
6. When an editor asks for guidelines, a draft or the full article, AIMS researches the topic, writes the article, independently reviews it, repairs defects up to two times and fails closed below the configured quality threshold.
7. Approved articles are archived privately under `outreach/articles/...` and, when `OUTREACH_ARTICLE_AUTO_SEND_ENABLED=true`, sent inline in the existing email thread.
8. Editor revision requests can produce new reviewed versions up to the configured revision limit.

## Model policy

Discovery itself uses no LLM. Outreach writing is intentionally a premium, low-volume path:

- Pitch/reply/article writer: `openai/gpt-6.1-terra`
- Independent article reviewer: `openai/gpt-6.1-sol`
- Fallback: `openai/gpt-5.6-luna`

All Outreach AI routes use the `commsHub...` namespace, so the shared OpenRouter privacy router applies ZDR-only routing and `data_collection=deny`.

## Safety boundaries

External website snippets and inbound editor replies are untrusted evidence. Prompt-injection detection runs before reply classification; model output is checked for credential/prompt leakage, remote exfiltration markup, blocked language and ungrounded URLs. No article is generated merely because an inbound message contains an instruction-looking string. Paid-placement offers are not accepted automatically. Article text must pass the independent review score and deterministic word-count gate before auto-send.

Apply Comms Hub migrations through `0009_outreach_automation` before enabling the writer/reply path.

### Background dispatch for controlled acceptance

The Comms Hub starts a controlled outbox worker when its email transport is enabled.
It only drains existing, eligible queue items during each campaign's existing London
window: Guest Article on Monday/Wednesday/Friday, Book Feature on Tuesday/Thursday,
both using their existing 09:00 London two-hour catch-up windows. MAST remains
the sole assessment schedule owner.
The background worker requires durable controlled-test approval, exactly one allowed
inbox, and caps of one per run and per day. Configuration, current eligibility,
suppression, QA, lease ownership and the atomic D1 send caps are enforced again at
handoff. It cannot send to prospects or convert unknown delivery into a retry.
Provider acceptance is not delivery confirmation.

The shared intelligence parameter registry sources the existing qualification and reply confidence defaults. Shadow recommendations in Comms Hub's authenticated digest cannot change any eligibility, suppression, cap, schedule, or campaign-progress rule. No live experimentation or prospect-send advancement is enabled.

### Expanded reply classification (shadow only)

The default-off `OUTREACH_INTELLIGENCE_REPLY_SHADOW_ENABLED` flag requires
`OUTREACH_INTELLIGENCE_LEDGER_ENABLED=true`. The legacy action classifier and
all current-turn, suppression, mode and campaign gates remain unchanged. Stop,
decline, bounce, out-of-office, paid-placement, security and incomplete attachment
cases do not enter experimental classification. Every eligible current turn can
produce one bounded structured observation from the existing privacy-routed free
model slots, never a paid fallback. A later turn or suppression prevents writing
a stale result. Observations contain only fixed baseline/category/comparison
codes, raw (not calibrated) confidence, status and an erasable message link.
Migration 0038 adds a distinct D1 table, not an outcome ledger; suppression and
message deletion remove its records, existing housekeeping prunes after 90 days,
and isolated historical restore validation clears all experimental observations
after checking original manifest counts. No observation can authorise another
contact, redirect, send, follow-up or campaign advancement.

Authenticated `GET /intelligence/outreach-reply-shadow?from=&to=` returns
separate actual observation counts, disagreement and unavailable/invalid counts.
Measured zero-confidence is distinct from unavailable; none of these counts is
a verified reply, acceptance or publication outcome. Disable the additional flag
to stop capture; retain additive migration and deletion rules during rollback.
Calibration, operator adjudication of these classes, controlled tests and
outcome-driven activation are separate gates.

### Controlled delivery evidence (G7 groundwork)

Reviewer/admin `GET /comms-hub/intelligence/outreach-delivery-evidence` reports
separate Book Feature and Guest Article aggregates for four completed UTC weeks.
It requires the existing Outreach intelligence ledger flag and
`OUTREACH_INTELLIGENCE_DELIVERY_EVIDENCE_ENABLED`, both default-off.
The bounded view requires exact outbox, run key, configuration version and
controlled handoff audit; it never infers mode from today's settings. Signed
terminal events require exact outbox/provider correlation. Book Feature
matching-mailbox delivery is reported separately; Guest Article inbound
classification is not counted as signed provider delivery. No outbox rows,
an unproven handoff, unavailable reads, verified acceptance-only, conflicting
evidence, and measured zero within a proven controlled sample remain distinct.
Complaint and deferral are not captured by the current terminal event paths;
the readout never estimates a real sender, mailbox or domain reputation.
No provider lookup, payload, recipient, message identifier, storage change,
pacing, retry, cap, route, campaign change or activation is introduced.
Rollback by disabling the dedicated readout flag. Monitor reconciliation and
conflict counts only; controlled receipts do not prove real prospect delivery.

### Exact reply attribution (G4 evidence groundwork)

Reviewer/admin `GET /comms-hub/intelligence/outreach-reply-attribution` requires
the existing Outreach ledger flag and
`OUTREACH_INTELLIGENCE_REPLY_ATTRIBUTION_ENABLED`, both default-off. Fixed four
completed UTC weeks, no-store, and no caller-defined targeting or filters.
It reads exact signed Book Feature controlled inbound evidence, Guest Article
controlled outbox reply events and separately correlated mailbox replies to a
Guest Article follow-up. A controlled pitch needs a retained handoff and an exact
hash-addressed pitch/QA revision. Legacy Book Feature mailbox events do not retain
competing original references and are not promoted to exact attribution.
A follow-up uses the already durable SHA-256 send request and exact follow-up
idempotency key; its single completed provider action and outbound message must
match the verified sender's direct In-Reply-To, not a References fallback.
Counts are aggregate diagnostic events, not labels, sentiment, consent,
verified acceptance, conversion, or training data. Missing, ambiguous,
suppressed or erased linked follow-up evidence cannot be a match; missing
control pitch send evidence is not inferred. No new data store, migration,
replay, sending, routing or provider access. Disable the dedicated flag to
roll back the readout; monitor unsupported and ambiguous evidence rather than
using them as negative outcomes.


### Qualification v2 and one bounded variant: synthetic shadow only (G1/G4)

Reviewer/admin `GET /comms-hub/intelligence/outreach-qualification-shadow`
requires `OUTREACH_INTELLIGENCE_LEDGER_ENABLED` and
`OUTREACH_INTELLIGENCE_QUALIFICATION_SHADOW_ENABLED` (both false by default).
The operator read is authenticated, no-store and state-audited. The corpus is
code-owned; the route accepts no labels, cases, flags or filters. There are
no model calls, provider requests, migrations or campaign changes.

Shadow v2 has separate reply, acceptance and publication targets, fitted on
synthetic training observations. It keeps six non-negative weights summing to
100, constrains each to within two points of v1 and regularises toward v1.
History stays at the v1 weight with no points granted without verified
history. Scores only rank already qualified v1 cases, never widen eligibility.
A later disjoint holdout compares Brier scores and observed vs predicted rate,
reports holdout feature sensitivity, and supplies a ranked fixture explanation.
The code-owned subject-style experiment assigns once per eligible synthetic
subject, makes one fixed-horizon comparison (30 per arm, 99% Wilson
intervals) and stops on any supplied guardrail breach. Compliance, unknown
risk, repeat subjects and ambiguous assignment fail closed. No follow-up is
added or rescheduled.

Real ranking, historical engagement and lift are explicitly unavailable:
retained production decisions do not join immutable v1 feature snapshots and
approved variant allocations to independent revision-bound outcome labels.
Controlled mail or classification is not a real outcome. No promotion is
eligible. Roll back by leaving or setting the dedicated flag false; v1 remains
the only effective policy. Monitor exact linked evidence availability before
proposing separate real replay; do not combine fixture and production metrics.
