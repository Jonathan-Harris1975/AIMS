# SerpApi Website-only sampling from the shared free account

Default off. The existing MAST SerpApi Website slot is Tuesday 21:15–21:45
UTC. The dedicated Website-only standing switch
`WEBSITE_DISCOVERY_SERPAPI_STANDING_ENABLED` is mutually exclusive with the
existing shared-quota switch for SerpApi. It does not change Outreach's
dispatch or credentials. Use this mode only with an explicit owner decision
that Website can use free credits even if Outreach runs out.

The [account API](https://serpapi.com/account-api) is unmetered and reports a
renewal **date**, not an exact UTC boundary. The date is used only as a
deduplication marker; the route does not infer a reset time or grant more
credits from a date change. Before any search the exact same account and key
must report the Free plan at zero price, 250 allowance, zero extra credits,
and a positive current remaining balance. The runtime also requires the
bound private owner policy and the existing dual-auth scheduler route. The
charge limit is one fixed GB English S01 top-ten organic sample per
provider-reported renewal date, with a minimum 28-day cooldown even if the
provider moves that date. Only the exact owned `/ebooks/` canonical URL
counts. Incomplete top-ten evidence is unavailable, not a measured absence.
Only a bounded rank/coverage observation is retained; no raw provider account
or search results, credential, affiliate query parameters, or snippets.

Put the separately reviewed policy in private R2 at
`audits/evidence/website-discovery/collection/v1/serpapi-free-website-policy.json`.
Schema `website-discovery-serpapi-free-website/v1`, scope
`s01-gb-organic-top10-owned-ebooks`, exact matching `ownerApprovalRef` from
`WEBSITE_DISCOVERY_SERPAPI_RECURRING_APPROVAL_REF`, and a
`permissionEvidenceRef` for approved internal use. Generate `keyFingerprint`
and `accountFingerprint` inside the authorised runtime from the bound key and
verified account ID; never copy raw values to the policy. Record explicit UTC
`approvedAt` and `expiresAt` timestamps with milliseconds at most 90 days apart,
`revoked: false`, `freeOnly: true`, `internalUseOnly: true`,
`allowSharedFreeExhaustion: true`, `maxSearchesPerRenewalDate: 1`, and
`cooldownDays: 28`. Do not enable if a paid balance, auto-upgrade, or card is in
scope. Confirm the exact private grant and current account before enabling the
AIMS and MAST lane switches. Do not replay a slot or remove a reservation.
