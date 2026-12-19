# Commercial intelligence: controlled monthly testing (O01/O03)

This is a read-only report of a reviewed, redacted monthly snapshot. It does not
call providers, start jobs, import data over HTTP, publish anything, enrol in
affiliate programmes, or change any budget, royalty or price. No scheduler
change or new integration is part of this package.

## Ordinary Content Master alongside the private report

The existing Content Master audit adds a coverage-only appendix for the prior
closed UTC month at capture, matching the Brand Council calendar convention.
The optional read is bounded and sealed with the original source checkpoint;
finalisation recovery cannot update it from a later import. Missing, malformed
or inaccessible inputs are unavailable, never zero. The appendix is added after
synthesis and does not affect Council inputs, scores, RAMS actions or dispatch
eligibility. The private audit JSON, HTML and PDF do not include financial sums,
individual records, evidence references or audience totals. Use the existing
suite-bearer commercial report for reviewed GBP actuals and scoped metrics.

## Operator handoff

Use a completed UTC calendar month, e.g. `2026-11`. Collect only independently
authorised existing evidence, redact it, and verify any FX conversion and
source coverage. The single input is private metaSystem R2
`reports/commercial-intelligence/YYYY-MM.json`. In controlled testing use a
synthetic object in an isolated bucket; ordinary repository tests use injected
storage only. Do not put financial source documents, individual audience rows,
account details, receipts, signed URLs, or raw invoices in this object.

Use the existing operator-controlled private upload path after review; there is
no uploader here and no upload is necessary for code testing. The authenticated
`GET /ops/commercial-intelligence/monthly?month=YYYY-MM` reads exactly one
512 KiB-bounded object and returns an aggregate GBP report, with `private,
no-store`. Route errors are generic. A missing object returns
`status: unavailable`, an invalid object returns HTTP 422, and an inaccessible
storage dependency returns HTTP 503. Do not display an unavailable field as £0.

## Offline preflight and staging

The local preflight assembles reviewed source files, validates them with the
same code as the HTTP report, and emits only coverage statuses by default:

```sh
node scripts/prepareCommercialMonth.js reviewed-manifest.json
node scripts/prepareCommercialMonth.js reviewed-manifest.json --out reviewed-snapshot.json
```

Keep the manifest and source files in a private directory outside the repo.
The optional output is staged locally at an unused path with mode 0600; the
command never overwrites existing files or uploads, and refuses to stage a
wholly unavailable month. Review coverage and any partial FX before separately
authorising the existing private upload path. Missing lanes may be omitted;
mark a reviewed lane complete and empty only if zero was actually verified.

Synthetic manifest example:

```json
{
  "version": 1,
  "month": "2026-11",
  "basis": "calendar_month_utc",
  "asOf": "2026-12-16T12:00:00Z",
  "include": ["kdpEarned"]
}
```

Each included lane uses the exact sibling basename `<lane>.json`, e.g.
`kdpEarned.json`, with the same version, month and basis. The `data` payload is
the reviewed source entry described below. An export from a different month
cannot be accidentally carried over, even when its rows have no per-row dates.

```json
{
  "version": 1,
  "month": "2026-11",
  "basis": "calendar_month_utc",
  "source": "kdpEarned",
  "data": {
    "state": "partial",
    "refs": ["synthetic-royalty-export"],
    "rows": [{
      "id": "synthetic-aggregate-row",
      "ref": "synthetic-segment",
      "date": "2026-11-30",
      "currency": "GBP",
      "amountMinor": 1234
    }]
  }
}
```

This only prepares previously reviewed evidence; it is not a downloader,
financial-data connector, or proof that a reported amount is genuine.

## Version 1 retained input

Envelope: `{ "version": 1, "month": "2026-11", "basis": "calendar_month_utc",
"asOf": "2026-12-16T12:00:00Z", "sources": { ... } }`. The observation is on or
after closure and cannot be in the future. Each of the six source entries is
optional and has `{ state, refs, rows }`. Put a bounded list of opaque evidence
references in `refs`; rows each carry their own stable `id` and `ref`. No
names, arbitrary URLs or personal identifiers. The states are:

