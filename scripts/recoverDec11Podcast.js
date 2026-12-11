import { pathToFileURL } from "node:url";

const DATE = "2026-12-11";
const OPERATION_ID = `${DATE}:friday-pm`;
const EPISODE_ID = `TT-${DATE}`;
const REVISION = "podcast-section-duplicate-repair-2026-12-11-v1";
const PRIOR_EXECUTION_ID = "e0fd583b-2739-47b2-a72e-04edf272b2bd";
const FEED = "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml";

export async function recoverDec11Podcast({ request = fetch, now = new Date(), apiKey, port = 3000 } = {}) {
  const dateInLondon = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London",
    year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  if (dateInLondon !== DATE) return { status: "outside-original-london-date" };
  if (!apiKey || !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error("Missing local AIMS runtime configuration");
  }
  const feed = await request(FEED, { cache: "no-store", signal: AbortSignal.timeout(15000) });
  if (!feed.ok) throw new Error(`Public podcast feed check failed: HTTP ${feed.status}`);
  const xml = await feed.text();
  if (!/<rss\b/i.test(xml) || !/<item\b/i.test(xml)) throw new Error("Public podcast feed is not readable");
  if (xml.includes(EPISODE_ID) || /<pubDate>[^<]*11 Dec 2026/i.test(xml)) return { status: "already-in-feed" };

  const origin = `http://127.0.0.1:${Number(port)}`;
  const headers = { Authorization: `Bearer ${apiKey}` };
  const receipt = await request(`${origin}/ops/jobs/${encodeURIComponent(OPERATION_ID)}`, {
    headers, redirect: "error", signal: AbortSignal.timeout(12000),
  });
  if (!receipt.ok) throw new Error(`AIMS operation receipt could not be read: HTTP ${receipt.status}`);
  const { job } = await receipt.json();
  if (job?.id !== OPERATION_ID) throw new Error("AIMS returned a different operation");
  if (["accepted", "running", "completed"].includes(job.status)) return { status: `operation-${job.status}` };
  if (job.executionId !== PRIOR_EXECUTION_ID || job.attempt !== 1) return { status: "original-attempt-already-replaced" };
  const failures = (job.results || []).filter((x) => x.ok === false);
  const originalFailure = failures.length === 1 && failures[0].name === "podcast"
    && failures[0].reason === "PODCAST_SECTION_EXHAUSTED";
  if (!originalFailure || job.recoveryAvailable !== true || job.availableRecoveryRevision !== REVISION) {
    throw new Error("AIMS did not confirm the exact revision-scoped recovery for the original failure");
  }

  // Never force, write state directly, or repeat the POST after uncertain receipt.
  const response = await request(`${origin}/ops/run/friday-pm`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: "{}",
    redirect: "error", signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Recovery was not acknowledged: HTTP ${response.status}`);
  const result = await response.json();
  if (result.job?.id !== OPERATION_ID) throw new Error("Recovery response did not identify the original occurrence");
  if (result.duplicatePrevented) return { status: "duplicate-prevented" };
  if (response.status !== 202 || !result.accepted || !result.job.revisionRecovery) {
    throw new Error("Recovery admission was not verified");
  }
  return { status: "accepted-not-yet-published", operationId: OPERATION_ID, executionId: result.job.executionId };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await recoverDec11Podcast({ apiKey: process.env.AIMS_API_KEY || process.env.AI_SUITE_API_KEY,
    port: process.env.PORT });
  console.log(JSON.stringify({ event: "podcast-2026-12-11-recovery", ...result }));
}
