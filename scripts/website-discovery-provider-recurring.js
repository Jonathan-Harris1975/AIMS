import { runWebsiteDiscoveryRecurringProbe } from "../audits/utils/websiteDiscoveryProviderLedger.js";

const [provider, approvalRef, ...extra] = process.argv.slice(2);
if (!provider || !approvalRef || extra.length) {
  console.error("Usage: node scripts/website-discovery-provider-recurring.js <provider> <recurring-owner-approval-reference>");
  process.exitCode = 2;
} else {
  const result = await runWebsiteDiscoveryRecurringProbe({ provider, approvalRef });
  console.log(JSON.stringify(result));
  if (!["retained", "no_work"].includes(result.status)) process.exitCode = 1;
}
