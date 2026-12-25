# Social editorial integrity

AIMS shares editorial guidance across Zernio generation/repair and Blotato script generation. It requires concrete editorial contribution and evidence, avoids fabricated personal experience and distinguishes synthetic illustrations from documentary evidence.

- Blotato generated video always uses the native TikTok and YouTube disclosure booleans. A false legacy TikTok configuration is ignored and logged. Facebook and Instagram captions state the synthetic media origin; caption text is not proof of a native platform label.
- Zernio adds an idempotent caption disclosure when the artwork path records `imageStatus: generated`. Existing covers, externally supplied images and RSS image URLs are not assumed to have known provenance. Keep original credentials; do not strip metadata. Review native disclosure support and recommendation status in the destination platforms; caption disclosure alone may not satisfy native labelling requirements.
- Zernio compares recent queued/published copy for the same target account using three-word phrase overlap. This is an advisory and QA event, not an AI detector, semantic-equivalence decision or publication receipt. The existing exact duplicate and schedule reconciliation controls are unchanged.
- No scheduling, account selection, or paid model changes are introduced. No platform reach improvement is guaranteed; measure recommendation status, audience feedback and publishing receipts after release.

Run `node --test test/social-editorial.test.js`, then the normal repository verification and production smoke checks before release.

## Professionalisation extension

- Native Instagram and Pinterest AI-media flags use Zernio's documented per-platform options when the asset is positively known to be generated. The destination's native label is not assumed from a request; external Instagram labels are sampled in the existing monthly audit when the provider returns them. Recommendation eligibility is not reported by that metric.
- Monday verified quotations use fresh, locally rendered branded quote cards with layout checks; if rendering fails, the normal freshly generated and QA-approved illustration path remains. Deterministic quiz cards are classified separately from generated images. Neither path uses stale visual fallbacks.
- Instagram can foreground a standalone approved practical paragraph on suitable daily lanes; Facebook retains the full argument. No quote, quiz, promotional or RSS copy is rearranged. Explicit multi-profile cross-posts use reviewed canonical copy rather than synonym shuffling. Blotato prompts specify distinct platform editorial purposes.
- The existing private monthly social-performance audit supplies bounded, fresh, complete numeric audience associations to both creation pipelines as advisory opening-style guidance. Missing, partial or old evidence leaves the usual prompt unchanged; no schedules, costs, source facts or policy thresholds are automatically adjusted by performance.
- Provider documentation: https://docs.zernio.com/platforms/instagram and https://docs.zernio.com/guides/platform-settings. Native Facebook/Blotato Meta label support must be confirmed by the provider or destination; the caption remains accurate but is not proof of native disclosure.

## Daily release versus editorial quality

The daily publishing decision must distinguish a material release defect from
editorial improvement. Source and claim accuracy, understandable and correctly
timed captions, technical usability, materially misleading or unrelated artwork,
unsafe visible text, disclosure, identity, duplicate prevention and publication
receipts remain required. Relevant, truthful illustration of a software subject
does not have to prove every abstract detail of an article in a photograph.
Ordinary lighting, a quiet composition, or a less striking hook are advisory
where the asset is otherwise suitable. Retain the original scores and defects for
the existing monthly review rather than treating advisory acceptance as a higher
quality score.

On 25 December, both failed Friday Blotato renders had technically valid files,
100% narration similarity and readable captions; their sampled synchronisation
scores were 13% and 50%. Several samples classified as unaligned nevertheless
contained every caption word within the reported spoken phrase. This is evidence
of an ambiguous review, not proof that the original media was synchronised.
Artwork rejections also showed persistently low topical relevance across both
providers, especially invented physical equipment for invisible software
decisions. Improve the creation briefs and validate the delivery evidence instead
of reducing every threshold or replaying an existing rejected upload. No change
to model spending, publication times, account targeting, provenance or duplicate
protection is justified by these observations.
