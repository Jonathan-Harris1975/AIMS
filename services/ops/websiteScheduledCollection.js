import { timingSafeEqual } from "node:crypto";
import { WEBSITE_COLLECTION_PROVIDERS, runWebsiteScheduledCollection } from "../../audits/utils/websiteDiscoveryCollection.js";

import { runSerpApiFreeWebsite, serpApiFreeWebsiteEnabled } from "../../audits/utils/serpApiFreeWebsiteCollection.js";

function validSchedulerToken(value) {
  return typeof value === "string" && /^[\x21-\x7e]{32,256}$/.test(value) &&
    !/^(?:changeme|placeholder|replace[-_]?me|example|test)/i.test(value);
}
function matchingSchedulerToken(value, expected) {
  return validSchedulerToken(value) && validSchedulerToken(expected) && value.length === expected.length &&
    timingSafeEqual(Buffer.from(value, "ascii"), Buffer.from(expected, "ascii"));
}

export function makeWebsiteScheduledCollectionHandler({
  env = process.env, now = Date.now, run = runWebsiteScheduledCollection, runSerpStanding = runSerpApiFreeWebsite,
} = {}) {
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    // /ops has suite bearer middleware already. Do not treat that grant by
    // itself as authority to spend even free provider credits.
    if (!matchingSchedulerToken(req.get("X-AIMS-Website-Scheduler-Token"), env.WEBSITE_DISCOVERY_MAST_TOKEN)) {
      return res.status(401).json({ ok: false, status: "unavailable", reason: "scheduler_unauthorized" });
    }
    if (!req.is("application/json")) {
      return res.status(415).json({ ok: false, status: "unavailable", reason: "invalid_json" });
    }
    const body = req.body;
    const slotDate = new Date(now()).toISOString().slice(0, 10);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 2 ||
        !Object.hasOwn(body, "provider") || !Object.hasOwn(body, "slotDate") ||
        !WEBSITE_COLLECTION_PROVIDERS.includes(body.provider) || body.slotDate !== slotDate) {
      return res.status(400).json({ ok: false, status: "unavailable", reason: "invalid_slot" });
    }
    try {
      const collect = body.provider === "serpapi" && serpApiFreeWebsiteEnabled(env) ? runSerpStanding : run;
      const result = await collect({ provider: body.provider, slotDate }, { env, now });
      const { provider } = body;
      if (result?.ok === true && ["retained", "no_work", "duplicate"].includes(result.status)) {
        return res.json({ ok: true, provider, slotDate, status: result.status });
      }
      const reason = ["disabled", "approval_unavailable", "slot_expired"].includes(result?.reason)
        ? result.reason : "collection_unavailable";
      return res.status(503).json({ ok: false, provider, slotDate, status: "unavailable", reason });
    } catch {
      return res.status(503).json({ ok: false, status: "unavailable", reason: "collection_unavailable" });
    }
  };
}
