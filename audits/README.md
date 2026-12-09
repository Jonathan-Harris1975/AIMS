> **Document status:** Production reference
> **Last reviewed:** 18 August 2026
> **Operational authority:** Current repository README, SECURITY policy and operations guide.

# Audits service

## Status

**Implemented.** This page documents behaviour backed by files in `audits/`.

## Purpose

Owns the unified website audit pipeline (Digital Growth -> SEO/AEO/GEO -> rendered Mobile UX -> 27-seat council -> PDF/HTML/JSON -> cleanup -> RAMS), while also retaining standalone source-audit routes, the local on-brand audit and monthly Zernio social-performance reporting.

## Routes

- `GET /audits/website/health`
- `POST /audits/website/run`
- `GET /audits/website/jobs/:sessionId`
- `POST /audits/website/jobs/:sessionId/finalise/retry`
- `POST /audits/website/jobs/:sessionId/rams/retry`
- `GET /audits/mobile-ux/health`
- `POST /audits/mobile-ux/run`
- `POST /audits/mobile-ux/callback` with audit callback token
- `GET /audits/mobile-ux/jobs/:sessionId`
- `GET /audits/seo-aeo-geo/health`
- `POST /audits/seo-aeo-geo/run`
- `POST /audits/seo-aeo-geo/analysis` with audit callback token
- `GET /audits/seo-aeo-geo/analysis/:sessionId` with audit callback token
- `POST /audits/seo-aeo-geo/callback` with audit callback token
- `GET /audits/seo-aeo-geo/jobs/:sessionId`
- `GET /audits/on-brand/health`
- `POST /audits/on-brand/run`
- `GET /audits/social-performance/health`
- `POST /audits/social-performance/run`

## Main files

- `audits/index.js` mounts audit routers.
- `audits/routes/mobileUx.js`, `seoAeoGeo.js`, `onBrand.js`, `socialPerformance.js` define route behaviour.
- `audits/utils/orchestrator.js` dispatches GitHub workflows and tracks jobs.
- `config/website-audit-policy.json` is the machine-readable website audit governance contract; `audits/utils/websiteAuditPolicy.js` exposes it to the three source audits and final council.
- `audits/utils/githubDispatch.js` calls GitHub workflow dispatch and verifies workflow runs.
- `audits/utils/publishAuditArtifacts.js` writes audit request/latest/report objects to R2.
- `audits/utils/seoAeoGeoAnalysis.js` performs forensic AI analysis.
- `audits/utils/onBrandAudit.js` and `onBrandEvidence.js` collect and report on-brand evidence.
- `audits/utils/zernioSocialPerformance.js` collects Zernio analytics and writes monthly social-performance JSON/HTML reports to the R2 audits bucket.
- `audits/utils/callbackAuth.js` protects callback/analysis endpoints.

## Workflow

- Run routes validate request bodies using shared Zod schemas.
- Mobile UX dispatches `mobile-ux-hard-gate.yml`.
- SEO/AEO/GEO dispatches `seo-aeo-geo-forensic.yml`.
- Callbacks and analysis URLs are built from `AUDIT_CALLBACK_BASE_URL` or `APP_URL`.
- Callbacks require bearer token or `x-audit-callback-token`.
- Completed audit artefacts remain private in the `audits` R2 bucket and are referenced as `r2://audits/...`; AIMS reads them with authenticated R2 access.
- On-brand audits run inside this application and publish JSON/HTML outputs unless dry-run mode is used.
- Social-performance reports are analysis-only. They do not post content and set `ramsPolicy.shouldTriggerRams=false` in report outputs.

### Website audit scope and evidence policy

- The main website audit deliberately excludes `/blog` and `/transcripts`. Both families are stored/governed in R2 and are audited by their dedicated pipelines; their exclusion is **not** a website coverage defect.
- `/podcast` is part of the main website audit and must be covered by Digital Growth, SEO/AEO/GEO and rendered Mobile UX evidence.
- The policy target is **8.5/10** per scored area. This is an acceptance target, never a score floor; AIMS must not inflate weak or unverified evidence to meet it.
- Live findings must not be blended with repository-readiness findings until the production `/release.json` SHA is verified against the audited source revision. Mismatched states remain separate.
- Accessibility governance uses WCAG 2.2 AA as the compliance baseline, including the 24 CSS px Target Size (Minimum) rule and its exceptions. A 44 CSS px target remains the preferred usability target for important controls.
- Core Web Vitals are judged from field evidence where supplied: LCP <= 2.5 s, INP <= 200 ms and CLS <= 0.1 at the 75th percentile. Lighthouse/lab results are diagnostic, not field proof.
- Visual-system evidence must cover card/page surface separation, text/button contrast, component radii, spacing/padding by template family, branded heroes, floating-menu lifecycle, embedded-form/player clipping and typography consistency.
- AI/search governance does not treat `llms.txt` or special AI markup as Google ranking requirements. `llms.txt` is optional supporting discovery infrastructure; structured data must match visible content and FAQ schema is expected only where a visible FAQ/Q&A exists.
- Governed Jotform/Elfsight contracts, link/conversion routes, Search Console evidence (including Generative AI reporting when available), security headers/mixed content and third-party embed/script posture may be supplied as structured audit callback evidence. Missing evidence leaves the corresponding score unscored rather than guessed.
- Security/platform evidence covers HTTPS, mixed content, CSP, HSTS, Referrer-Policy, Permissions-Policy, third-party scripts, iframe permissions and form/privacy surfaces.

