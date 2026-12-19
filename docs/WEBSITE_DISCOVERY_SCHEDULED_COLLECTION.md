# Scheduled Website Council observations (W02 / W03 / W04)

This is read-only web discovery evidence. It does not update a site, an index, search rankings, crawler rules, a provider subscription, pricing, or Outreach. The normal Website Council reads only the retained aggregates. It never calls a provider, and missing evidence does not affect audits, publish gates, or recovery.

## MAST admission

AIMS accepts a small JSON body at `POST /ops/website-discovery/provider-recurring`: exactly `provider` and the current UTC `slotDate` (`YYYY-MM-DD`). The existing suite bearer and independent `X-AIMS-Website-Scheduler-Token` header are both required. Set `WEBSITE_DISCOVERY_MAST_TOKEN` to the same dedicated high-entropy secret as MAST's scheduler header, never to the common suite bearer. `WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED` is off by default. Do not enable any MAST lane until its own intake is verified and expressly approved.

AIMS reads provider-specific recurring owner references from server-side runtime settings, not from MAST or an HTTP caller. Provider/date CAS admission in private R2 consumes one attempt, independent of a native caller retry or a lost response. No late replay is accepted. The route emits only a bounded status: HTTP 200 with `retained`, `no_work`, or `duplicate` (already claimed, not a guarantee of delivery), 4xx for authentication/input failure, or 503 `unavailable`. Do not retry or backstop such a slot. Provider response data, owner references, and credentials are never returned to MAST.

### Provider lanes

| Provider ID | AIMS owner-reference setting | Required prior evidence and behavior |
|---|---|---|
| `seo-metrics-api` | `WEBSITE_DISCOVERY_SEO_RECURRING_APPROVAL_REF` | Existing guarded private approval, verified free allowance, applicable provider/platform terms, exact recurring grant separate from manual sampling. Existing `WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED` and `WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED` are both required. |
| `crawlgraph` | `WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_APPROVAL_REF` | Independent guarded W03 lane. Owned domain only; one pinned Common Crawl release, one reserved free backlink unit, no competitor, gap or changes queries. See below. |
| `cloro` | `WEBSITE_DISCOVERY_CLORO_RECURRING_APPROVAL_REF` | Same existing controls, separately approved Google AI Mode observations only. Unsupported answer surfaces, indexing and referrals are not inferred from citations. |
| `serpapi` | `WEBSITE_DISCOVERY_SERPAPI_RECURRING_APPROVAL_REF` | Shared provider policy with verified free plan, protected Outreach reserve, exact Website grant and one allowed fixed request: S01, `Jonathan Harris AI books`, UK/English. The fixed target is the owned `/ebooks/` URL. Only complete organic top-10 positions are comparable; an incomplete response is not a ranking or an absence. |
| `openpagerank` | `WEBSITE_DISCOVERY_OPENPAGERANK_RECURRING_APPROVAL_REF` | Shared provider policy with the same quota and approval checks, exact `jonathan-harris.online` domain, one known account/API surface. This is a vendor score, not a backlink count or search result. |
| `cloudflare-self-identified-crawler` | `WEBSITE_DISCOVERY_CRAWLER_UA_RECURRING_APPROVAL_REF` | Exact owned zone, current authorized zone analytics read and no-additional-spend entitlement, separate private approval. Samples the fixed GPTBot User-Agent substring for the previous closed UTC day. **Headers can be spoofed.** Empty source rows are not-observed samples, not zero verified bots or proof of blocking. |
| `cloudflare-crawler` | `WEBSITE_DISCOVERY_CRAWLER_RECURRING_APPROVAL_REF` | Separate owner grant and already-entitled Bot Management for verified detection IDs. Do not purchase a plan to enable this lane. No automatic fallback to User-Agent data. |
| `google-index-inspection` | `WEBSITE_DISCOVERY_INDEX_RECURRING_APPROVAL_REF` | Current read access to the exact `https://jonathan-harris.online/` URL-prefix property and separate owner grant. Inspect only the root URL. Read-only scope; no indexing submission. PASS requires an exact Google canonical of the root URL. An explicitly excluded URL can be observed; unknown or contradictory evidence cannot. |

