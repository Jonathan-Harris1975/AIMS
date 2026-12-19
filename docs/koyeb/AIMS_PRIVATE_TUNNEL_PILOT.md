# AIMS private tunnel pilot

The connector is disabled unless both the pilot enable setting and its tunnel
credential are present at runtime. The secret belongs in Koyeb secret storage,
not in shell arguments, images, logs, repository files or public dashboards.
Ordinary AIMS routes and production health checks do not depend on this pilot.

## Activation order

1. Roll out the reviewed image with the pilot still disabled. Confirm ordinary
   production health and webhook routing before staging anything else.
2. Keep the tunnel's catch-all 404 and no DNS. Set up a separate self-hosted
   Cloudflare Access app with an explicit owner-only identity policy, no bypass,
   and a distinct hostname. Verify no existing DNS or matching broader Access
   configuration would interfere.
3. Set the tunnel hostname, exact status path and loopback origin only:
   http://127.0.0.1:18765/status. Require Access JWT validation in cloudflared
   using the team's name and the exact application's audience; end the ingress
   rules with the catch-all 404. Do not configure a network route.
4. Use the scoped tunnel credential and enable the pilot on the existing AIMS
   service. Verify the connector is healthy before adding the single proxied DNS
   record. Verify anonymous requests reach no data, the owner succeeds after
   Access login, alternate paths and mutations do not work, and normal service
   health is unchanged. Only the process liveness signal is in scope.

Rollback: remove the new DNS route or restore catch-all-only ingress, disable
the pilot on AIMS, then rotate or remove the scoped credential. Leave HIVE,
public hostnames, webhooks, and OpenPageRank unchanged.
