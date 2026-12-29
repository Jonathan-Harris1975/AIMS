# AIMS SAGE cutover inventory (staged)

This is a pre-cutover checklist, not evidence of production migration. SAGE owns external ingress and egress, not HIVE. Keep AIMS online. No public origin, callback, DAST, route, token, or provider registration changes before exact replacement receipts and safe rollback.

| Reference | Consumer / route | Required treatment |
| --- | --- | --- |
| `RAMS_BASE_URL`, `RAMS_PRIVATE_MESH` and legacy `RMS_BASE_URL` | Website/content audit dispatch/readiness in `audits/utils/ramsOrigin.js` | Confirm live explicit native mesh selection and no conflicting legacy value; exact authenticated transaction, warm and cold. Avoid a default public fallback after validated RAMS cutover. |
| HIVE `AIMS_HEALTH_URL`, `AIMS_OPERATIONAL_HEALTH_URL`, `AIMS_BASE_URL` | `backend/app/core/config.py` | Live exact overrides must use native AIMS origin; verify each independently, including after HIVE wake; never route production through HIVE. |
| MAST `AIMS_BASE_URL`, `AIMS_PRIVATE_MESH` | `src/service-origins.js`; `scripts/monthlyAuditAcceptance.js` | Verify actual MAST deployment and authenticated private request; manual acceptance may execute work, so inspect without replay. |
| `AUDIT_CALLBACK_BASE_URL` or `APP_URL` | `audits/utils/orchestrator.js`: GitHub workflow callback and analysis URLs | External GitHub runner needs signed authenticated edge callback and analysis paths; preserve exact session/token/replay checks. Do not replace by private host inaccessible to GitHub. |
| `APP_URL`, `COMMS_HUB_PUBLIC_BASE_URL` | `scripts/comms_worker_watch.py`: external GitHub check `/comms-hub/workers/health` | Maintain a narrowly authenticated equivalent check with the same monitoring semantics; remove old direct origin only when verified. |
| `COMMS_HUB_PUBLIC_BASE_URL` | `services/comms-hub/socialService.js`: Zernio meta/video webhook registration, newsletter fallback | Establish edge route and preserve raw signed callback verification; only then reconcile exact provider webhook URLs with no duplicates. |
| Newsletter confirmation proxy | `workers/newsletter-confirm-proxy/worker.js` hardcoded AIMS origin; branded `confirm.jonathan-harris.online` | Preserve existing branded links, method/path allowlist, no token logging, no redirects to arbitrary domains. Proxy should use explicit SAGE service binding rather than directly public Koyeb. |
| `APP_URL` | `services/rss-feed-creator/utils/feedGenerator.js` | Identify public RSS/link host or edge-served static domain; not a backend private hostname. |
| `OPENROUTER_SITE_URL` | Artwork request HTTP-Referer, fallback APP_URL | Use actual public brand metadata; no runtime connectivity dependency. |
| `HEADROOM_BASE_URL` | AIMS production prompt compression | Independent AIMS-owned private companion only; see HEADROOM_PRODUCTION.md. Existing HIVE public endpoint is forbidden at cutover. |

SAGE AIMS_SAGE is staged deny-by-default (its Wrangler configuration declares no routes, previews or workers.dev). Do not assume it provides these external callback routes. Inventory exact live provider registrations, existing edge routes and AIMS-UI bindings before enabling the narrowly necessary route contracts. Test provider callback authenticity/replay, public redirects, link generation, signed-in/out UI, scheduled native callers, private health and direct-origin denial. Keep public-facing DAST on public interfaces and edge API/webhooks; preserve authenticated internal application security checks before removing the obsolete direct AIMS-origin target. Do not disable DAST merely because code is merged.

Rollback: retain exact previous route registration and deployment metadata until migration is accepted; if callbacks or health checks fail, stop cutover and restore last working route under approved change control. Do not reopen direct origins after accepted private migration as an automatic fallback.