Each shared provider run also requires its own `SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED` or `SHARED_DISCOVERY_OPENPAGERANK_QUOTA_ENABLED` flag, or the legacy shared flag covering both, `SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED`. These flags default off. Populate the independent Website and Outreach allocation and account-identity evidence according to the shared quota policy; never copy Outreach's authority into a Website grant. A reused shared receipt keeps its original identity and timestamp rather than creating a new observation.

Cloudflare uses `WEBSITE_DISCOVERY_CF_ZONE_ID` plus a narrowly scoped `WEBSITE_DISCOVERY_CF_ANALYTICS_TOKEN`. The two Cloudflare lanes must be approved independently. Google uses `WEBSITE_DISCOVERY_SEARCH_CONSOLE_CLIENT_EMAIL` and `WEBSITE_DISCOVERY_SEARCH_CONSOLE_PRIVATE_KEY` for an existing dedicated service account already approved for this exact property. Grant only the necessary read-only access; do not reuse unrelated service accounts or assume access based on key presence.

## W03 CrawlGraph recurring slot

The default-off AIMS flag `WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_ENABLED` and MAST's independent `MAST_WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_ENABLED` name the Friday 09:40–10:10 UTC slot. AIMS requires the same dual auth as the other lanes and enforces the window independently. Both existing provider controls (`WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED`, `WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED`) also apply. AIMS gives no lookup of the latest graph, no allowance lookup, no automatic grant and no backstop.

Use the existing private CrawlGraph approval documented in [provider operations](WEBSITE_DISCOVERY_PROVIDER_OPERATIONS.md), including a recent free-only balance and exact UTC month, independent 24-hour owner and terms evidence, allowed `owned-graph`, the exact verified available `releaseId`, and `websiteAllocation: 1`. The minimum outside reserve is 3, so at least 4 verified free units are needed. Use the separate `recurrence.ownerApprovalRef`, exact mode `scheduled-one-probe`, `recurrence.retentionApproved: true` and `recurrence.credentialFingerprint`, a private digest generated with `crawlGraphScheduledCredentialFingerprint` from the existing deployed credential. Do not include the credential or any raw records. The exact policy, runtime credential and open slot are checked again immediately before transmission. An expired or missing approval does not schedule a replacement, top up the quota, or renew its own authority.

R2 charges the reserved unit before the single request, under the same provider-wide CAS as the CLI. The scheduled release-attempt markers persist across UTC quota resets; an immutable graph already attempted by the scheduler does not become eligible again. Verified manually retained releases on this same panel are also carried forward for deduplication; the manual CLI's approval and budget behavior are unchanged. An ambiguous outbound attempt is not refunded or replayed. Do not edit the ledger or remove markers to force collection. A weekly slot is only an opportunity to use a newly approved graph. Safe rollout needs the exact production release and a retained real observation. The normal Council reads the existing provider ledger; W03 is a domain-level graph snapshot, not independent source-page links, live gained/lost links or competitor gaps.

## Owned-source grants and comparability

Private R2 key: `audits/evidence/website-discovery/collection/v1/owned-source-approvals.json`. Use `schemaVersion: "website-discovery-owned-read-approvals/v1"` and a bounded `sources` array (one row per approved owned source). Each source row must have:

- `provider`, `scope`, `ownerApprovalRef`, `entitlementEvidenceRef` and `permissionEvidenceRef`. Store only opaque approval/evidence references, no raw exports or credentials.
- Exact scope: `<zone-id>:jonathan-harris.online:self-identified-gptbot-ua-v1` (free UA sample), `<zone-id>:jonathan-harris.online:verified-detections` (verified, already entitled) or `https://jonathan-harris.online/:inspect-root:<service-account-email>` (Search Console).
- `noAdditionalSpend: true`, `readOnly: true`, `outputUseApproved: true`, `maxQueriesPerUtcDay: 1`.
- Real `checkedAt` and `expiresAt` UTC ISO timestamps with milliseconds, no more than 24 hours apart. Sources remain disabled if an administrator has not independently checked the entitlement and permissions. Do not roll expiry forward to keep an unverified source operating.

Collection receipts are validated and retained privately by month. The report compares only like-for-like source, panel, cohort, market and measurement window. Rank and index status are point observations; crawler counts cover the previous closed UTC day. Empty source data, unavailable or unauthorized APIs, and a missing Search Console property do not become numeric zero. A count of matched requests is not evidence of indexing, citation or traffic.

