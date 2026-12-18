# AI Edge newsletter intelligence

The existing newsletter audit and the Content Master appendix add the same reporting-only evidence. Nothing changes the newsletter sender, consent, subscribers, schedules, QA, model requests, or campaign operations. The provider review receives its previous source shape, without the new advisory. No new package, database writes, tracking pixel, redirect, or paid service.

## What is measured

- **Audience:** read-only D1 aggregate of retained AI Edge email-newsletter consent confirmations and withdrawals for two adjacent 30-day UTC windows. These are consent transitions, not distinct people, historic subscription balances or list acquisition attribution. A completed empty query is zero for the retained data, not proof of complete history. The result is unavailable on an invalid response and withheld if its 25,000-event scope is exceeded.
- **Delivery:** dated AI Edge campaign records from the existing R2 audit and one.com/AIMS recipient-status evidence, grouped within the current rolling window. Existing campaign observations are reused, not sent again. Duplicates, absent evidence and other senders are not measured. Weekly buckets show dated campaign receipt outcomes as at collection, not individual send-attempt times. Acceptance by SMTP is not proof of inbox placement. The last bucket may be short.
- **Public editorial benchmarks:** TLDR AI and The Batch from fixed Alan Turing Institute public RSS metadata. The adapter only retains counts, topic tags derived from titles, provenance and dates; it never follows item URLs or retains third-party copy. Coverage is a sample. A stale or missing source has no count; Import AI is a reference, with no automated Substack access. AI Edge topics use the subjects of dated campaign records. Labels describe headline mentions only; zero mentions do not establish that a publication missed a topic. No competitor private analytics or rankings.
- **Privacy:** no contact identifiers, email addresses, raw link URLs, tracking IDs or names enter the intelligence output. Positive counts below five are withheld in the new private-data aggregates and per-section rates require at least 10 recipient-issue instances. Report readers should not infer that every published issue or retained transition was measured.

## Optional authorised engagement evidence

Place a verified aggregate-only export in the existing private state bucket, at `metasystem:newsletter-intelligence/ai-edge/first-party-engagement.json`. Do not upload recipient identifiers, email addresses, IPs, raw links, or unfiltered click logs. The collector never writes or publishes this input. If the private bucket, file or qualifying observations are missing, the relevant metric remains unavailable. Do not create placeholder counts.

The v1 file has exactly these top-level properties:

- `schemaVersion`: `aims-newsletter-engagement/v1`.
- `publication`: `ai-edge`; `source`: `owner-authorised-first-party-export`. These labels assert provenance from the authorised private importer, not outside permission or independent validation.
- `start`, `end`, `capturedAt`: canonical UTC timestamps with milliseconds. The observation interval must be inside the current audit window, end-exclusive, and capture must be on or after its end and not in the future.
- `sectionClicks`: array of `{campaignId, section, measuredRecipients, humanUniqueClickers}`. Use existing exact campaign IDs in the included window. Section is one of `opening`, `big_three`, `worth_using`, `on_the_radar`, `reality_check`, `turings_torch`, `your_turn`. Clicks must be deduplicated within each issue and section, with automated security scanners excluded by the authorised upstream exporter. Do not submit a raw total in the human-unique field. Output sums recipient-issue instances, never distinct readers across issues.
- `confirmedSignups`: array of `{source, verifiedConfirmations}`. Use only counted double-opt-in confirmations attributed by the first-party exporter to `website`, `social`, `referral`, `direct`, or `unknown`. Do not infer signups from clicks. Either array can be empty when that evidence does not exist; do not provide estimated zeros.

Design references only: [listmonk](https://github.com/knadh/listmonk) campaign and list reporting; [Ghost](https://ghost.org/help/post-analytics/) engagement and referrer reporting; [Alan Turing Institute AI RSS Feeds](https://github.com/alan-turing-institute/ai-rss-feeds) public metadata. No donor code was copied. The first ordinary monthly audit should verify data coverage, private exports if supplied, and any stale feed labels without replaying production delivery.
