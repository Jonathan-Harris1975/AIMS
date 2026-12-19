# Website discovery evidence (W01–W05)

The ordinary website audit now adds a versioned, **advisory** Website Discovery section to its existing private JSON, HTML and PDF. It reuses the
independently retained `coverage.json` from its SEO/AEO/GEO child (not an AI-authored narrative). The sample contains 12 fixed public routes and up to
12 rolling article, episode and transcript routes. An unavailable, ambiguous or excluded row is not HTTP 0 or a proven defect. Successful HTTP,
same-origin canonicals and final URLs do not prove crawler access, indexing, search placement or AI citation. Up to three independently observed
4xx/5xx route observations may prompt manual verification, never automatic RAMS execution. A P0 requires a critical fixed route, a source capture
identifier and exact live/source SHA equality. The advisory report neither changes audit scores nor contributes to gate, clearance or RAMS decisions.
For linked recovery it does not load optional evidence for a different date or merge cross-period samples into a new baseline.

## Optional operator-supplied evidence

For the exact owned production origin, the ordinary finaliser can read **one** monthly object from the already configured private audit R2 bucket,
`audits/evidence/website-discovery/v1/YYYY-MM.json`. The path is derived from the audit UTC month and never accepted from a request. Existing audit
credentials are not printed. Only the operator may supply samples they are authorised to store. The subsystem does not write any import, read
arbitrary pointers, make search/vendor calls, add subscriptions, send model inputs, or schedule extra work. Missing, invalid, oversized or unavailable
data remains advisory. The storage read is capped at 128 KiB, one attempt, and a 1.8 second cancellation deadline. Evidence IDs are opaque references
to already retained private captures; they do not trigger fetches. An imported operator assertion is not independent provider verification.

Minimum example (dates and IDs are **synthetic**):

```json
{
  "schemaVersion": "website-discovery-import/v1",
  "origin": "https://jonathan-harris.online",
  "period": "2026-12",
  "observations": [
    {
      "kind": "citation",
      "provider": "operator-answer-sample",
      "current": {
        "start": "2026-12-01T00:00:00Z",
        "end": "2026-12-29T00:00:00Z",
        "observedAt": "2026-12-30T12:00:00Z",
        "evidenceId": "sample-dec-1",
        "cohortId": "uk-discovery-v1",
        "scopeId": "google-ai-overviews",
        "method": "manual-logged-out",
        "market": "GB",
        "locale": "en-GB",
        "device": "desktop",
        "state": "verified_zero",
        "reason": "verified",
        "checked": 12,
        "planned": 12,
        "value": 0
      }
    }
  ],
  "peers": []
}
```

Use per-surface and per-mode observations; don't add unlike services together. Supply an optional `baseline` in the same field shape only if
provider, cohort, scope, method, market, locale, device, sample denominator and interval duration are unchanged and dates do not overlap. No
negative count or placeholder zero is accepted. For an out-of-depth organic rank use `not_observed_within_sample` with no value. A full checked
denominator and a numeric zero are required to report a verified zero; partial, stale, not applicable and unavailable are distinct states.
Conflicting duplicate cohort rows are omitted rather than resolved by input order. Unknown fields are dropped; no raw answers, anchor copy,
referral query strings, private URLs, provider payloads or secrets enter this report. The five editorial-peer seeds require exact URLs, bounded
numeric public-response status, UTC observation time and an opaque evidence ID from an authorised capture. The peer register is not a competitor
traffic or search ranking report. See `config/website-discovery-panels.json` for the versioned, unexecuted search and answer panels.

## Provider boundary and remaining live proof

