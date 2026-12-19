# Scheduled Website Council observations (W02 / W04)

This is read-only web discovery evidence. It does not update a site, an index, search rankings, crawler rules, a provider subscription, pricing, or Outreach. The normal Website Council reads only the retained aggregates. It never calls a provider, and missing evidence does not affect audits, publish gates, or recovery.

## MAST admission

AIMS accepts a small JSON body at `POST /ops/website-discovery/provider-recurring`: exactly `provider` and the current UTC `slotDate` (`YYYY-MM-DD`). The existing suite bearer and independent `X-AIMS-Website-Scheduler-Token` header are both required. Set `WEBSITE_DISCOVERY_MAST_TOKEN` to the same dedicated high-entropy secret as MAST's scheduler header, never to the common suite bearer. `WEBSITE_DISCOVERY_MAST_COLLECTION_ENABLED` is off by default. Do not enable any MAST lane until its own intake is verified and expressly approved.

AIMS reads provider-specific recurring owner references from server-side runtime settings, not from MAST or an HTTP caller. Provider/date CAS admission in private R2 consumes one attempt, independent of a native caller retry or a lost response. No late replay is accepted. The route emits only a bounded status: HTTP 200 with `retained`, `no_work`, or `duplicate` (already claimed, not a guarantee of delivery), 4xx for authentication/input failure, or 503 `unavailable`. Do not retry or backstop such a slot. Provider response data, owner references, and credentials are never returned to MAST.

### Provider lanes

| Provider ID | AIMS owner-reference setting | Required prior evidence and behavior |
|---|---|---|
| `seo-metrics-api` | `WEBSITE_DISCOVERY_SEO_RECURRING_APPROVAL_REF` | Existing guarded private approval, verified free allowance, applicable provider/platform terms, exact recurring grant separate from manual sampling. Existing `WEBSITE_DISCOVERY_PROVIDER_SAMPLES_ENABLED` and `WEBSITE_DISCOVERY_PROVIDER_RECURRENCE_ENABLED` are both required. |
| `cloro` | `WEBSITE_DISCOVERY_CLORO_RECURRING_APPROVAL_REF` | Same existing controls, separately approved Google AI Mode observations only. Unsupported answer surfaces, indexing and referrals are not inferred from citations. |
| `serpapi` | `WEBSITE_DISCOVERY_SERPAPI_RECURRING_APPROVAL_REF` | Shared provider policy with verified free plan, protected Outreach reserve, exact Website grant and one allowed fixed request: S01, `Jonathan Harris AI books`, UK/English. The fixed target is the owned `/ebooks/` URL. Only complete organic top-10 positions are comparable; an incomplete response is not a ranking or an absence. |
| `openpagerank` | `WEBSITE_DISCOVERY_OPENPAGERANK_RECURRING_APPROVAL_REF` | Shared provider policy with the same quota and approval checks, exact `jonathan-harris.online` domain, one known account/API surface. This is a vendor score, not a backlink count or search result. |
| `cloudflare-self-identified-crawler` | `WEBSITE_DISCOVERY_CRAWLER_UA_RECURRING_APPROVAL_REF` | Exact owned zone, current authorized zone analytics read and no-additional-spend entitlement, separate private approval. Samples the fixed GPTBot User-Agent substring for the previous closed UTC day. **Headers can be spoofed.** Empty source rows are not-observed samples, not zero verified bots or proof of blocking. |
| `cloudflare-crawler` | `WEBSITE_DISCOVERY_CRAWLER_RECURRING_APPROVAL_REF` | Separate owner grant and already-entitled Bot Management for verified detection IDs. Do not purchase a plan to enable this lane. No automatic fallback to User-Agent data. |
| `google-index-inspection` | `WEBSITE_DISCOVERY_INDEX_RECURRING_APPROVAL_REF` | Current read access to the exact `https://jonathan-harris.online/` URL-prefix property and separate owner grant. Inspect only the root URL. Read-only scope; no indexing submission. PASS requires an exact Google canonical of the root URL. An explicitly excluded URL can be observed; unknown or contradictory evidence cannot. |

The shared SerpApi/OpenPageRank run also requires `SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED`, which defaults off. Populate the independent Website and Outreach allocation and account-identity evidence according to the shared quota policy; never copy Outreach's authority into a Website grant. A reused shared receipt keeps its original identity and timestamp rather than creating a new observation.

Cloudflare uses `WEBSITE_DISCOVERY_CF_ZONE_ID` plus a narrowly scoped `WEBSITE_DISCOVERY_CF_ANALYTICS_TOKEN`. The two Cloudflare lanes must be approved independently. Google uses `WEBSITE_DISCOVERY_SEARCH_CONSOLE_CLIENT_EMAIL` and `WEBSITE_DISCOVERY_SEARCH_CONSOLE_PRIVATE_KEY` for an existing dedicated service account already approved for this exact property. Grant only the necessary read-only access; do not reuse unrelated service accounts or assume access based on key presence.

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
