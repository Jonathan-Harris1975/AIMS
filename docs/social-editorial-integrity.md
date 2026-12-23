# Social editorial integrity

AIMS shares editorial guidance across Zernio generation/repair and Blotato script generation. It requires concrete editorial contribution and evidence, avoids fabricated personal experience and distinguishes synthetic illustrations from documentary evidence.

- Blotato generated video always uses the native TikTok and YouTube disclosure booleans. A false legacy TikTok configuration is ignored and logged. Facebook and Instagram captions state the synthetic media origin; caption text is not proof of a native platform label.
- Zernio adds an idempotent caption disclosure when the artwork path records `imageStatus: generated`. Existing covers, externally supplied images and RSS image URLs are not assumed to have known provenance. Keep original credentials; do not strip metadata. Review native disclosure support and recommendation status in the destination platforms; caption disclosure alone may not satisfy native labelling requirements.
- Zernio compares recent queued/published copy for the same target account using three-word phrase overlap. This is an advisory and QA event, not an AI detector, semantic-equivalence decision or publication receipt. The existing exact duplicate and schedule reconciliation controls are unchanged.
- No scheduling, account selection, or paid model changes are introduced. No platform reach improvement is guaranteed; measure recommendation status, audience feedback and publishing receipts after release.

Run `node --test test/social-editorial.test.js`, then the normal repository verification and production smoke checks before release.