- `complete`: the reviewer confirmed the authorised source covers the whole
  reporting population and month. An explicitly covered empty source can
  mean zero.
- `partial`: at least a reviewed part of that source is available; any sum is
  a known subtotal only.
- `unavailable`: no authoritative evidence; omit the source or supply empty
  refs and rows. This is not a measured zero.

Retain up to 2,000 rows per source and stay within the object byte ceiling.
Only approved reviewed snapshots may assert coverage; the report validates
shape and invariants but cannot authenticate an external accounting export.

| Source | Date/metric basis | Authority to review |
| --- | --- | --- |
| `kdpEarned` | Date of earnings or adjustment for the period; signed amount. | Finalised KDP prior-month royalties, exact marketplace and currency. Do not substitute estimator downloads or cash received. |
| `kdpPaid` | Cash receipt date. | KDP Payments, verified paid only. |
| `affiliateActions` | Action recognition date for locked commission, or evidence date for pending/reversals. | Provider action ledger under an approved programme; `action` is `locked`, `locked_adjustment` (negative only), `pending`, `reversed` (positive excluded value), or `not_commissionable` (record GBP zero). |
| `affiliatePaid` | Cash receipt date. | Affiliate payment ledger, settled only. This is never additional earned commission. |
| `costs` | Line service dates, not invoice/payment date. | Redacted invoice line, or existing authoritative usage record when not already counted by the invoice. Credits are signed negative. |
| `discovery` | The exact same month, same metric definition/population. | Authorised first-party aggregate analytics and independent backlink verification. Crawl/chart hints, citations, and retail outbound clicks do not establish a sale. |

For the first four sources each money row has `id`, `ref`, `date`, `currency`
and signed integer `amountMinor` in that currency's minor unit. For non-GBP
add signed integer `gbpMinor` and opaque `fxRef` only when the reviewer can
verify its exact GBP conversion basis. If not, omit both and leave coverage
partial. Do not perform implicit conversion or pass signed values as floats.

Cost rows use `serviceStart` and `serviceEnd` (both inclusive) instead of
`date`, plus `category`, opaque `vendor` id, and `allocation`.
Use `within_month` for a line wholly inside the month; use
`daily_prorata` only for a verified evenly allocated line spanning months.
Consecutive month allocations conserve signed pennies. Do not include an
outside-month line, card settlement, or unidentified duplicate. A non-unavailable
cost envelope also requires `categoryCoverage` with a separate state for
`hosting`, `model`, `api`, and `subscription`. Use different vendor IDs for
independent deduplication domains and the same vendor plus line ID when reports
refer to the same cost.

Discovery rows are `{ id, ref, metric, definition, value, scope }` with a
nonnegative integer value and one aggregate row per metric. Scope `website`
supports `referralSessions/first_party_referral_sessions`,
`outboundRetailerClicks/first_party_outbound_retailer_clicks`,
`verifiedBacklinks/independently_verified_link_urls` and
`verifiedReferringDomains/independently_verified_referring_domains`.
Optional audience metrics keep platform populations separate:
`appleShowListeners/apple_show_unique_listeners` and
`spotifyShowListeners/spotify_show_unique_listeners` use scope `show`;
`newsletterActiveSubscribers/newsletter_active_unsuppressed_subscribers`
uses scope `newsletter`. Never add unique audiences across providers or use
episode rows for a show. A suppressed, absent or incomparable count is missing,
not zero.

## Testing and display

Run `node --test test/commercial-intelligence-monthly.test.js`. Check the
consumer shows known subtotals visibly as partial and does not expose retained
references. Profitability requires complete earned KDP, locked affiliate and
cost evidence; cash, referrals and engagement never enter that calculation.
`costRecoveryBps` is in basis points and is null for nonpositive/unavailable
cost. The same commercial data must not be counted again by separate councils.

Before live acceptance, reconcile one authorised closed month to existing
sources and verify the authenticated consumer with the exact deployed release.
Absent source access or missing FX is a reason to keep coverage partial or
unavailable, not a reason to create a paid connection or activate any sending.
