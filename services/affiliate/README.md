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