The existing Outreach SerpApi/OpenPageRank integration is untouched. The documented references `SEO_API_KEY`, `CRAWGRAPH_API_KEY` and
`CIORO_API_KEY` do not prove presence, terms, available allowance, correct adapter configuration or permission to spend. This release does not
inspect those bindings or enable transports. The fallback is native retained coverage plus authorised imports (never a paid request). Do not add a
chargeable transport until the provider contract and account terms are confirmed and a shared atomic per-provider/account allocation preserving
Outreach, conservative handling of ambiguous charges, bounded Retry-After logic, idempotency/single-flight, request limits and a no-spend circuit
breaker have been reviewed. VebAPI and any new account/subscription are out of scope.

Keyword ranks, verified independent source-page backlinks and comparable link deltas, verified crawler telemetry, observed AI citations and attributable
actions remain unverified unless real authorised observations appear. A Common Crawl domain aggregate cannot prove a source-page backlink,
an engine crawl does not prove index inclusion, and an answer mention does not prove a linked citation or a visit. A report section alone is not
operational acceptance. Verify the next ordinary audit and exact protected deployment independently; do not replay past reports.

## AI citation coverage by surface

In the same authorised monthly import, optionally add an `aiCitationCoverage` array. This supplements, and does not change, the existing
`observations` array. Each of the following surfaces is shown separately, even if no valid evidence was admitted.

- **Google AI Mode** (`google-ai-mode`) and **ChatGPT Search** (`chatgpt-search`): use the ordinary interface manually. Use frozen prompts
  A01 (branded control), A04, A06, and A10 (unbranded) from the panel above. For comparable runs, keep UK locale, device and session mode fixed.
  An ordinary links-only result is `no-ai-answer`; a failed or unavailable check is `unavailable`. Record only exact public owned
  citation destinations without URL query or fragment; plain-text mentions and links unrelated to the answer do not count.
- **Bing / Copilot / select partners** (`bing-copilot-partners`): if the exact property is verified, download the Pages CSV from
  [Bing Webmaster Tools AI Performance](https://www.bing.com/webmasters/help/ai-performance-9f8e7d6c). Manually copy up to 20 positive-count,
  distinct canonical owned pages for a fixed window of at most 32 days. Retain the original export privately under the evidence ID.
  This is an aggregate across Microsoft's supported surfaces and may omit low activity. Do not infer zero from omitted or empty data,
  compare it with prompt counts, or relabel it as Copilot-only, Bing-only or ChatGPT data.

Each surface can appear at most once. Keep opaque capture evidence IDs and use actual UTC timestamps in the report month.
A missing/invalid current capture is shown as unavailable, not zero. The v1 prompt panel treats a citation as one prompt with at least one
valid owned link, not the number of links, and reports branded and unbranded prompts separately. No new provider key, quota, scraper,
account access, background job or change to scores is needed. Unlisted engines have no coverage claim. Until source permission is verified,
keep the existing Cloro Google AI Mode collection disabled. Search Console is not needed for these rows.

Add rows like these to `aiCitationCoverage` (synthetic examples only; never load these as production evidence):

```json
[
  {
    "surface": "chatgpt-search",
    "observedAt": "2027-01-29T11:00:00Z",
    "evidenceId": "chatgpt-jan-sample",
    "panelVersion": "uk-citations/v1",
    "market": "GB",
    "locale": "en-GB",
    "device": "desktop",
    "session": "signed-out",
    "prompts": [
      {"id":"A01","outcome":"answer","ownedLinks":["https://jonathan-harris.online/ebooks/"]},
      {"id":"A04","outcome":"answer","ownedLinks":[]},
      {"id":"A06","outcome":"unavailable","ownedLinks":[]},
      {"id":"A10","outcome":"no-ai-answer","ownedLinks":[]}
    ]
  },
  {
    "surface": "bing-copilot-partners",
    "property": "https://jonathan-harris.online",
    "evidenceId": "bing-jan-export",
    "start": "2027-01-01T00:00:00Z",
    "end": "2027-01-29T00:00:00Z",
    "observedAt": "2027-01-29T11:30:00Z",
    "pages": [{"url":"https://jonathan-harris.online/ebooks/","citations":12}]
  }
]
```