## Environment variables

- `AUDIT_CALLBACK_TOKEN` or `AI_SUITE_AUDIT_CALLBACK_TOKEN`
- `AUDIT_CALLBACK_BASE_URL` or `APP_URL`
- `AUDIT_WEBSITE_REPO_OWNER`, `AUDIT_WEBSITE_REPO_NAME`, `AUDIT_WEBSITE_REPO_REF`
- `GITHUB_TOKEN_WEBSITE_AUDITS`
- `R2_BUCKET_AUDITS` (private; `R2_PUBLIC_BASE_URL_AUDITS` stays blank)
- `WEBSITE_AUDIT_RUN_REUSE_ACTIVE_MS`, `AUDIT_ARTEFACT_READ_ATTEMPTS`, `AUDIT_ARTEFACT_READ_TIMEOUT_MS`
- `AUDIT_ARTEFACT_READY_TIMEOUT_MS`, `AUDIT_ARTEFACT_READY_POLL_MS`, `WEBSITE_AUDIT_FINALISATION_STALE_MS`
- Shared R2 credentials and `R2_BUCKET_META_SYSTEM` for durable state
- `AI_MODEL_AUDIT`, `AUDIT_AI_*`, `ON_BRAND_AUDIT_*`
- `ZERNIO_META_API_KEY`, `ZERNIO_VIDEO_API_KEY`
- Optional Zernio settings: `ZERNIO_META_PLATFORMS`, `ZERNIO_VIDEO_PLATFORMS`, `ZERNIO_API_BASE_URL`, `ZERNIO_ANALYTICS_SOURCE`, `ZERNIO_ANALYTICS_PAGE_SIZE`, `ZERNIO_ANALYTICS_MAX_PAGES`, `ZERNIO_ANALYTICS_TIMEOUT_MS`
- Optional shorts thumbnail audit: `ZERNIO_THUMBNAIL_AUDIT_ENABLED=true`, `ZERNIO_THUMBNAIL_AUDIT_MAX_POSTS`, `ZERNIO_THUMBNAIL_AUDIT_REQUIRE_PLAYWRIGHT`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`

## External integrations

- GitHub Actions API
- OpenRouter through shared AI service
- Cloudflare R2 audits bucket
- Zernio API for on-brand evidence when enabled
- Zernio Analytics API for monthly social-performance evidence

## Storage

- Audit requests: `<reportPrefix>/request.json`.
- Latest pointers: `audits/<auditType>/latest.json`.

- Unified website report set: `audits/website/YYYY-MM/<pipeline-session>/website-audit.pdf`, `website-audit.html`, and `website-audit.json`. These are the only permanent website-audit artefacts. AIMS passes the exact JSON key to RAMS after verified temporary cleanup.
- Brand-social council reports: `audits/brand-social-council/<timestamp>-<sessionId>/report.html`, `report.json`, `summary.json`, `coverage.json`, and `repository-issue-appendix.json`; latest pointer: `audits/brand-social-council/latest.json`. RAMS may read this as the on-brand master report, but it remains future-guidance/manual-review only unless deterministic file-level evidence is later published.
- Zernio reports: `audits/social-performance/<timestamp>-<sessionId>/report.html`, `report.json`, and `summary.json`. If thumbnail auditing is enabled, `thumbnail-audit.json` is also written beside the report.
- Analysis/report artefacts are written under the audit report prefix in the R2 audits bucket.
- Job state uses shared durable state when configured.

## Tests

- `test/audit-analysis-route.test.js`
- `test/audit-callback-auth.test.js`
- `test/audit-forensic-analysis-shape.test.js`
- `test/mobile-ux-audit-service.test.js`
- `test/website-audit-policy.test.js`
- `test/website-audit-pipeline.test.js`
- `test/on-brand-audit.test.js`

## Common troubleshooting

- 401 on callback: token mismatch or missing token env.
- Dispatch failure: check GitHub token, repo owner/name, workflow ID and ref.
- Analysis not visible: check job status endpoint and R2 audit artefacts.
- Final report stuck or produced before retained source JSON became readable: call `POST /audits/website/jobs/:sessionId/finalise/retry`. Stale in-progress finalisation is also re-queued when the job is read after `WEBSITE_AUDIT_FINALISATION_STALE_MS`.
- Empty Zernio report: confirm both Zernio accounts are connected, API keys are set, and the report date range contains platform posts/analytics.
- Artefact rejected: reference is outside the private `audits` R2 bucket.

## Connections to other services

Uses shared job store, shared request schemas, shared OpenRouter AI service, shared R2 client and Zernio/RSS/transcript evidence sources for on-brand audits.

### Brand & Social Media Performance Council

Routes:

- `GET /audits/brand-social-council/health`
- `POST /audits/brand-social-council/run`

The council combines the latest on-brand and Zernio social-performance reports into one RAMS-readable master report. It adds Brand Editor, Social Performance Analyst, Hook Analyst, Thumbnail & Visual Packaging Expert, Repurposing Lead, Comments & Replies Auditor, Cross-Platform Coherence Lead, Podcast & Transcript Lead, Commercial Lead, and Automation Safety Lead decisions.

Set `BRAND_SOCIAL_COUNCIL_RUN_AFTER_SOCIAL=true` to run it automatically after the monthly social-performance report. Leave false to run it as a separate monthly service.
### Unified Website Audit Council and RAMS handoff

The former standalone SEO/AEO/GEO and Mobile UX councils are retired. Their evidence now feeds the single 27-seat website council inside `websiteAuditCouncil.js`. The source audit callbacks only resume the AIMS parent pipeline; they do not launch separate councils.

The retained website report set is exactly PDF, HTML and JSON. AIMS dispatches RAMS pipeline `website` with the exact final JSON R2 key, waits for RAMS acceptance, and only then verifies and deletes the temporary evidence prefix.

The final report also carries the compact website policy and a `targetAssessment` block so RAMS and humans can see which areas meet the 8.5 target, which are below target and which remain unscored because required evidence was not supplied.


### Unified Content Editorial Audit and RAMS handoff

`POST /audits/content-master/run` consolidates the latest AIMS-owned on-brand, Zernio/social-performance, newsletter, podcast-episode, podcast-transcript and brand-social evidence into one 42-seat editorial council. The board covers overall content quality, Zernio social, Blotato shorts, ebook conversion, dynamic/static hashtags, weekly blog, blog social, podcast transcript engagement, podcast keywords and AI Edge newsletter quality.

The permanent output contract is exactly `content-audit.pdf`, `content-audit.html` and `content-audit.json` under `audits/content-master/YYYY-MM/<session>/`, plus the standard `audits/content-master/latest.json` pointer. The JSON uses remediation contract `rams-content/v1` and a five-total-attempt targeted-repair policy. RAMS dispatch uses `CONTENT_AUDIT_TRIGGER_RAMS=true` and hands the exact final JSON key to RAMS `POST /rebuild/content/run` with retry and idempotency protection.

### Monthly audit recovery and economy synthesis (14 November 2026)

The 13 November content audit retained all six source reports but its final model
request failed with OpenRouter `402 / in_flight_budget_exhausted`. The previous
pipeline also wrote timestamp-style report keys which did not satisfy the RAMS
content handoff validator's month/session path contract.

Monthly Content Master now refreshes 31 days of on-brand/podcast evidence, reads
actual newsletter plaintext alongside QA/delivery counts, and inspects owned R2
blog HTML modified in the monthly window. R2 modification time is disclosed as a
scan proxy, not asserted to be the publication date. Unreadable objects and absent
content remain explicit limitations. Text review does not prove audio quality,
rendered image quality or video pacing; those require their respective evidence.

Content Master, the monthly on-brand source and the website final council split
evidence into sequential 24,000-character free-model reviews before economy paid
synthesis. Default models verified against OpenRouter's catalogue on 14 November:

- `AUDIT_FREE_PRIMARY_MODEL`: `google/gemma-4-31b-it:free`.
- `AUDIT_FREE_BACKUP_MODEL`: `nvidia/nemotron-3.5-super-vl:free`.
- `AUDIT_PAID_FINAL_MODEL`: `google/gemini-2.5-flash-lite`.

The dedicated free route refuses paid slugs. The final route contains only the
economy provider and cannot escalate to premium writers. These defaults establish
a candidate routing policy; live editorial output still needs acceptance review.
Free capacity/invalid-output failures pass the exact original fragment to the paid
final step rather than discard evidence. All requests retain shared Headroom,
credential resolution, usage logging and model exclusions. Website Digital Growth and SEO forensic source analyses also use free evidence
reviews followed by economy paid synthesis, including schema repair. Their paid
output reservations are capped at 10,000 tokens.

Content reports require all nine lane sections, all 36 substantive specialist
notes and actionable issue rows with an owner, exact remediation, acceptance and
verification. Observed source finding IDs and exact files must support executable
code fixes; unsupported paths are downgraded to manual review. PDF/HTML include
the implementation evidence and verification details present in JSON.

Final content artefacts use `audits/content-master/YYYY-MM/<session>/`. Incomplete
synthesis is retained for diagnosis, returns `ok:false`, becomes a failed async
job for MAST and cannot dispatch RAMS. A stored source report is availability
proof; its nested coverage/limitations remain visible in the master report.

### Website audit shared-capacity recovery

All `auditFinalReport` requests now share a process-local queue. This serialises
paid audit synthesis without restricting Headroom or unrelated content routes.
A `402` explicitly identifying `in_flight_budget_exhausted` waits for the supplied
Retry-After (up to 120 seconds; 120 seconds if absent), then retries once on the
same economy route. A real credit shortage is not retried. A second temporary
refusal propagates to the existing controlled-failure/report handling.

This reduces concurrent audit reservations within one AIMS process. It cannot
reserve account capacity against other repositories or replicas. Website reports
still require all source-stage evidence before RAMS dispatch; temporary source
evidence is retained when required evidence is incomplete or handoff fails.


## Monthly website issue #170 acceptance register (November 2026)

The first-Friday unified Website audit refreshes [GitHub issue #170](https://github.com/Jonathan-Harris1975/jonathan-harris-website/issues/170) at finalisation and compares its live Markdown checklist with the versioned 11-requirement `config/website-audit-policy.json` acceptance contract: nine non-KDP checklist requirements, seasonal/event visual coverage and automatically refreshed weekly R2 blog sitemap coverage. KDP publication, formats, pricing, sales, orders and revenue are outside the Website audit; only website-owned ebook navigation and CTA/link integrity remain in scope. Authoritative source scores retain their declared scales, and missing or contradictory evidence cannot justify an executable remediation.

Every retained Website JSON, HTML and PDF report includes a deterministic acceptance matrix. Each requirement reports `passed`, `failed` or `not_verified`, its responsible audit, testable definition of done and evidence or limitation. The issue's checked boxes do **not** count as verification. A changed or newly added GitHub checklist entry becomes an unmapped requirement that must be reviewed, and GitHub API unavailability creates an explicit synchronisation blocker.

The sitemap requirement is checked independently against the production R2 blog manifest and the production `/sitemap.xml` runtime on every monthly audit. A future weekly publication is caught without a Pages redeployment. For other requirements, only an explicit deterministic child-stage attestation containing the exact source revision, timestamp and retained private R2 artefact may produce `passed`. The separate blog/transcript pipelines remain responsible for their R2 content and must provide independent evidence; exclusion from the three static website stages cannot be mistaken for completed acceptance.

Non-passing entries are added to `council.masterIssueLedger` as `manual_review` with no inferred source paths and forwarded to RAMS in the normal exact-key handoff. The monthly audit may be **complete as an audit execution** while `issue170Coverage.acceptanceComplete` is false. Site-wide 10/10 and target attainment are blocked until all requirements are evidenced, and the existing trusted admission, deployment, accessibility, manual review, and field performance protections still apply.

The acceptance register and probes are implemented in `audits/utils/websiteIssue170Coverage.js`, tested in `test/website-issue-170-coverage.test.js` and included in the Website council report renderer.


### Production council governance

`config/audit-councils.json` is the versioned register for the 27 website, 42 content editorial and 13 brand/social seats. The repository QA council has a separate charter in
`.council/council.md`. The register defines each seat's remit, evidence, applicability, authority, remediation permissions and escalation. In scoped reports, `unverified`
means evidence is missing or inadequate. `not_applicable` requires positive scope evidence for a conditional seat.

Website and content synthesis use the existing free evidence route and economy final route. Exact seat identities, substantive unique notes and evidence references are
validated before acceptance. One additional bounded review on the existing free evidence route independently challenges each proposed synthesis. An unsupported or
unavailable verdict holds the handoff. Only repairs supported by original findings, exact paths, an allowed fix class, deterministic acceptance and independent approval
are eligible for RAMS. Other findings require human review or remain guidance. The existing RAMS status reconciliation checks the exact run, merge and regression
and production evidence before the audit is marked complete.

The brand/social report uses the shared brand principles and 13 roles. Its publishing audit reads retained private MAST and AIMS receipts and reconciles the target
day in Europe/London. Friday advance work and weekly-series parts retain their original publication dates. The report lists creation or render, exact-platform scheduling
and matched independent publication evidence. HTTP 202, duplicate flags and exhausted retention cannot substantiate publishing. The audit labels current-config
projections and incomplete historical coverage. Brand/social findings remain guidance or manual review.
