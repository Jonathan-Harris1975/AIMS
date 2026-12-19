# Brand intelligence: private monthly evidence (B01–B03 / O02 / O04)

AIMS owns the measurement contract. HIVE-UI may read a projection through its
authorised server-side gateway; never ship the AIMS suite bearer to a client.
The existing Brand & Social Council adds the same projection as an advisory.
This neither submits candidates to an Outreach queue nor posts to Facebook,
and does not use a new provider, environment key, paid allowance or schedule.
RAMS operations, scores and approvals are unchanged.

## Donor and source decision

| Candidate | Verified upstream signal | Decision for this implementation |
| --- | --- | --- |
| [Radar Intelligence](https://github.com/Scognamiglio1969/radar-intelligence) | AGPL-3.0 upstream; self-hosted connector/model architecture. Its connector rights, keys and terms vary by source; Google Trends is documented as an unofficial interface. | Design reference for source-specific coverage and deduplication only. No donor code copied, packaged or deployed; no federated, private, unofficial, model or paid collection. Not a dependency or an external service trusted with data. |
| [Podcast Index API](https://github.com/Podcastindex-org/api) | API source has the Apache-2.0 licence; this is separate from terms for third-party records and API access. AIMS already owns a bounded Podcast Index observation path. | Reuse an existing exact-date private snapshot if available. No added key, call, feed capture, eligibility assumption or scheduled job. |
| [Open Podcast pipelines](https://github.com/openpodcast/pipelines) | Upstream pipeline repository is MIT; Apple/Spotify connectors are distinct projects and do not establish account permission or approved acquisition. | Pattern for normalised export references only. No connector execution, account cookies, proxy, or ingest of individual listener data. Continue using governed first-party AIMS show evidence. |
| [Django Podcast Charts](https://github.com/andrlik/django-podcast-charts) | Upstream BSD-style licence; Django stack and provider/chart collection differ from this repository. Code licence does not grant chart scraping/redistribution rights or confirm maintenance fitness. | Comparison-pattern reference only. No deploy, dependency, scraping, or claim that a catalogue snapshot is a rank. |

These are adoption decisions, not a security certification. Reassess pinned
release/dependency suitability, licences, data rights, provider terms and
retention before authorising any new executable donor or connector.

## Retained evidence contract

Endpoint: GET /audits/brand-social-council/intelligence?month=YYYY-MM. AIMS
suite bearer required by the normal router; the HIVE-UI gateway must enforce
its own operator authorisation before forwarding. Responses are private and
not cacheable. Omit month for the last **closed UTC calendar month**. Future,
current/incomplete, repeated or malformed month arguments are rejected without
any storage access.

For an approved, de-identified import, stage the aggregate under
audits/brand-social-council/intelligence/inputs/YYYY-MM.json in the existing
private audit bucket using the current governed R2 tool/process. Do not upload
raw feeds, posts, form submissions, customer identities or model inputs.
Maximum source object size is 96 KiB. This reporting code cannot write an
import; access and recording an actual owner data-use decision belong to that
workflow. The opaque approval reference is a link back to that decision, not
in itself authority to collect. The endpoint reads only current and prior
month imports and, if present, the month's closing calendar day in existing
Podcast Index storage. No latest-pointer fallback, synchronisation on GET,
or external provider traffic. Each source is bounded within two seconds.

Accepted ledger fields (schemaVersion: aims-brand-intelligence-input/v1):

- month, periodStart inclusive and periodEnd exclusive, exactly the stated
  UTC calendar month; collectedAt after closure and not in the future.
- authorization: status approved, reference to the retained data-use decision.
- measurements: one row per brand/source, method below, opaque sourceRef,
  comparisonKey, coverage complete or partial, and a nonnegative integer value
  after native evidence has been deduplicated. Brands: jonathan-harris,
  turings-torch, ai-edge, ebook-portfolio. Comparison key must encode the same
  underlying source account/surface, region, definition and counting method;
  rotate it if any changes. Month totals are not equal-length per-day rates.
- Optional opportunities: coverage, evidenceRef, rows of id, brand,
  kind (editorial or earned_backlink), sourceEvidence, optional independent
  corroboration, eligibility (eligible_for_review, not_eligible, unverified),
  status (observed, reply_received, accepted, published, earned_backlink_observed).
  All outcome statuses require independent outcomeEvidence and an exact
  outcomeObservedAt timestamp inside the month. Do not report a pitch,
  draft, accepted handoff, or backlink candidate as a publication or earned
  backlink. The projection counts corroborated eligible observations for
  human review; it does not create a lead, deliver a pitch, or progress a
  campaign. Reconcile authorised outcomes from existing Outreach receipts
  before an import; their presence here is not send authorisation.
- Optional facebookGroups: coverage, evidenceRef, mode manual, posts with
  unique opaque id, urlVerified true and nonnegative engagementActions (or
  null if unavailable); distinct moderation events with opaque id and action
  approved, removed or declined. Humans retain group URLs and moderation
  evidence privately. Engagement is actions, not distinct people, reach, or
  results caused by the post. No group data collection, posting or
  moderation API is enabled.

| Source | Metric | Method |
| --- | --- | --- |
| brand-mentions | Verified public mentions | public_primary_evidence |
| social | Published posts with verified receipts | owned_provider_receipt |
| seo | Verified organic clicks | owned_search_export |
| competitors | Comparable public editorial observations | public_editorial_sample |
| podcast | Verified exact episode publications; Turing's Torch only | owned_podcast_receipt |
| newsletter | Verified exact issue publications; AI Edge only | owned_newsletter_receipt |

Reuse the existing Website/Content councils and authorised Podcast/Newsletter
exports for exact-calendar rows, not their rolling-window values under a
calendar label. Clicks, referral visits and sales are not interchangeable;
podcast catalogue observations are not listening. The native closing-day
podcast snapshot stays separately labelled as a 90-day catalogue sample.
Competitor profiles, titles, source references and native IDs are not emitted.
No private URLs are returned. Missing, incompatible or partial evidence is
not a measured zero; trend values only appear when both exact calendar
periods were complete and the comparison key matches. The UI and Council
must keep this advisory distinct from source governance or business proof.

Local checks: node --test test/brand-intelligence-monthly.test.js. Use
synthetic complete, zero, partial and conflicting evidence before live
testing. Real acceptance requires an explicit scoped source approval, exact
calendar exports verified on their existing surfaces, and separately
confirmed recipient / placement evidence when an actual Outreach path is
authorised; it is not established by a green check or a merged route.
