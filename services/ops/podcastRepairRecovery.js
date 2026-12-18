import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const sha256 = /^[a-f0-9]{64}$/;
export function podcastRepairFingerprint() {
  try {
    const hash = createHash("sha256");
    for (const file of ["orchestrator.js", "editAndFormat.js", "scriptValidation.js"]) {
      hash.update(file).update("\0").update(readFileSync(new URL(`../script/utils/${file}`, import.meta.url))).update("\0");
    }
    return hash.digest("hex");
  } catch { return null; }
}

// A changed script implementation may unlock only the same-day pre-publication
// QA failure, once. Never reopen uncertain provider handoffs.
export function podcastRepairEligible(receipt, { fingerprint, allowRecovery, nowMs }) {
  if (!allowRecovery || !receipt || receipt.podcastRepairRecoveryUsed === true
      || !["failed", "completed-with-failures"].includes(receipt.status)
      || receipt.window !== "friday-pm" || !Number.isFinite(nowMs)
      || !sha256.test(fingerprint || "") || !sha256.test(receipt.podcastRepairFingerprint || "")
      || fingerprint === receipt.podcastRepairFingerprint) return false;
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(nowMs));
  if (receipt.id !== `${date}:friday-pm`) return false;
  const failures = (receipt.results || []).filter((result) => result?.ok === false);
  return failures.length === 1 && failures[0].name === "podcast"
    && failures[0].sessionId === `TT-${date}` && failures[0].retryable === false
    && failures[0].reason === "PODCAST_TRANSCRIPT_QA_EXHAUSTED";
}
