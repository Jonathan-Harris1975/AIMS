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

### Standing authority for approved first-party sources

To stop recreating monthly approvals for owned podcast, newsletter and retained
social receipts, the owner can record **one bounded decision** in the existing
private audit bucket at
`audits/brand-social-council/intelligence/approvals/standing-first-party.json`.
The existing `BRAND_INTELLIGENCE_NATIVE_COLLECTION_ENABLED` flag is still required.
No new API key, environment variable, provider read, delivery, schedule, public
scrape or vendor quota applies to this lane. It only uses existing private R2
operations and already loaded retained social evidence. Any pre-existing
separate Council provider refresh remains unchanged and is not a standing
collection input.

```json
{
  "schemaVersion": "aims-brand-native-standing-policy/v1",
  "status": "active",
  "purpose": "closed_month_brand_council",
  "reference": "owner_decision_record",
  "firstMonth": "2027-01",
  "lastMonth": "2027-03",
  "approvedAt": "2027-01-06T10:00:00.000Z",
  "expiresAt": "2027-04-12T10:00:00.000Z",
  "sources": [
    {
      "source": "podcast",
      "custody": "turing-torch-rss-r2",
      "verificationReference": "separate_verified_podcast_custody_record",
      "verifiedAt": "2027-01-05T10:00:00.000Z"
    },
    {
      "source": "newsletter",
      "custody": "ai-edge-campaign-manifests-r2",
      "verificationReference": "separate_verified_newsletter_custody_record",
      "verifiedAt": "2027-01-05T10:00:00.000Z"
    },
    {
      "source": "social",
      "custody": "brand-council-retained-social-r2",
      "verificationReference": "separate_verified_social_custody_record",
      "verifiedAt": "2027-01-05T10:00:00.000Z"
    }
  ]
}
```

Keep only sources for which a separate record verifies custody of the existing
store and first-party data. The references are internal evidence, not URL or
credential fields; never copy the example or derive permission from old monthly
records. Custody verification must precede the owner decision by at most 31 days.
The policy covers no more than six consecutive months; approval cannot predate
the first month by more than 31 days, and expiry may not exceed the start of
the second month after the final covered month (exclusive). The Council derives
an in-memory grant only for its latest closed UTC month and never writes a
synthetic monthly approval. A valid exact-month record takes precedence for that
month; a malformed, withdrawn, inaccessible or unverified monthly record
blocks standing renewal. Google Search Console and all Outreach uses are
outside this standing policy. Their independent authorisations are unchanged.

To revoke future collection, replace the private policy with a revoked record
(e.g. set `status` to `revoked`), remove it, or disable the existing feature flag.
An exact-month record, if present, remains independent. The Council rechecks the
policy object version and absence of an exact-month override before sealing
standing-policy evidence. Previously approved historical receipts are not
deleted by revocation. No new rows means unavailable (or the existing partial
count, where present), not measured zero. Check the next ordinary monthly
report for source evidence; do not replay providers to generate a receipt.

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
