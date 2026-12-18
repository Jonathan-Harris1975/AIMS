import { runWebsiteDiscoveryProviderSample } from "../audits/utils/websiteDiscoveryProviderLedger.js";

const [provider, probeId, approvalRef, ...extra] = process.argv.slice(2);
if (!provider || !probeId || !approvalRef || extra.length) {
  console.error("Usage: node scripts/website-discovery-provider-sample.js <provider> <frozen-probe-id> <approved-reference>");
  process.exitCode = 2;
} else {
  const result = await runWebsiteDiscoveryProviderSample({ provider, probeId, approvalRef });
  console.log(JSON.stringify(result));
  if (result.status !== "retained") process.exitCode = 1;
}
