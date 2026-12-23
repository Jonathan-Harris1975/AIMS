# HIVE redacted-analysis private origin (not deployed)

This is a separate, unmounted AIMS HTTP origin factory. It does not start a listener, set any
credential, change the public AIMS router or Tunnel pilot, introduce a Cloudflare plan or binding,
or enable the existing restricted/unredacted workspace. Ordinary model traffic, audits, publishing
and production jobs do not use it. This is not a document vault or a safe place for credentials.

## Private bridge protocol

Use only from the existing HIVE operator-authenticated interactive flow, never a browser-to-AIMS
request. Candidate host: the same-organisation Koyeb private mesh at
http://aims.zeroth-kara.internal:18768, **not** the public app service port or origin. This port
is only a proposed contract and must be validated for private routing, regional co-location,
single-active-process operation and public denial before any rollout. If the mesh cannot supply
these properties, the alternative to review separately is a new scoped Tunnel and Access service
identity. Do not reuse/widen the existing AIMS status-only pilot. Do not ask operators to replace
their HIVE sign-in or add user MFA for this feature.

The future private listener must verify peer ingress and one dedicated server-to-server bearer
of 32–256 URL-safe characters. This is not the broad AIMS suite bearer or the OpenRouter key.
A wrong or unverified caller receives a generic HTTP 404 and no readiness data.

* GET /ops/redacted-analysis/readiness: authenticated HTTP 200 with
  {"schema":"redacted-analysis/v1","enabled":false,"mode":"off","reason":"disabled"}
  or reason "unverified"; exact enabled=true, mode="redacted_only", reason="ready" only
  means the current policy and fixed public endpoint passed preflight.
* POST /ops/redacted-analysis/analyse: UTF-8 JSON exactly
  {"schema":"redacted-analysis/v1","acknowledged":true,"text":"..."}. Maximum 4,096 UTF-8
  text bytes / 8,192 JSON body bytes. No query, filename, attachments, URLs, custom prompts,
  remote fetches or tools. Detected common secret formats are blocked before any provider request,
  but pattern checks are not universal DLP. Operators must explicitly redact all private content.
* Success HTTP 200: {"schema":"redacted-analysis/v1","ok":true,"result":"..."}.
  Result is bounded plain text. No generated links, provider IDs, credentials, raw errors,
  reasoning, token details, or tool calls escape the processor.
* Error: HTTP 400 invalid/secret_detected; 404 undisclosed invalid or unauthorized;
  429 quota_exhausted (including concurrent in-flight); 503 disabled, unverified, or
  processor_unavailable. Body contains only schema, ok:false and the fixed reason.
  Responses are no-store. No automatic retries or fallback.
* Request deadline at most 15 seconds after HTTP headers, with ≤12 seconds waiting for
  inference. Requests with an uncertain outcome stop this local lane pending reconciliation.
  HTTP abort is not evidence that OpenRouter terminated inference. Do not restart or roll over
  solely to clear a stop; reconcile the previous attempt first. First isolated trial uses an
  in-process single flight and a 20-attempt/UTC-day cap as defence in depth. The count resets on
  process restart, so it is not a multi-instance or restart-persistent budget. The exact free
  endpoint and provider request-level caps remain mandatory. No new storage service is used.

## Provider and independent activation gates

Only the explicitly approved OpenRouter free model z-ai/glm-5.3:free and its exact documented
Decart endpoint, tag decart/fp4, are eligible. The existing OpenRouter credential stays in AIMS.
Do not copy it into HIVE, HIVE-UI, browser, Cloudflare Workers or documentation; do not change
a shared production credential or its guardrails in order to force this lane through.

