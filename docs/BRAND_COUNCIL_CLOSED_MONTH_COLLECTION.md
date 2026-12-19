# Closed-month Brand Council collection and Outreach review

This is an opt-in, private evidence integration in the existing Brand & Social
Council run. It adds neither an audit schedule nor any vendor, discovery,
scraping or messaging request. Ordinary council execution still works when
this integration is disabled or any source fails. Both flags default to false.

## Native evidence (B02)

Set `BRAND_INTELLIGENCE_NATIVE_COLLECTION_ENABLED=true` only after the
operator verifies custody of the existing first-party buckets and evidence
sources. Then place a separately reviewed object for the exact UTC calendar
month at the private audit key
`audits/brand-social-council/intelligence/approvals/YYYY-MM.json`:

```json
{
  "schemaVersion": "aims-brand-native-collection-approval/v1",
  "month": "2027-01",
  "status": "approved",
  "reference": "owner_recorded_approval_reference",
  "approvedAt": "2027-02-01T10:00:00.000Z",
  "expiresAt": "2027-02-12T10:00:00.000Z",
  "sources": ["podcast", "newsletter", "social", "website"]
}
```

Use the authority's actual private decision reference, not the example. Limit
sources precisely and do not populate an approval from a dashboard read. The
ordinary already-authorised Brand Council run may collect only for its most
recent closed month. An invalid, missing, future, open-month or expired
approval never starts a new source read. Approval expires no later than 62 days
after the month ends. The two approved private input keys are not upload URLs
and must not be exposed through a public reader.

| Source | Existing owner and truthful evidence |
| --- | --- |
| Podcast | First-party R2 turing-torch.xml; identity-matched feed, month dates, GUID and enclosure. Count is a lower bound from the retained feed, not a complete archive, chart, downloads or listening. |
| Newsletter | Retained AI Edge campaign manifest explicitly dispatched and correctly scoped to its session, provider and month. Count is distinct dispatched issues, not inbox placement, subscribers or engagement. |
| Social | Reuse the Brand Council's already loaded exact destination/provider publication receipts, deduplicated by destination and native post ID. No retry, thread or scheduled/provider-accepted item counted as published. Incomplete observations remain a lower bound. |
| Website | Exact calendar-month Search Console aggregate from a completed first-party Website Council report for the owned website. Different totals for the same period are held; zero is allowed only with complete evidence. Provider reporting-day attribution is retained. Rank, indexing, crawler activity or AI citations do not count as clicks. |

The aggregate snapshot is private R2 and uses a conditional write, no retry over
another writer's version and no stored recipient, post, feed item or request
payload. A controller reads each authorised source once per preparation and
does not reacquire a native month/source that is already retained. Monthly
GETs only read sealed snapshots and validated inputs, never live providers.
Approved manual measures remain primary for the same source/brand. The dashboard
shows the native collection status independently; only matched complete
measurements with the same comparison key support a trend. The separate, already
approved last-day fixed Podcast Index competitor-catalogue sample remains a
90-day observation with its own denominator, not a monthly episode, popularity
or rank measure. Broader competitor or public mention coverage still requires
its own sanctioned evidence surface or approved retained import.

## Outreach review only (B03)

Set `BRAND_INTELLIGENCE_OUTREACH_REVIEW_ENABLED=true` only after owner approval
of the internal review handoff. Existing ordinary Outreach control and
suppression policies are unchanged. For the exact closed month the existing
reviewed private Brand ledger must contain its independent data-use approval
and a separate approval scoped only to this review inbox:

```json
{
  "status": "approved_for_internal_review",
  "reference": "separate_owner_review_inbox_reference",
  "approvedAt": "2027-02-01T10:30:00.000Z",
  "expiresAt": "2027-02-12T10:30:00.000Z"
}
```

Place this under `outreachReviewApproval` after review of the current retained
input, with the date falling after collection and distinct from the data-use
approval reference. An existing generic ledger approval is not permission to
create review entries. Only eligible observed opportunities with separate,
distinct corroboration enter the private inbox, with a stable identity scoped
to the kind and opaque source-evidence reference across months. Identity reuse,
mismatched evidence, corruption or uncertain storage fails closed. One
conditional update protects the inbox from concurrent or duplicate scheduling.
No email, domain, contact, personal message, URL, recipient, target, pitch,
dispatch approval or outbox item can be created through this lane.

The existing suite-protected administrator surface
`GET /outreach/brand-review-candidates?month=YYYY-MM` exposes review-only
entries, rechecking the current review approval and evidence identity.
Expired, withdrawn, changed or unavailable approval means no actionable entries.
The HIVE-UI Brand Council surface receives only counts, coverage and a timestamp;
it never receives candidate IDs or provider material. There is no approval,
progression or dispatch endpoint in this change. Review subjects must still use
the ordinary Outreach workflow and its independent eligibility and suppression
checks if later explicitly authorised.

The queue is bounded at 24 entries per month and 180 total. Exhaustion produces
held rather than a second write or dispatch. A retention/erasure or operator
triage expansion must be approved separately and preserve deduplication; do not
blindly delete the history to make capacity. Both flags can be disabled without
deleting evidence or affecting ordinary monthly audit operation.
