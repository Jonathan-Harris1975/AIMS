# Shared Website and Outreach quota

Website and Outreach must use the same private R2 ledger for each provider placed into shared mode. All switches default off. Enable exactly `SHARED_DISCOVERY_SERPAPI_QUOTA_ENABLED=true` to onboard SerpApi alone, or `SHARED_DISCOVERY_OPENPAGERANK_QUOTA_ENABLED=true` to onboard Open Page Rank alone. The legacy switch `SHARED_DISCOVERY_PROVIDER_QUOTA_ENABLED=true` still enables both, regardless of the individual flags. Keep it false or unset for an independent rollout.

The Website never calls a shared provider with its shared mode off. While a provider is off, its existing Outreach path is unchanged and is not governed by this shared ledger; the other provider's switch cannot change that. Before activation, drain existing in-flight work and verify every runtime that uses the selected account is on the shared path. Reversing a provider's switch restores its existing Outreach path, so do not turn it off as an emergency stop for that account: revoke its shared approval or disable its calling services instead. Mixed old/new runtimes cannot certify a complete shared allowance. Isolated SEO Metrics, CrawlGraph and Cloro retain their provider-specific quota reservations and are not charged again in this ledger.

The provider account and billing window must be verified from actual account evidence, including free-only status, no paid balance/overage, terms, outside usage, retention, and no planned sends beyond available budget. SerpApi's [Account API](https://serpapi.com/account-api) reports account data and may return personal information or a key. Do not persist its raw body. Open Page Rank's [current API](https://keywordseverywhere.com/openpagerank/docs) and [legacy API](https://www.domcop.com/openpagerank/documentation) are distinct; no automatic fallback is permitted in shared mode. Current free usage also requires the verified runtime egress address. No provider keys are added or entered here.

In the existing private audits bucket, an authorised operator installs `audits/evidence/shared-discovery-quota/v1/approvals.json` with schema `shared-discovery-approvals/v1`. Each unique provider row carries:

- `provider`, `operation`, opaque `accountRef`, `allowanceEvidenceRef`, `termsEvidenceRef`, `ownerApprovalRef`; `allowanceEvidenceType` is `provider_dashboard` or `provider_api_readback`.
- UTC `windowStart`, `windowEnd`, `checkedAt`, `expiresAt`. A verified approval expires after at most 24 hours. No requests near a billing reset.
- `credentialFingerprint` is a private digest from `sharedDiscoveryCredentialFingerprint` for the deployed credential, not the credential or a raw account record.
- `active`, `freeOnly`, `noOveragesOrPaidBalance`, `outputUseApproved`, `retentionApproved`, and `allAccountUsageAccountedFor` all explicitly true. `runtimeAddressVerified` must also be true for current Open Page Rank.
- `verifiedPerOperationUpperBound: 1`, `verifiedFreeCycleCap`, `verifiedFreeRemaining`, positive `outsideReserve`, and `allocations: { website, outreach }`. Combined shared allocation must be within verified free remaining minus the protected outside reserve and at most 250 locally. The first reservation pins the cycle ceilings; a later approval or credential change cannot grant a budget top-up within that provider window.
- `allowedWebsiteRequestKeys` lists exact request hashes for that approval. Generate them from `sharedSerpRequestKey` or `sharedOpenPageRankRequestKey` for the approved fixed Website panel, including precise market or authority surface.

The private compare-and-set reservation charges before any one-shot transport and permits one active claim per provider across both callers. A compact approved observation is written before committing its receipt. Exact equivalent requests may reuse a retained result for 24 hours even when the other caller funded it. Once stale, the same monthly fingerprint cannot incur a fresh call: no duplicate spending. Unknown HTTP/provider/storage outcomes are not refunded or replayed. A reserved row with no reconciled result stops future dispatch including across a rollover; investigate provider and storage receipts via normal operator controls rather than clearing quota by rotating keys or editing the window. An explicitly uncertain charged row can only move to a genuinely later independently verified cycle. An explicit pre-send approval veto can settle a reservation as not sent. A confirmed settlement still counts and cannot retry the same fingerprint in the old cycle; it does not block the next verified cycle. If settlement cannot be confirmed, do not send or retry. This route never checks the provider’s plan by making budgeted requests, changes billing, or emits credentials. Audit charts should distinguish verified no result, unknown and numeric zero.

The shared ledger is the dispatcher of record for these two providers; the Website Council and Brand Council should consume the retained projected observations rather than re-collect them. Outreach qualification and sends remain independently governed. Rollout requires controlled evidence, not merely a merged flag-backed route.

## OpenPageRank via a single verified Fixie egress (guarded)

OpenPageRank Free accepts just one public IPv4. The default Fixie hostname can
use either member of its outbound pair and must not be used as an unpinned
fallback. Use dedicated secret bindings for `OPENPAGERANK_FIXIE_HTTPS_URL`
(the HTTPS proxy URL) and `OPENPAGERANK_FIXIE_API_KEY` (the current OpenPageRank
key). `OPENPAGERANK_FIXIE_IPV4` is the registered outbound IP;
`OPENPAGERANK_FIXIE_PINNED_TLS_IPV4` is the Fixie-confirmed connect address
that deterministically uses that egress. The connect and outbound addresses
can differ. Neither is a substitute for a successful pinned TLS usage check
from the actual runtime, and matching a single DNS answer does not prove
this mapping. Never use a plaintext proxy hop or relax TLS verification.
Both the proxy and OpenPageRank certificates must verify.

The optional settings affect only OpenPageRank, not other network traffic.
If any setting is present but the set is incomplete, OpenPageRank fails closed.
If present, the legacy direct Outreach caller is disabled even with shared
quota off. When all prerequisites are verified, configure the separate
shared OpenPageRank approval, including `fixedEgressFingerprint` returned by
`resolveOpenPageRankFixie()` for the exact deployed settings. Keep the
fingerprint private. Enforce exact calendar UTC month and a combined maximum
of 100 reserved Website + Outreach requests across both callers per month,
well below the separate Fixie limit even across the providers' different
resets. Preserve an outside reserve for operator usage and do not share the
Fixie proxy with other workloads. The cap and R2 compare-and-set run before
network transport. Failures never retry, redirect, or fall back to another IP,
endpoint or direct request. SerpApi and its quota are unchanged.

Provider references: [Fixie HTTPS and single-address documentation](https://usefixie.com/documentation/http-and-https-requests),
[Fixie Koyeb integration](https://usefixie.com/documentation/koyeb),
and [OpenPageRank authentication and usage](https://keywordseverywhere.com/openpagerank/docs).
