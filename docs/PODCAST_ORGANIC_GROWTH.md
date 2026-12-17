# Podcast Organic Growth Evidence (free-only)

## Safety

Adds a read-only, deterministic public podcast search collector to authenticated AIMS ops.
No changes to RSS, PodSEO hopr.fm, podcast publishing, Zernio schedule, KDP pricing,
Headroom, model selection or advertising. No paid API and no additional AI inference.

## Ops endpoints

- GET /ops/podcast-growth/status : local readiness without external calls
- GET /ops/podcast-growth/latest : latest private snapshot or HTTP 404
- GET /ops/podcast-growth/book-sales-evidence : inspect downloaded KDP workbook availability; no invented royalty totals
- POST /ops/podcast-growth/snapshot : reuse a same-day successful/partial snapshot; unavailable days may retry

The existing suite bearer-auth middleware protects all ops routes. Do not call
the collection endpoint from the public website.

Snapshots are kept in the private audits R2 bucket at:
- audits/podcast-growth/discovery/YYYY-MM-DD.json
- audits/podcast-growth/discovery/latest.json

The collector queries three terms against Apple's GB public iTunes Search API and
existing Podcast Index integration if credentials are present. Maximum five terms,
25 results per API sample, 3.2-second spacing between Apple queries, and 8-second
Apple request timeout. External source failures become explicit partial/unavailable
reports instead of zero ranking or invented reach.

## Interpretation

The ownPositionInSample field is a one-based index within the returned API
results. A null position means only that the show was not observed in that sample.
The Apple GB storefront is not proof of a UK listener or a ranking in Apple Podcasts,
Spotify, Amazon Music or any other in-app chart. Podcast Index search is not a chart.
The APIs do not expose private listening analytics or KDP royalties.

Continue using PodSEO Free as the primary podcast tracking tool and existing
first-party Apple, Spotify and YouTube dashboards where connected.
The endpoint is available on demand; no new production cron or publishing
job is introduced by this change. For weekly collection, first verify
deployment, rate limits and scheduler permissions.

Monthly content audits can use the latest dated snapshot as supplemental evidence
without blocking publication or treating absent snapshots as zero performance.

## Book sales source integrity

The authenticated, read-only book-sales evidence endpoint inspects the existing
private KDP R2 prefix reports/royalties/. A downloaded workbook with a metadata
sidecar may prove a royalty source exists, but the endpoint intentionally returns
null for actual sold units, royalties and sales attribution until a verified
parser and reconciliation are available. Missing workbooks are not zero sales.
This endpoint does not initiate KDP login, download, pricing or publishing.

Concurrent POST calls within one AIMS process share a single in-flight collection. The private dated snapshot limits sequential repeats across instances, but simultaneous first-time requests on different instances may still race; do not fire parallel cross-instance cron triggers.

KDP storage writes metadata beside each workbook using the existing convention workbook-key + .json. A missing sidecar is logged as partial source evidence. A null workbook count means storage was inaccessible (unknown), while zero means an accessible empty report prefix. Neither establishes sales volume.

## Podcast intelligence layers

The authenticated snapshot also stores optional `podcast-intelligence/v1` evidence.
There is no schema migration. A pre-existing same-day discovery snapshot is reused;
the new collector will run on the next new snapshot date. The monthly Content
Council uses the latest private result read-only. No cron, publication changes,
audio fetches, new model traffic or additional paid service are introduced.

- [Podcast Index](https://github.com/Podcastindex-org/docs-api): exact Apple-ID
  catalogue samples of up to 30 episodes per eligible show over 90 days. These
  are not listener figures or in-app chart positions.
- [OpenPodcast](https://github.com/openpodcast/api): first-party aggregates
  tagged with provider, definition, dates and export reference. This does not
  supply competitor analytics or automate browser logins.
- [Django Podcast Charts](https://github.com/andrlik/django-podcast-charts):
  chart observations and rank movement within the same scope, not global
  rank or audience size.
- First-party RSS: advisory flags for repeated titles, links and descriptions,
  generic titles, possible short clips and gaps in numbering. AIMS does not
  infer editorial intent or rewrite published episodes.

No third-party code is copied or installed. Podcast Index uses its existing AIMS
credentials with a fixed endpoint, two-call concurrency, four eligible IDs at
most, no redirect following, a per-call timeout and bounded response bytes.
Turing's Torch, Last Week in AI, AI in the UK and The AI Daily Brief can receive
catalogue observations. Hard Fork and The Artificial Human are retained as named
chart/reference entries only: AIMS does not fetch their publisher RSS or
collect their catalogue episodes. No competitor's audio, titles, descriptions,
URLs returned by directory entries or listener figures are retained by this
catalogue layer. The first-party RSS checker does not fetch enclosures.

### Private import contract

An authorised operator can place normalised JSON from official first-party
exports or explicitly observed official Apple charts in the private `audits`
bucket. Never place raw export rows, personal information, credentials or
browser cookies in these objects. Store the source export or capture in its
approved location; the references below do not verify provider authenticity.

**`audits/podcast-growth/intelligence/inputs/first-party-performance.json`**

```json
{
  "version": 1,
  "rows": [{
    "provider": "host",
    "showId": "1862839712",
    "metric": "downloads",
    "definition": "qualified-downloads-v1",
    "scope": "show",
    "period": {"start": "2026-12-01", "end": "2026-12-07"},
    "observedAt": "2026-12-08T12:00:00Z",
    "reference": "example-official-export-reference",
    "value": 12
  }]
}
```

Example data only. Provider names: `apple_podcasts`, `spotify`, `youtube`,
`host`. Metrics: downloads, listeners, engaged_listeners, plays, followers,
or completion_rate (fraction from 0 to 1). Period boundaries are inclusive UTC
dates and must be closed at the observation time. Compare only adjacent,
equal-length periods for the same show, provider, metric and definition. A
missing input is not a zero; previous-period comparisons are not inferred.

**`audits/podcast-growth/intelligence/inputs/chart-observations.json`**

```json
{
  "version": 1,
  "snapshots": [{
    "provider": "apple_podcasts",
    "market": "GB",
    "category": "1318",
    "surface": "top_shows",
    "observedAt": "2026-12-17T09:00:00Z",
    "sourceUrl": "https://podcasts.apple.com/gb/charts/1318",
    "status": "partial",
    "depth": 10,
    "positions": [{"showId": "1862839712", "rank": 8}]
  }]
}
```

Example data only. Use `complete` only for every rank through the declared
depth; use `partial` for any gaps, or `unavailable` with depth 0 and no positions.
`all` denotes the overall chart, not category 1318 (Technology). The newest
observation for each exact market, category and surface wins. If it is stale
(over seven days), partial or unavailable, do not infer unlisted positions or
movement. A complete observation can show only that a podcast was outside the
observed depth. First-party performance older than 45 days is labelled stale.
