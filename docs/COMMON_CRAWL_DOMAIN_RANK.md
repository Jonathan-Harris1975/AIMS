# Website Council Common Crawl PageRank

This is a separate advisory domain graph baseline, not a continuation of
OpenPageRank, not a search ranking, and not the ranking of linking sites from
CrawlGraph. The council reads a reviewed six-row snapshot, never the archive.
No network call, credential, new production schedule, or provider quota
is used by the council.

## Refresh on a new Common Crawl Web Graph release

Use the official [Web Graph Releases index](https://www.commoncrawl.org/web-graphs)
to find an exact domain (not host) ranks file, publication date and node count
from the release's companion domain properties file. Obtain the compressed byte
count from the exact public HTTPS object. Fetch the archive only in an isolated
work environment with sufficient storage, not the AIMS container or a paid
workflow. Bound redirects, time, and download size. Verify a complete response;
never interpret an incomplete traversal as absence.

In the repository root, stream/extract the tracked rows:

```
python3 scripts/extract-common-crawl-rank.py /path/to/exact-domain-ranks.txt.gz \
  --release RELEASE_ID --published YYYY-MM-DD --bytes COMPRESSED_BYTES \
  --nodes OFFICIAL_DOMAIN_NODE_COUNT --output config/common-crawl-rank-snapshot.json
```

Commit only the compact JSON through normal protected review. Compare snapshot
release, compressed byte count, locally observed SHA-256 and exact nodes with
collection evidence. The hash records reproducibility; it is not a publisher
signature. The extraction scans to the end and verifies gzip integrity. Exact
domains only: do not substitute a platform-wide score for the individual
Substack peer. Missing means not observed in that release. The report suppresses
scores from unpublished, invalid or >180-day-old snapshots. There is no claim of
period-over-period movement or comparable scoring across different datasets.
