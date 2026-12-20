# AIMS private mesh acceptance probe (no inference)

The AIMS public listener and routes are unchanged. With explicit operator
configuration only, the same container can open a second listener on the exact
verified RFC1918 IPv4 interface at port 18768. This listener is **probe only**:
it imports no model code, accepts no request body, and cannot run analysis or
notify a provider. The HIVE text API and the AIMS analysis origin are separate;
this change does not wire them together. A 204 is a transport checkpoint, not
a production sign-off.

## Before a controlled deployment

1. Verify both exact running releases, Organisation and runtime `KOYEB_REGION`
   independently in Koyeb. A broad deployment selector such as “Europe” is not
   proof of the running region. Compare runtime service and Organisation IDs
   and the AIMS Git SHA to approved values; the probe fails closed on drift.
2. Independently verify that a TCP port with **Public off** and no public route,
   ingress proxy or custom domain reaches only the verified mesh endpoint.
   Do not rely on an app-level `Host` header or the runtime TCP protocol alone
   to prove that a port is private. Preserve the existing public port and health
   checks. See [exposing a Koyeb service](https://www.koyeb.com/docs/build-and-deploy/exposing-your-service)
   and [service mesh and discovery](https://www.koyeb.com/docs/reference/service-mesh-and-discovery).
3. Verify the actual AIMS listening interface and the socket peer from the
   exact HIVE instance using supervised private infrastructure evidence. This
   probe has no trust-on-first-use, DNS discovery of peer addresses, wildcard
   binds or forwarded-header fallback. The configured values are temporary,
   scoped to the verified pair of instances, and are not permanent service
   identities. Do not interpret load balancer/NAT/shared peer addresses as
   a verified HIVE identity. If distinct peers or stable isolation cannot be
   established, leave this off until a private workload identity is available.
4. Provision a fresh temporary URL-safe probe secret (32 random bytes or more)
   to those instances through approved secret storage only. Do not use a HIVE
   admin, AIMS suite, analysis-scope or OpenRouter credential. Set only the
   probe-specific configuration shown in `env.template`. Do not copy a secret
   into a command line, browser, public health check, log or status message.

## Evidence and rollback

From the verified HIVE workload, issue exactly one `GET` to
`http://aims.zeroth-kara.internal:18768/ops/redacted-analysis/mesh-probe`
with the dedicated server-held Bearer credential. Send no query, body,
redirect, fallback, proxy or caller-supplied headers. The expected receipt is
a 204 with no body and `Cache-Control: no-store`; the endpoint does not reveal
addresses, identity, release data or credentials. Without authorization, expect
404. Separately verify the exact public AIMS endpoint has no such route; never
send the temporary bearer over a public path. `/readiness` and `/analyse` on
the probe port must remain unavailable. Record only the receipt status,
independently verified IDs, timestamp and a rollback/probe expiry, not the key.

After the checkpoint, disable this listener, remove its reserved port mapping,
and revoke the temporary bearer. A restart, region/release change, replacement
peer or uncertainty invalidates the proof; do not promote automatically.
