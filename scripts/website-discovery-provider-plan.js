import { planWebsiteDiscoveryProviderCycle } from "../audits/utils/websiteDiscoveryProviderLedger.js";

const [mode, provider, ...extra] = process.argv.slice(2);
if (mode !== "--preview" || !provider || extra.length) {
  console.error("Usage: node scripts/website-discovery-provider-plan.js --preview <provider>");
  process.exitCode = 2;
} else {
  const result = await planWebsiteDiscoveryProviderCycle(provider, { configured: true });
  console.log(JSON.stringify(result));
  if (result.status !== "preview_only") process.exitCode = 1;
}
