# Q1 live intelligence: controlled rollout

This runbook covers A03, W02, W04, B02 and B03. A merge, build, shared key
reference, or successful HTTP request does not establish a verified allowance,
live report coverage, or permission to start recurring collection. Keep all
optional live collectors off until the corresponding source is verified.

| Source | Require before first live collection | What the report can say |
| --- | --- | --- |
| SEO Metrics | Current free account allowance and reset, scoped owner grant, committed outside reserve. Verify usage without running a search first. | Observed position for the same query, market, device and result depth; not an independently guaranteed rank. |
| SerpApi | Use the no-charge [Account API](https://serpapi.com/account-api) or owner-reviewed account readback. Check plan, remaining searches, hourly limits, renewal, outside users and no chargeable balance. Use the shared quota gate. | Observed rank for the frozen comparison panel. Never copy the raw account response into evidence; it can contain the credential and account identity. |
| Open Page Rank | Verify the exact [current endpoint and plan](https://keywordseverywhere.com/openpagerank/docs) or separately approved [legacy endpoint](https://www.domcop.com/openpagerank/documentation), runtime egress and account-wide shared reserve. Do not switch endpoint or credential when a gate rejects it. | Vendor-reported authority, not a verified backlink count. |
| Cloro | Verify no-cost recurring allowance, per-request gross units, reset, concurrency and Google AI Mode permission per [billing documentation](https://cloro.com/docs/guides/billing). Approve one frozen prompt and market for initial verification. | One observed AI Mode inline citation sample; not all Google search, indexing, or ChatGPT visibility. |
| Cloudflare | Confirm a read-only zone-scoped analytics grant for the owned hostname and verify the date window. [Free-plan analytics](https://developers.cloudflare.com/ai-crawl-control/reference/graphql-api/) can report self-identified crawler user agents; verified detection requires a separate existing entitlement. Do not upgrade the plan. | A bounded self-identified crawler sample or independently entitled verified-bot observation, with the methods labelled separately. A missing row is not proof of zero crawls. |
| Google Search Console | Confirm the exact owned property and [read-only URL Inspection](https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect) identity; do not use an unrelated Google credential or any submission permission. | Status of the URL as known to Google's index, not a live indexing test, guaranteed discovery or a crawl count. |
| Brand and Outreach | Verify each retained producer's rights, month, actual source and comparison definition. Review opportunities without dispatch qualification or blanket consent. Existing opt-outs and human review stay in force. | Separate coverage, matched prior-period trends and internal review-only handoff counts. Missing sources or destinations remain unavailable. No send is implied. |

Activation order: verify account evidence and authority first, run isolated
fixtures, then test one narrowly approved ordinary production slot or closed
month. Compare its evidence and timing against the source. Verify duplicate
delivery of the same slot does not cause another provider call or handoff.
Only after those checks enable any further approved cadence. Do not replay an
uncertain provider request. On a budget, auth or evidence fault, turn off the
optional lane and keep the core monthly councils running.

Production acceptance requires exact AIMS, MAST and HIVE-UI deployments,
retained evidence for the intended period, and an authenticated dashboard
read that agrees with that evidence. Record missing approval or account
access as a blocker, not a zero or a completed roadmap item.
