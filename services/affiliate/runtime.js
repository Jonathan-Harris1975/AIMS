import { D1Client } from "../comms-hub/clients/d1Client.js";
import { listKdpEbooks } from "../kdp/catalogue.js";
import { log } from "../../logger.js";
import { createImpactClient } from "./impact.js";
import { affiliateStatus, runAffiliateSync } from "./catalogue.js";
import { discoveryStatus } from "./discovery.js";

const INTERVAL_MS = 15 * 60 * 1000;
let timer;
let running;
let db;

function usable(value) {
  const text = String(value || "").trim();
  return !/^\{\{\s*secret\./i.test(text) && text !== "" ? text : "";
}

function config() {
  const env = process.env;
  return {
    enabled: String(process.env.AFFILIATE_SYNC_ENABLED || "").toLowerCase() === "true",
    discoveryEnabled: String(process.env.AFFILIATE_DISCOVERY_ENABLED || "").toLowerCase() === "true",
    databaseId: usable(process.env.AFFILIATE_D1_DATABASE_ID),
    dbToken: usable(env.D1_API_KEY),
    accountId: usable(env.CLOUDFLARE_ACCOUNT_ID || env.CF_ACCOUNT_ID),
    sid: usable(process.env.IMPACT_ACCOUNT_SID),
    token: usable(process.env.IMPACT_AUTH_TOKEN),
  };
}

function getDb(settings) {
  if (!settings.databaseId || !settings.dbToken) return null;
  if (!db) {
    db = new D1Client({
      d1DatabaseId: settings.databaseId,
      d1ApiToken: settings.dbToken,
      cloudflareAccountId: settings.accountId,
      cloudflareApiBaseUrl: "https://api.cloudflare.com/client/v4",
      d1TimeoutMs: 15000, providerRetryAttempts: 2, providerRetryBaseMs: 350, providerRetryMaxMs: 1500,
      d1ProxyUrl: "", d1ProxyToken: "",
    });
  }
  return db;
}

export async function readAffiliateStatus() {
  const settings = config();
  const storage = getDb(settings);
  const configured = Boolean(settings.sid && settings.token);
  if (!storage) return { configured: false, impactConfigured: configured, enabled: settings.enabled, websiteReleaseEnabled: false };
  return {
    configured: true, impactConfigured: configured, enabled: settings.enabled,
    ...await affiliateStatus(storage),
    discovery: settings.discoveryEnabled ? await discoveryStatus(storage).catch(() => ({ status: "schema_or_storage_unavailable" })) : { status: "disabled" },
  };
}

export async function syncAffiliateCatalogue() {
  const settings = config();
  if (!settings.enabled) return { status: "disabled" };
  const storage = getDb(settings);
  if (!storage) return { status: "blocked", reason: "affiliate_d1_missing" };
  if (running) return running;
  let impact = null;
  if (settings.sid && settings.token) impact = createImpactClient({ sid: settings.sid, token: settings.token });
  running = runAffiliateSync({ db: storage, impact, listBooks: listKdpEbooks, discoveryEnabled: settings.discoveryEnabled })
    .finally(() => { running = undefined; });
  return running;
}

export function startAffiliateSyncWorker() {
  if (timer || !config().enabled) return;
  const run = () => {
    void syncAffiliateCatalogue().catch(() => log.warn("affiliate.sync.failed", { code: "affiliate_sync_failed" }));
  };
  timer = setInterval(run, INTERVAL_MS);
  timer.unref();
  run();
}

export function stopAffiliateSyncWorker() {
  if (timer) clearInterval(timer);
  timer = undefined;
}
