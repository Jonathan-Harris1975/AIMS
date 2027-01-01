# Affiliate catalogue – phase 1

The private AIMS affiliate catalogue is separate from KDP and Comms Hub. KDP remains
the source of truth for eBooks. Affiliate course research, link-generation states,
match evidence, programme eligibility, and durable run receipts live in D1.

## Configuration and activation

The production defaults point to the dedicated `aims-affiliate-catalogue` D1
database. It uses AIMS's existing D1 access and Cloudflare account configuration.
No new Cloudflare role or subscription should be purchased. If the existing
credential cannot access the new database, report the blocker rather than widening
the credential.

Create a restricted Impact Partner access token at **Settings → Technical → API**.
Allow only joined programme discovery/read and tracking-link creation, not
finance, withdrawal settings, users, contracts, or unrelated permissions.
Use the latest API version. Store the two values as Koyeb secrets and bind
`IMPACT_ACCOUNT_SID` and `IMPACT_AUTH_TOKEN` in the AIMS runtime. Do not commit
credentials or paste them into issue comments, logs, or chat. Confirm the partner
API has no account-specific fee before binding credentials.

The existing AIMS Koyeb secret references are:

```env
IMPACT_ACCOUNT_SID={{ secret.Impact_Account_SID }}
IMPACT_AUTH_TOKEN={{ secret.Impact_Auth_Token }}
```

The owner-authorised activation release binds only these references via the protected
Koyeb deployment watch. Its runtime probe reports configuration and catalogue counts,
not credentials or tracking URLs. Successful programme and link creation receipts
provide separate API authentication evidence; the scheduled worker drains the queue
in bounded batches.

`AFFILIATE_SYNC_ENABLED=true` enables the bounded periodic worker. AIMS can
reconcile new KDP book records once per day without Impact credentials. With
credentials, each run discovers the active Udemy programme, verifies deep-link
permission for www.udemy.com, and processes a bounded queue of regular tracking
links. The shared D1 lease prevents concurrent processing; interrupted link
creation becomes uncertain, not automatically replayed.

## Governance

- The seed is a private D1 import, not a public repository dataset.
- Course URLs are canonical Udemy course landing pages. Generated links must be
  returned by the official Impact API; they are not guessed or clicked by AIMS.
- A generated link is not proof of commission attribution or curriculum quality.
  Creator independence, publication suitability and attribution remain on hold.
- Direct candidate matches and supporting-only leads are distinguished. New
  KDP books are queued as research required, not automatically matched.
- Weekly direct landing-page availability observations are bounded. A blocked,
  redirected or failed request is transient rather than a course deletion.
- Course discovery, creator verification and deeper curriculum/review monitoring
  require catalogue/research evidence. This first phase does not claim automatic
  external course discovery or quality approval.
- `GET /affiliate/status` is an authenticated operational summary.
- Branded links and website release are explicitly held. The schema prohibits
  release in phase 1. No new DNS, routing, redirects, or Website changes are made.
  Future work must review the active partner contract and approved promotional
  properties, verify generated links, and deliberately remove the release gate.

## References

- https://integrations.impact.com/rest-apis/api-quick-start/create-an-api-key
- https://integrations.impact.com/partner-api-reference/reference/programs/programs
- https://integrations.impact.com/partner-api-reference/reference/tracking-links/tracking-links
- https://integrations.impact.com/partner-api-reference/readme/rate-limits

## Phase 2 (staged, disabled by default)

Apply `migrations/002_discovery.sql` to the existing private affiliate D1 only
after exact release approval. `AFFILIATE_DISCOVERY_ENABLED=false` leaves phase 1
unchanged; enable only after the existing link queue is drained/reconciled,
Impact account-specific no-fee access for Catalogs/Products is confirmed and
an independently authorised read-only catalogue response has been checked.

The existing 15-minute worker and shared D1 lease are reused. No extra worker,
cron, subscription, model, credential, or HTTP write. An attempted discovery
is recorded before network access (at most daily); it defers during the existing
Impact pause and while the original actionable link queue is pending/generating.
Historical uncertain POSTs remain held without automatic replay; they do not
prevent independent read-only programme/catalogue monitoring after that queue
drains. For an owner-approved, one-shot discovery acceptance pass, the runner
may bypass only the normal sync cooldown when discovery is explicitly enabled,
link generation is disabled, the queue is drained, and Impact is not paused.
The discovery-specific daily limit and all other guards remain in force.
The protected Koyeb acceptance step is selected by the merged commit subject,
which must begin with `Run affiliate discovery acceptance`.
Catalogue/product 401/403 produce a separate daily discovery hold;
joined-programme failures retain the original shared hold and 429 honours
the shared account pause and Retry-After.

Complete active programme snapshots record newly joined partners, including
unsupported ones, and distinguish absence from explicit cancellation. Discovery
never applies to a programme. Only a unique active Udemy programme with
approved deep-link domain is marked as having observed destination permission;
this does not establish course-level quality or promotional-property permission.

After a complete catalogue inventory (at most 200, no unverified pagination),
six oldest/unsearched active eBooks are searched per daily attempt. A non-generic
title token rotates each time a book is checked. Each search reads one page of
20 items. Results must belong to an observed active campaign and its catalogue.
Course-like metadata and a shared non-generic title term produce up to three
research leads per book. Deduplicated unseen IDs are prioritised before
refreshing the oldest known pending IDs; recent expired and reviewed/dismissed
IDs are not reintroduced. Leads are capped at 20 pending leads per book in addition to
reviewed/dismissed records, which stay unchanged. When full, a genuinely new
candidate atomically rotates the least-recently-seen pending observation, never
a reviewed/dismissed record. D1 retains the last 20 expiry records per book
(including original identity, evidence and reason) plus the lifetime expiry
count and latest time. This is a bounded research queue, not a permanent
archive of all unreviewed search results. The first-page observation is deliberately incomplete,
not a guarantee of exhaustive availability. An empty feed/search does not
prove absence, invalidate curated matches, or remove any course. New KDP books
are included via the existing daily reconciliation; no new D1 access needed.

Impact v16 Catalog Items exposes generic product metadata and **tracking** URLs,
not reliable instructor identity, independent curriculum verification, course
ratings/reviews, or canonical landing-page evidence. Discovery retains only
campaign/catalogue/item IDs, title and shared terms, not supplied tracking links,
manufacturer/custom-field inference, or raw provider payloads. Never navigate
tracking URLs, invent course URLs, mark a candidate verified, copy it into
affiliate_courses, generate its links, or publish it without independent
course-specific evidence and partner terms/approved property validation.
The existing reviewed records, original link queue, and website/branded release
hold are unchanged. Provider rate limiting preserves the protective account pause. Results
distinguish no active catalogue, no search terms, no matches in bounded
pages and observed course-like candidates. Authenticated /affiliate/status exposes only aggregate discovery state,
not provider credentials or individual candidate content.

- https://integrations.impact.com/partner-api-reference/reference/catalogs/catalogs
