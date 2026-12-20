# Paid HIVE redacted route: production activation checklist

`makePaidPrivateOrigin` provides the AIMS server for the fixed `POST
/ops/redacted-analysis/paid/analyse` contract. It does not listen on its own and
is not registered on the AIMS public listener. It is not the no-content mesh
probe or the free route. There is no free-to-paid fallback and no configuration
switch in this change that makes a provider request possible in production.

Use a dedicated scoped relay secret, a trusted mesh socket attestation and
canonical UTF-8 JSON with a declared length. The body is limited to 8,192 bytes
and the text to 4,096 bytes; paid mode must be chosen explicitly. The AIMS
processor checks redaction policy and independently verified provider and ledger
authority before dispatch. Invalid origin/credentials are indistinguishable from
an unknown route. Responses are no-store, and there is no request/reply logging.
The client must not retry ambiguous calls or send production publishing traffic,
credentials, files, URLs or unredacted material through the route.

## Release order

1. Verify the dedicated private port with the no-content probe, including its
   deny cases, from the exact HIVE and AIMS releases. Existing mesh connectivity
   on the ordinary application port is not proof for the separate route. A
   changed deployment or instance invalidates any address-bound probe.
2. Establish independent live authority over the exact paid-only OpenRouter
   workspace, key and provider; then verify the private, isolated R2 bucket,
   prefix lock, single writer, current quota headroom and a finite nonoverlapping
   grant. See [immutable custody](HIVE_PAID_IMMUTABLE_CUSTODY.md). A successful
   bucket creation or a provider's dashboard spending threshold is insufficient.
3. Connect the authenticated HIVE operator's explicit paid selection to this
   endpoint with a distinct server-held relay credential. Keep free/default
   chat separate and leave the native production routing untouched. Supply both
   live authority adapters and verify they fail closed on missing, expired,
   revoked or rolled-back state. Do not wire either to a constant or user input.
4. Run the real operator path with synthetic text only. Require one bounded
   provider receipt, independent settlement read-back, attempted duplicate/no
   further dispatch when quota is exhausted, and no request/reply retention.
   Stop on any uncertainty; disable the isolated route first on rollback.

The loopback tests exercise the exact HTTP handler and real processor with
synthetic inputs and mocked account/provider/storage operations. They do not
prove live service identity, billing, lock custody or privacy settings.

## Runtime dependency boundary

`makeVerifiedPaidRuntimeOrigin` assembles the scoped R2 transport and the
verification side of the independent authority, but leaves binding to the
supervisor. The R2 account endpoint, bucket, object keys, supported methods and
create-only preconditions are fixed by the one admitted grant. The SDK is
configured for a single attempt with no regional redirects. Pass an explicitly
bucket-scoped S3 credential; do not pass a restore or control-plane credential.

The separately operated authority must return a canonical compact JSON
`hive-paid-online-attestation/v1` payload and detached Ed25519 signature as
unpadded base64url strings `payload` and `signature`. The payload includes
`schema`, `purpose` (`release` or `custody`), the fresh `challenge`, exact
`binding`, exact `grant`, and the corresponding existing `evidence` object.
The binding covers the workspace, a digest of the inference credential, R2
access identity and both exact releases/deployments. Use each service’s
platform-provided `KOYEB_REGIONAL_DEPLOYMENT_ID` for deployment binding,
not its service ID or the top-level deployment shown in the dashboard.
AIMS rejects a missing or changed regional ID even if the commit is unchanged.
The binding contains no secrets or operator data. Evidence must be obtained after receipt of the challenge,
signed with the independent key, and received within ten seconds. The adapter
separately validates the paid or custody evidence before authorizing a write.
It never issues or signs a grant or makes an unsigned settings switch into
a lease. Never copy the signing key or admin credentials into AIMS.

The AIMS supervisor is default-off at boot. To use it, provide the verified
Frankfurt service/release and socket identities, dedicated R2 grant and tokens,
and the independent Ed25519 public key. The lease client makes a single bounded
request to the verified private IPv4 address for
`hive.liable-loreen.internal:18769`, with the fixed
`/ops/redacted-analysis/paid/lease` path and a separate secret. It accepts only
a signed current attestation, does not route to the HIVE public port, and never
sends operator text. The public AIMS service does not mount the analysis route.
The supervisor cannot be enabled alongside the diagnostic listener.

Use Koyeb ports 18768 and 18769 with Public disabled and no route or domain
mapped to either. First perform the no-content mesh probe and verify current
peer identity and encrypted mesh. Deployment must not advance when addresses,
release, region or independently attested policies differ. Keep the UI and HIVE
paid switches off until the authority is reachable, its signer and credentials
are managed separately, and a live synthetic acceptance run is authorised.
This repository contains the AIMS lease client, not the HIVE-side live signer.
