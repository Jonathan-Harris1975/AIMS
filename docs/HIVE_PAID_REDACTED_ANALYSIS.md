# Optional paid redacted analysis: dormant AIMS core

The processor requires an explicit, independently verified [immutable quota custody adapter](HIVE_PAID_IMMUTABLE_CUSTODY.md). No shared R2 adapter or mutable production token budget exists.

This is separate from the free redacted origin and from the unredacted restricted-workspace status. It is **not deployed or mounted**, and has no environment switch, feature-flag plumbing, automatic provider fallback, or clock/schedule job. It does not route any production publishing, intake or automation through HIVE. The authenticated operator must explicitly select paid ZDR analysis for each request. No files, images, URLs, tool calls, prompts/history/results in storage, or detected credentials are allowed. The 4,096-byte UTF-8 plain-text and acknowledgement constraints match the free boundary; only the new explicit `mode: "paid_zdr"` distinguishes the paid request. No endpoint is registered for this mode in this change.

## Spending ceiling

- The fixed workspace is `hive-redacted-analysis`. Use only the dedicated workspace key mapping and existing prepaid OpenRouter credits; no BYOK, private endpoint, fallback, top-up, card, or retry. OpenRouter workspace/key budgets can complement this control but cannot replace it. No key or workspace setting is created or changed here.
- The only allowed provider is Amazon Bedrock `amazon-bedrock/eu-west-1` for OpenRouter `openai/gpt-oss-120b`. The public endpoints and ZDR catalog must both independently confirm the exact active endpoint, explicit false safety retention in ZDR, false implicit caching, no service tier or native tools, the known pricing shape, and no variant/prefix ambiguity. No discount is relied on. The provider request includes price ceilings of $0.18/million prompt and $0.70/million completion tokens and zero request/image charges.
- The OpenRouter endpoint publishes a 131,072-token context and 117,964-token completion limit. AWS's public card lists a lower 16K output limit; this guard reserves against the larger published count, inclusive of the full completion, without assuming any text-to-token conversion, adaptation overhead, or reasoning discount. The actual text-only request asks for at most 256 completion tokens. A result reporting more than that is unexpected and blocks future calls.
- AIMS reserves `131072 × 180 + 117964 × 700 = 106167760` **integer USD nanodollars** ($0.10616776) in the immutable store before any paid POST. At most nine slots (total $0.95550984 reserved) fit in an authority-issued finite grant, inclusive of failed and uncertain attempts. A grant is never replenished or rolled over automatically. For monthly safety a later grant requires a distinct authorization and independently verified non-overlap with earlier usage; no grant issuance is implemented in this change.
- The official completion metadata selects provider/model but does not expose the Bedrock region; the region restriction is made **before** dispatch through the exact provider slug and revalidated public endpoint catalog. An unverifiable terminal receipt never advances the grant.

## Release barriers

Do not mount this core until the private HIVE-to-AIMS route and intended solo-operator entry point are verified, including existing sign-in, explicit paid choice and independent server-side request authorization. The private authority callback must validate signed, fresh evidence for the deployed dedicated key/workspace, assigned ZDR guardrail, no policy overrides/paid add-ons, disabled logging and Broadcast, prepaid/no auto top-up, and protected ledger continuity. Never source those assertions from request headers, unchecked flags, or UI toggles. This change does not provide that authority or an identity/configuration bootstrap.

The immutable authority and dedicated bucket controls are described in the [custody runbook](HIVE_PAID_IMMUTABLE_CUSTODY.md). They are required; a signed or restored pointer alone does not prove a paid slot is unused. No bucket, prefix lock, custody credential, or grant is provisioned here.

Before release: run independent paid-path acceptance against the production-shaped private route and synthetic redacted text only, after separately verifying account controls and ledger custody. Confirm the provider completion receipt exposes trustworthy settlement fields; a missing or unproven receipt must not advance quota. Never route free failures into this path.

Primary references: [OpenRouter provider selection and maximum prices](https://openrouter.ai/docs/guides/routing/provider-selection), [OpenRouter ZDR and Safety Retention](https://openrouter.ai/docs/guides/features/zdr), [OpenRouter end-point model metadata](https://openrouter.ai/api/v1/models/openai/gpt-oss-120b/endpoints), [OpenRouter ZDR eligibility metadata](https://openrouter.ai/api/v1/endpoints/zdr), [AWS GPT-OSS model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-oss-120b.html), [R2 conditional operation semantics](https://developers.cloudflare.com/r2/api/s3/conditional-operations/), [R2 strong consistency](https://developers.cloudflare.com/r2/reference/consistency/).

The deployed paid runtime requires the supplemental
[dedicated inference-key preflight](HIVE_REDACTED_ANALYSIS_ORIGIN.md#dedicated-inference-key-preflight-read-only)
at launch and per request. The named budget and dedicated key fingerprint must
be independently configured. This is not a replacement for the signed HIVE
authority, exact paid model/provider, privacy settings or immutable custody.
