# Rendered content QA

The existing monthly AIMS Content Master audit now samples saved HTML for a blog article, an AI Edge newsletter and a podcast transcript. It selects one recent retained source per surface from the audit's own source reports and runs mobile (390 × 844) and desktop (1024 × 900) viewports. It proof-checks retrieved bytes against the exact digests captured in source discovery. It does not crawl live pages, run the website audit or inspect inboxes. There is no change to SEO/backlinks, website mobile gates, daily QA, publishing, scheduling, model usage or RAMS instructions.

## Measured evidence

- **axe-core (MPL-2.0):** WCAG 2.0 and 2.1 A/AA automated rule counts, incomplete/manual checks, stable rule IDs and affected node counts. This is a scoped automated sample, not a declaration of compliance. A person still checks keyboard paths, focus and screen-reader behaviour where needed.
- **Color Thief quantisation (MIT):** the upstream quantiser with bounded viewport sampling, discarding transparent and near-white samples. It reports sampled colours and comparative RGB distance when an approved baseline is present. A palette is not a judgement of brand fit or contrast compliance.
- **Pixelmatch (ISC) and PNG decoding (MIT):** same-size viewport comparison with a fixed pixel threshold, anti-alias filtering and a 1% review threshold for the same retained input. Date and explicit volatile targets are masked consistently. If content bytes changed, the result is a visual sample difference, never a pass or regression diagnosis.
- **Editorial evidence:** the existing Textstat-style readability, Vale-style rules and British English CSpell checks remain in place. No duplicate editorial engine or package.

Rendering uses a separate sandboxed Chromium context, offline request interception and CSP blocking page scripts, network, frames and forms. It renders stored HTML and inline assets only. For AI Edge, a valid first-party stored PNG hero may be embedded from the existing image bucket. The report records image and external stylesheet coverage; missing assets, missing browser or missing approved reference bytes stay explicit. This is not email-client compatibility assurance. Screenshots, source HTML and node text never enter model inputs or council notes. Only hashes and small deterministic aggregates are sealed in the Content Master checkpoint and reused on finalisation recovery.

## Optional owner-approved baselines

No baseline is approved, populated or refreshed automatically by this implementation. For a known representative, saved local HTML fixture, run on the same Chromium version as the audit:

```sh
node scripts/captureContentQaReference.js blog mobile approved-fixture.html proposed-mobile.png
```

The script creates a new private local PNG and its hashes. Review the screenshot and only then add it to the approved manifest. No accounts, publishing or uploads are performed by the script. With newsletter content that includes an actual inline image during the audit, use the exact same rendered input when capturing a comparable reference.

Store the manifest in the existing private state bucket under `metasystem:content-render-qa/approved-baselines.json`, with schema version `content-render-baselines/v1` and `records`. Each record has `surface`, `viewport`, `revision` (`content-render-qa/v1`), `browser`, `inputSha256`, `pngSha256` and `approvedAt` (canonical UTC ISO with milliseconds set by the authorised operator). Store every approved PNG in that bucket at `content-render-qa/png/<pngSha256>.png`. Only one record for each surface and viewport; older than 100 days, invalid, future, missing or incompatible references are not used as a pass.

If Chromium cannot launch with its sandbox enabled, the audit reports rendering as unavailable and continues. Do not weaken process isolation to fill a report. The first normal monthly Content Master report is the live acceptance check; a fixture run or CI pass is not live evidence.

Upstream sources: [axe-core](https://github.com/dequelabs/axe-core), [Color Thief](https://github.com/lokesh/color-thief), [Color Thief quantiser](https://github.com/lokesh/quantize), [Pixelmatch](https://github.com/mapbox/pixelmatch).
