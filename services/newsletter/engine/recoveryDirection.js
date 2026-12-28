// Trusted operation receipts allow a bounded, evidence-grounded alternative
// editorial treatment without a new retry loop or permission to send.
export const NEWSLETTER_RECOVERY_KINDS = Object.freeze([
  "source-intake-unavailable", "editorial-rejection", "repair-service-unavailable", "review-service-unavailable",
]);
export const NEWSLETTER_RECOVERY_DEFECT_CODES = Object.freeze([
  "banned_phrase", "canonical_voice_drift", "weekly_opening", "americanism", "missing_subject", "subject_too_long",
  "missing_hero_headline", "missing_opening_note", "big_three_incomplete", "missing_reality_check", "story_count_short",
  "duplicate_story", "recently_published_story", "missing_actionable_takeaway", "promotional_rss_residue", "quantitative_claim_unverified",
]);
const ANGLES = [
  "Lead with a concrete decision or useful implication for the reader, not the previous headline framing.",
  "Lead with the strongest evidence and contrast its limits with a clear practical consequence.",
  "Lead with a crisp, sceptical verdict and a verifiable action the reader can take.",
];

export function newsletterRecoveryDirection({ operationAttempt, recoveryKind, previousDefectCodes, edition = "daily" } = {}) {
  if (edition !== "daily" || !Number.isInteger(operationAttempt) || operationAttempt < 2 || operationAttempt > 8 ||
      !NEWSLETTER_RECOVERY_KINDS.includes(recoveryKind)) return "";
  const codes = [...new Set((Array.isArray(previousDefectCodes) ? previousDefectCodes : []).filter(code => NEWSLETTER_RECOVERY_DEFECT_CODES.includes(code)))];
  if (recoveryKind === "source-intake-unavailable") {
    return "This is a bounded recovery following a source shortage. Choose the strongest verified current source mix; do not recycle unsupported or already-published material.";
  }
  // Transport/reviewer uncertainty alone is not an editorial defect.
  if (recoveryKind !== "editorial-rejection" && !codes.length) return "";
  const angle = ANGLES[(operationAttempt - 2) % ANGLES.length];
  const practical = codes.includes("missing_actionable_takeaway")
    ? " Reserve a distinct source for Worth Using and give a concrete source-specific check, comparison or test in at least 50 characters." : "";
  const defects = codes.length ? " Correct the known previous deterministic defects: " + codes.join(", ") + "." : "";
  return "This is a bounded pre-publication editorial recovery. " + angle + defects + practical +
    " Change the treatment, not the facts: retain verified source IDs and dates, exact links, attribution, and all quality gates. Never invent evidence.";
}
