# HIVE restricted workspace: AIMS capability readback

This route reports the policy baseline; it does not grant a permission or provide a processor. It allows a HIVE backend to distinguish verified disabled status from missing or invalid status without accepting restricted input.

- **Request:** server-to-server `GET /ops/restricted-workspace/capability`, with the existing AIMS suite bearer in the `Authorization` header. Do not send a query, body, identity claims, document data, or other job context. Never forward credentials to the browser.
- **Response:** HTTP 200, `Cache-Control: no-store`, with only:
  ```json
  {"schema":"restricted-workspace/v1","enabled":false,"mode":"off","reason":"processor_unverified"}
  ```
- **Consumer failure rule:** A missing, malformed, unknown-version, unexpected or unhealthy response must be treated as unavailable and disabled. An authenticated 200 means only that AIMS reported this exact inactive baseline. It is not evidence of role, operator identity, processor health, or retention.
- **Scope:** no issuer, submission route, bearer grant, AIMS environment toggle, processor call, storage, job request, routing change, or sensitive audit event exists in this change. AIMS never needs a prompt, original file, decrypted copy, result, or decryption key for policy decisions.
- **Separate future acceptance:** a named owner session with verified authentication, a distinct owner-bound authorization flow (a suite bearer cannot grant it), a verified processor with explicit trust, usage and retention rules, and a fail-closed end-to-end synthetic acceptance test. Production AIMS routing and schedules remain independent of HIVE. Do not submit real files or keys to validate this route.
