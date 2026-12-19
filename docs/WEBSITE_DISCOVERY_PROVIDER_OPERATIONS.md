# Default-off website discovery provider pilot

This is application wiring, not provider activation or confirmation of free credit. For an authorised AIMS runtime operator with access to both
the protected deployment/runtime and its existing **private** audit R2 bucket, the pilot executes at most one of the frozen probes per command.
The trusted CLI adds no startup hook, vendor retry, or provider fallback. For the separate default-off MAST intake, see [scheduled Website Council observations](WEBSITE_DISCOVERY_SCHEDULED_COLLECTION.md). The
Website Council reads only already retained, sanitised probes in its normal run. A missing retained probe means unavailable, not zero.

| Provider | Exact existing secret reference | Single operation | Conservative configured defaults |
| --- | --- | --- | --- |
| [SEO Metrics API](https://seometricsapi.com/docs-api) | `SEO_API_KEY` | UK English organic search `GET /v1/serp` for one frozen S01–S20 row. Up to ten ranks; device isn't supplied by this endpoint. | Published recurring free ceiling 100 credits. 2 credits gross reservation per call. AIMS website allocation at most 40; outside allocation at least 10. |
| [CrawlGraph](https://crawlgraph.com/docs/api) | `CRAWGRAPH_API_KEY` | `POST /api/v1/backlinks` for the exact owned host against one approved Common Crawl graph release. Maximum ten sampled referring domains; excludes paid link gap features. | Published free ceiling 15 calls per account per UTC month. One call reserved. Website allocation at most 5; outside allocation at least 3. |
| [Cloro](https://cloro.com/ai-mode/sources/) | `CIORO_API_KEY` | `POST /v1/monitor/aimode` for one frozen A01–A12 row, GB desktop Google AI Mode. AI Mode is not AI Overviews, ChatGPT or Gemini. Source-rail observations are not inline citations or mentions. | Published recurring free allocation 500 credits, no rewards counted. Up to 6 credits reserved per call (4 base plus 2 sync). Website allocation at most 72; outside allocation at least 50. |

The account's current free-only entitlement and current remaining allowance are checked by an authorised operator, not inferred from public
marketing pages. Until proven, don't set the switch or upload an approval. In particular:

- SEO Metrics' account dashboard must confirm the actual signup-day UTC cycle, remaining free credits, no paid credit pack or overages, and
  the operation's published/current cost. `GET /v1/usage` is unmetered when the account has its documented scope, but calendar-month reporting
  doesn't establish remaining credits at the signup-day reset. Use the account dashboard for the actual quota boundary. Review [terms](https://seometricsapi.com/terms).
- CrawlGraph documents that authenticated `GET /api/v1/releases` doesn't count against backlink quota. Verify available release and account-wide
  remaining/reset from its rate-limit headers and account information. This is a domain-level snapshot, not independent verification of linking URLs
  or link loss. No archive, new/lost link endpoint, subscription, exports or commercial redistribution is introduced.
- [Cloro's billing guide](https://cloro.com/docs/guides/billing) documents authenticated `GET /v1/credits` for organisation remaining/per-cycle
  allocation and cycle reset. Verify only free recurring allocation, no paid credits/overages, current Google AI Mode tariffs, storage and output-use
  conditions, and applicable target platform terms. Do not use any verified account allowance on an unapproved surface.
- Verify other workloads/keys are not consuming the approved exclusive website allocation and preserve all outside commitments in the reserve.
  The ledger only controls AIMS website calls; it cannot cap usage from another client unless that client is excluded or separately budgeted.
  Existing Outreach SerpApi/OpenPageRank access and allocations are untouched, and cannot be routed through this pilot.

## Operator approval and one sample

Keep `WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED=false` by default. Do not put tokens into the approval JSON or print/read them for diagnosis.
Using existing approved private-R2 access, an operator can install the following **synthetic example** structure at the fixed object key
`audits/evidence/website-discovery/providers/v1/approvals.json`. Every true attestation must be backed by actual dated evidence, not copied
from this example. Use a reference to the separate owner instruction admitting a bounded sample. Use the target runtime's existing secret
bindings when independently verified, never alternate keys. Do not share general service bearers as operator credentials.

```json
{
  "schemaVersion": "website-discovery-provider-approval/v1",
  "providers": [{
    "provider": "crawlgraph",
    "active": true,
    "surface": "common-crawl-domain-graph",
    "ownerApprovalRef": "owner-bounded-free-sample",
    "allowanceEvidenceType": "provider_api_readback",
    "allowanceEvidenceId": "private-allowance-receipt-id",
    "termsEvidenceId": "private-terms-receipt-id",
    "freeOnly": true,
    "noOveragesOrPaidBalance": true,
    "outputUseApproved": true,
    "targetPlatformTermsApproved": true,
    "allAccountUsageAccountedFor": true,
    "checkedAt": "2026-12-18T11:00:00Z",
    "expiresAt": "2026-12-19T11:00:00Z",
    "windowStart": "2026-12-01T00:00:00Z",
    "windowEnd": "2027-01-01T00:00:00Z",
    "verifiedFreeCycleCap": 15,
    "verifiedFreeRemaining": 15,
    "verifiedPerCallUpperBound": 1,
    "outsideReserve": 14,
    "websiteAllocation": 1,
    "allowedProbeIds": ["owned-graph"],
    "releaseId": "cc-main-2026-jul-aug-sep"
  }]
}
```

Approval expires within 24 hours and before the verified reset. No requests are sent within two minutes of the window boundaries. For the first
real verification, use just one approved request for each separately authorised source; set its individual website allocation to that single
request's gross reservation. Bind the approval to those exact probe IDs. The CLI is invoked only within the authorised runtime, not through a public route:

```sh
node scripts/website-discovery-provider-sample.js crawlgraph owned-graph owner-bounded-free-sample
```

SERP expects one S01–S20 frozen search ID and Cloro one A01–A12 frozen prompt ID. All credentials remain in existing server-side secret
bindings. The command returns a sanitised receipt, not vendor raw payloads, credentials, ranking pages belonging to others, AI answer text
or tracking query parameters. A Cloro source rail is not a linked inline citation, and a missing signal isn't a measurement. Confirmation of
one frozen sample isn't evidence for all prompts, competitors, ranks, links, live indexation, or discovery impact.

The provider-wide singleton ledger conditionally reserves worst-case credits **before** transmission using object ETags; no key rotation,
route/request window edits, overlapping approval edits, or concurrent runtime can open a second partition for the same provider. Persisted
fingerprints suppress repetition, including process restarts. A verified cached result can answer the same probe in the cycle (SERP and AI
Mode after a day are marked stale, not automatically refreshed; a pinned graph is immutable). Only a new verified non-overlapping cycle
can start a new ledger budget. An ambiguous result, timed-out reservation, unconfirmed completion, 429 or other failure never refunds
units or automatically repeats the request. 429 activates a circuit with a minimum five-minute pause and honours the vendor Retry-After up
to the existing provider reset boundary. An unresolved in-flight receipt persists and must be reconciled against official account records;
do not delete it, create a new account slot, bypass CAS or retry the probe. An old, expired or unavailable approval fails closed without
fetching the key or contacting the provider.

The existing monthly audit may surface bounded, valid observations already retained in these ledgers as a separate provider sample group.
It doesn't use them to set audit scores, launch an API call, dispatch RAMS, move a release gate or claim reach. Ledger and approval objects
remain in the existing private bucket; monthly audit JSON preserves the sanitised observed evidence, and its HTML/PDF shows availability.

## Recurring cycle preview and retained history (controlled testing)

An explicit read-only preview shows which of the existing approved frozen probes fit the
current verified cycle and remaining reserved allocation:

```sh
node scripts/website-discovery-provider-plan.js --preview crawlgraph
```

It does not read provider credentials, reserve credits, call a vendor, write state, or
return approval references. The result is not a grant or a queue: always revalidate
the independent owner approval and account evidence before the existing sample command.
Expired account evidence, unresolved reservations and a circuit hold never become eligible
because the preview runs again. The trusted-runtime CLI remains operator-only. Separate MAST intake uses dedicated dual authentication and independently approved scopes. SerpApi and OpenPageRank use the separate [shared-discovery quota](SHARED_DISCOVERY_PROVIDER_QUOTA.md) and are not part of this provider ledger.

The existing ledger remains the only authority for reservations. Before replacing a resolved
ledger on a non-overlapping new cycle, retain sanitised observation receipts in private
`audits/evidence/website-discovery/providers/v1/history/<UTC-month>/<provider>.json`. A
failed archive stops rollover before a new call; it does not release a reservation or change an
existing public report. The Council reads current and prior UTC-month receipts, deduplicates
them by evidence ID and displays compatible comparisons only. Old observations with no
recorded panel version remain valid observations but not a trend baseline.

- W02: same frozen query/version, exact observed URL and complete equal depth for a rank delta.
- W03: same owned host and different graph releases for a domain-count snapshot delta;
  do not interpret it as independently verified source-page links, new links or lost links.
- W04: same frozen Google AI Mode prompt/version for two comparable inline citation samples;
  these do not establish a visibility rate, indexation, crawler requests, organic visits,
  AI Overviews or ChatGPT coverage. Crawler and indexing remain separate retained imports.

No report scores, active schedules, live credentials, provider caps, approval windows,
or monthly activation settings change. Prior records that were already replaced before
this change cannot be reconstructed. UTC-month history and current-window retention have
independent time bounds and neither should be used to infer complete coverage.

### Guarded recurrence entry point, disabled by default

A separate runtime flag (`WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED`, default
off) and the original samples flag must both be set for the recurrence command.
It additionally requires a distinct, current owner reference in the same approval
row's `recurrence` object, for example a synthetic
`{"mode":"scheduled-one-probe","ownerApprovalRef":"owner-recurring-scope"}`.
The original manual grant cannot be reused, even if it permits the same probe.
The owner-approved frozen probe list, maximum gross units, verified outside reserve,
direct free allowance evidence and 24-hour expiry still apply. Do not enable the flags
for code testing or insert synthetic evidence into a live account. The entry point
selects at most one previously unattempted frozen probe per invocation, rereads its
approval and reuses the original conditional reservation. It never refreshes a
stale sample in the same cycle, automatically retries, or redispatches an
ambiguous outcome. If there is no candidate it returns a structured `no_work`.
Use only the explicitly approved runtime identity and current owner reference:

```sh
node scripts/website-discovery-provider-recurring.js crawlgraph owner-recurring-scope
```

The separate default-off [MAST intake](WEBSITE_DISCOVERY_SCHEDULED_COLLECTION.md) never reuses the general AIMS bearer alone or a manual pilot grant. A billing reset does not grant a cadence, quota or fresh entitlement.