Before each inference the implementation fetches model and ZDR endpoint metadata with no
credentials or user content. The exact candidate must still be uniquely pinned, active,
explicitly zero on prompt/completion and any supplied fee, non-caching, and explicitly
safety_retention:false. Provider matching may include descendants of a tag; reject ambiguous
exact/prefix public candidates. The only inference call sends zero max price on documented
prompt/completion/request/image fields, only/order decart/fp4, allow_fallbacks:false,
data_collection:deny, require_parameters:true, zdr:true, 256 output tokens, no tools, no URLs,
no user identity, no streaming and no alternate model. It accepts only a fixed routing
receipt, reported zero cost, non-BYOK, one attempt, and sanitized output.

OpenRouter [provider routing](https://openrouter.ai/docs/guides/routing/provider-selection)
and [ZDR documentation](https://openrouter.ai/docs/guides/features/zdr) explain that zdr:true
alone can admit Safety Retention endpoints depending on account policy. Public metadata alone
cannot verify the actual account's strict ZDR setting, BYOK setup, prompt/output logging or
Broadcast configuration. The independent release authority must establish and keep fresh:
private ingress, exactly one active process without overlap, ZDR only (no Safety Retention),
OpenRouter shared capacity only (no Decart BYOK/private endpoint), logging off, and Broadcast off.
No authority or verifier is implemented/bound in this PR; static flags or operator assertions do
not replace these checks. Missing/expired/changed evidence cannot be bypassed with a fallback or
toggled upstream settings. A dedicated account scoped guardrail is an option only if it does not
alter existing production routing and is separately approved.

## Offline verification and rollout

The actual standalone HTTP origin is tested on local loopback with fake provider metadata and
inference only. The fake model response confirms the safety contract, not production provider
behaviour or data-retention guarantees. Any activation change needs the exact private route
proof, independently verified account settings, authenticated dummy-only end-to-end check,
fresh before/after zero-cost and retention evidence, and a verified public-origin rejection.
If any prerequisite cannot be proven, the lane stays off. Do not upload real sensitive data.

### Dedicated inference-key preflight (read only)

OpenRouter support confirmed that a Personal inference key can read its own
effective policy via the documented [current key endpoint](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key)
and [filtered model list](https://openrouter.ai/docs/api/api-reference/models/list-models-filtered-by-user-provider-preferences-privacy-settings-and-guardrails).
Run `node scripts/redactedInferencePreflight.js free` or
`node scripts/redactedInferencePreflight.js paid` **only inside the corresponding
secured AIMS environment**. The script reads the mode's dedicated
`AIMS_REDACTED_FREE_PROVIDER_KEY` or `AIMS_REDACTED_PAID_PROVIDER_KEY`, corresponding
`_WORKSPACE_ID`, `_BUDGET_GUARDRAIL_ID`, and `_PROVIDER_KEY_SHA256` (the SHA-256 of
the exact independently identified key). Set these from the owner's verified
inventory, not from a response used to validate itself. Never put the raw key on
a command line, in a screenshot, terminal output, or a shared environment.

The checks require the exact workspace, non-management inference key, unexpired
access, both training controls disabled, ZDR required in every documented model
group, monthly dedicated key cap and named budget within the existing $1 approval,
correct monthly reset, adequate remaining budget and exact eligible model. The
effective budget is checked separately, because the currently limiting policy can
differ from the named monthly assignment. The output contains a fixed status and
reason only; no IDs, cap values, provider response, secret or prompt is printed.
No policy-assignment GET (which can create an assignment), management key, model
request, or configuration write is performed.

The private free origin requires the same readback for readiness and each
request, in addition to the original independently verified release authority and
exact public endpoint checks. The paid supervisor and runtime likewise require
the dedicated inference-key preflight; their signed authority, immutable custody,
exact endpoint and per-attempt gates are unchanged. A green preflight explicitly
does **not** authorize release. Filtered models do not establish provider-level
routing; the key endpoint does not independently prove no Safety Retention,
I/O logging, discount logging, broadcasts, no BYOK or no tool/plugin data sharing.
Verify those separately through the existing independent authority and exact
private ingress tests. Leave both live feature flags disabled until all gates
pass; no route is opened by the CLI.
