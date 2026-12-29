import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export function summariseAffiliateActivation(status) {
  const safeCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const programme = Array.isArray(status.programmes)
    ? status.programmes.find((item) => item.provider === "udemy")
    : null;
  const configured = status.configured === true && status.impactConfigured === true && status.enabled === true;
  const held = status.websiteReleaseEnabled === false;
  const courses = safeCount(status.courses);
  const ok = configured && held && courses !== null && courses >= 42;
  return {
    event: ok ? "affiliate.production.configured" : "affiliate.production.unavailable",
    ok,
    storageConfigured: status.configured === true,
    impactConfigured: status.impactConfigured === true,
    enabled: status.enabled === true,
    websiteReleaseEnabled: !held,
    courses,
    pendingLinks: safeCount(status.pending_links),
    generatedLinks: safeCount(status.generated_links),
    uncertainLinks: safeCount(status.uncertain_links),
    programmeConfirmed: programme?.approval_status === "active" && programme.deep_link_status === "allowed",
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await import("../config/loadEnv.js");
    const { readAffiliateStatus } = await import("../services/affiliate/runtime.js");
    const report = summariseAffiliateActivation(await readAffiliateStatus());
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ event: "affiliate.production.unavailable", ok: false }));
    process.exitCode = 1;
  }
}
