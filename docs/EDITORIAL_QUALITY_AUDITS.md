# Editorial quality evidence in AIMS audits

Editorial quality is advisory. It does not set pass/fail, stop or rewrite content, change a schedule, configure a service, add model calls or independently issue a RAMS instruction. The Content Master appendix is rendered from the retained source reports, outside the model review and remediation inputs.

| Audit | Source | Measurement rules |
| --- | --- | --- |
| Social / Brand & Social Council | Published analytics rows with platform post ID, provider publication timestamp and in-window published status, deduplicated by platform/ID | Full caption, before previews. Platform, inferred lane/pipeline and known format are separate. No AM/PM attribution is inferred from time. |
| Newsletter | Retained issue plain-text artefacts in the existing per-profile audit | Stored issue copy is not proof of delivery; no recipient data or campaign content is added to the editorial metrics. |
| Podcast | Retained transcript body, before shortening for the council | Spoken-copy signals, not audio or pacing verification. Existing transcript scan bounds and missing items still apply. |
| Blog | The article block of the owned R2 post in the existing monthly window | Shared navigation/footer and source lists outside the article are not measured. Unknown templates are unscored. |

## What the numbers mean

- **Textstat-inspired:** standard Flesch Reading Ease, mean sentence and opening length, estimated 3+ syllable density and long-sentence counts. AIMS uses Node's English segmenters and the pinned MIT `syllable` library, not a Python runtime. Treat reading ease as an estimate, not exact Textstat parity, reading age or a universal quality score. Minimums are 35 words and 2 sentences on social; 100 words and 4 sentences on long-form. No gate is attached to either threshold.
- **Vale-inspired:** AIMS rule IDs and advisory severities extend the existing editorial lexicon; no Go runtime or Vale styles are copied. Word choice, hype, filler and engagement bait are signals for contextual review, not mechanical proof of a brand problem.
- **CSpell:** pinned MIT trie reader and British English dictionary, with an AIMS AI/publishing/brand allowlist and the existing UK style mappings. Counts are suspected occurrences, not confirmed errors; proper names, quotations, abbreviated speech and specialist terms require editorial judgement. No raw tokens or new excerpts are persisted.
- **Coverage:** eligible counts mean the eligible items in the retained source, not proof of publication completeness. Missing text, failed optional engines and cap exclusions are explicit. A measure with no eligible evidence is null/unavailable, never zero. Inputs are capped at 600 items, 40,000 characters per item (128,000 per podcast transcript) and 3 million total per profile.
- **Comparison:** retained social baselines must represent consecutive complete calendar months, matching source scope, profile, rules and dictionary. Missing or incompatible baselines show unavailable. Engagement cohorts require at least 12 observed rows of the same platform, format, engagement counters and denominator; disjoint upper/lower thirds are descriptive, not causal. Concentrate recommendations on recurring, manually confirmed findings and future content.

Donor references: [Textstat](https://github.com/textstat/textstat), [Vale](https://github.com/errata-ai/vale), [CSpell](https://github.com/streetsidesoftware/cspell) and its [MIT UK dictionary](https://github.com/streetsidesoftware/cspell-dicts/tree/main/dictionaries/en_GB-MIT). Third-party packages are installed through the existing lockfile with their upstream licences. There are no new credentials, providers, services, schedules or publishing routes.

For the first ordinary monthly audit, verify all four profile sections, source coverage, a deliberately short caption and missing archive inputs. Verify comparison only on the first pair of fully measured social months. Do not replay a production audit just to create a baseline.
