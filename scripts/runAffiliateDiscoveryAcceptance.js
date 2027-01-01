import { randomUUID } from "node:crypto";
import { D1Client } from "../services/comms-hub/clients/d1Client.js";
import { listKdpEbooks } from "../services/kdp/catalogue.js";
import { createImpactClient } from "../services/affiliate/impact.js";
import { runAffiliateSync } from "../services/affiliate/catalogue.js";

await import("../config/loadEnv.js");

// This is a one-process acceptance run. It does not change Koyeb's persistent
// environment. runAffiliateSync uses the normal shared D1 lease and queue guards.
process.env.AFFILIATE_SYNC_ENABLED = "true";
const started = Date.now();
const db = new D1Client({
  d1DatabaseId: process.env.AFFILIATE_D1_DATABASE_ID,
  d1ApiToken: process.env.D1_API_KEY,
  cloudflareAccountId: process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID,
  cloudflareApiBaseUrl: "https://api.cloudflare.com/client/v4",
  d1TimeoutMs: 15000,
  providerRetryAttempts: 2,
  providerRetryBaseMs: 350,
  providerRetryMaxMs: 1500,
  d1ProxyUrl: "",
  d1ProxyToken: "",
});
const impact = createImpactClient({
  sid: process.env.IMPACT_ACCOUNT_SID,
  token: process.env.IMPACT_AUTH_TOKEN,
});
const queue = await db.query(`SELECT course_id FROM affiliate_courses
  WHERE provider='udemy' AND link_status IN ('pending','generating')
  AND creator_status!='excluded' AND quality_status!='rejected'
  AND availability_status!='unavailable' LIMIT 1`);
if (Array.isArray(queue.results) && queue.results.length) {
  console.log(JSON.stringify({ event: "affiliate.discovery.acceptance", status: "held_queue_not_drained" }));
  process.exit(1);
}
const result = await runAffiliateSync({
  db,
  impact,
  listBooks: listKdpEbooks,
  discoveryEnabled: true,
  linkGenerationEnabled: false,
  discoveryAcceptance: true,
  id: randomUUID,
});
const safe = {
  event: "affiliate.discovery.acceptance",
  runStatus: result.status,
  runReason: result.reason || null,
  discoveryStatus: result.discovery?.status || null,
  searches: Number.isSafeInteger(result.discovery?.searches) ? result.discovery.searches : null,
  matched: Number.isSafeInteger(result.discovery?.matched) ? result.discovery.matched : null,
};
console.log(JSON.stringify(safe));
const allowedDiscoveryStatuses = new Set([
  "bounded_observation_candidates",
  "bounded_observation_no_matches",
  "bounded_observation_no_search_terms",
  "no_active_catalogues_observed",
]);
const ok = result.status === "completed" &&
  allowedDiscoveryStatuses.has(result.discovery?.status);
if (!ok) process.exitCode = 1;