Official references: [Cloudflare AI Crawl Control GraphQL](https://developers.cloudflare.com/ai-crawl-control/reference/graphql-api/), [Google URL Inspection API](https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect), [Google index verdict fields](https://developers.google.com/webmaster-tools/v1/urlInspection.index/UrlInspectionResult).

## Safe verification and rollback

First run the deterministic provider, R2 CAS and HTTP route fixtures. At runtime verify each configured lane's exact grant, capped allocation without additional spending, trusted source access, and the match between its compact receipt and Website Council display. Do not use sample credentials or write synthetic approvals to production. Disable just the affected MAST provider flag or `WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED` when in doubt. Existing audit reports and separately authorized manual provider runs remain independent. For direct owned sources the exact current grant is verified again after the slot claim, before Cloudflare collection or Google token acquisition, and before Google inspection after token acquisition. A revoked, renewed or rotated grant consumes rather than re-opens that day's slot.

### Standing renewal (Cloudflare self-identified crawler only)

Set `WEBSITE_DISCOVERY_CF_UA_STANDING_RENEWAL_ENABLED=true` only after the owner approves ongoing collection for the exact first-party Cloudflare zone. This setting is off by default. It replaces the short approval for this lane while enabled; it never falls back to that approval if the standing policy fails. Other lanes still use their existing approval and quota rules. The owner policy is not created or extended by AIMS.

Place a single owner-reviewed JSON record at private R2 key `audits/evidence/website-discovery/collection/v1/cloudflare-ua-standing-policy.json`. Use exactly these fields:

| Field | Required value |
|---|---|
| `schemaVersion` | `website-discovery-cloudflare-ua-standing/v1` |
| `scope` | Exact runtime zone ID followed by `:jonathan-harris.online:self-identified-gptbot-ua-v1` |
| `ownerApprovalRef` | Exact value of `WEBSITE_DISCOVERY_CRAWLER_UA_RECURRING_APPROVAL_REF` |
| `permissionEvidenceRef` | Opaque reference to the independent owner/administrator verification that this exact token is read-only and restricted to analytics for the owned zone; the token's “active” status does not prove its permission policy |
| `accountId`, `tokenId`, `tokenKind` | Exact 32-character lowercase hex Cloudflare account and active token IDs, and explicit `account` or `user`; no credentials here |
| `approvedAt`, `expiresAt`, `revoked` | UTC ISO-8601 validity interval of at most 90 days; expiry is exclusive; `revoked: false` to admit |
| `planPolicy` | `free-website-self-identified-gptbot-v1` |
| `readOnly`, `noAdditionalSpend`, `outputUseApproved` | All `true` |
| `maxAnalyticsQueriesPerWeeklySlot`, `maxVerificationReadsPerWeeklySlot` | Exactly `1` and `2` |

Only the existing MAST Monday 21:15–21:45 UTC slot can use this policy. After the slot is durably claimed, AIMS derives a short-lived admission by using the *same* configured Analytics Read token for two fixed read-only checks: native token verification must confirm the exact active token ID, then Zone Details must confirm the active exact owned zone and account, Free Website legacy plan, zero USD price and no external management. No broader permission, billing read, token minting, automatic plan upgrade, paid dataset, or replay is attempted. Any missing detail, malformed or failed response, timeout, plan drift or observed policy change stops the lane before the next read. AIMS checks the private policy revision and runtime credential again between requests; it does not roll any 24-hour grant forward or retain either raw verification response. The only subsequent request is the existing bounded exact-host User-Agent sample on Cloudflare's documented all-plan analytics surface.

To stop standing collection immediately, turn off this MAST lane or revoke/delete its private policy. Remove any older short-lived UA grant before enabling standing mode, so reverting the standing flag cannot switch back to a separate prior grant. No other evidence lane is enabled by this policy.

Provider references: [Zone Details (Analytics Read accepted)](https://developers.cloudflare.com/api/zones/methods/get/), [Account token verification](https://developers.cloudflare.com/api/accounts/tokens/methods/verify/), [User token verification](https://developers.cloudflare.com/api/user/tokens/methods/verify/), [Cloudflare's AI Crawl Control GraphQL](https://developers.cloudflare.com/ai-crawl-control/reference/graphql-api/).
