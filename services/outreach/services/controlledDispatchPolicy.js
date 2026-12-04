// The approved controlled release is exactly one inbox and one message, not
// general access to the per-campaign operator dispatch routes.
export function isSingleInboxDispatchApproved(mode, expectedVersion = mode?.version) {
  return mode?.effective === "controlled_test" && mode.killSwitch === false &&
    Boolean(mode.approvalActor) && Array.isArray(mode.testRecipients) && mode.testRecipients.length === 1 &&
    mode.perRunCap === 1 && mode.dailyCap === 1 && Number.isSafeInteger(expectedVersion) && expectedVersion > 0 &&
    mode.version === expectedVersion;
}

// A bootstrapping schedule is only for the already approved inbox. Once an
// item exists, wait for its dispatch/reconciliation instead of researching a
// replacement. A failed delivery requires explicit re-enrolment, not a resend.
export async function controlledAssessmentAdmission(repository, campaign, { expectedVersion, mode = undefined } = {}) {
  if (!["guest_article", "book_feature"].includes(campaign)) throw new TypeError("Unknown controlled campaign.");
  mode ??= await repository.mode();
  if (!isSingleInboxDispatchApproved(mode, expectedVersion ?? mode.version)) return { allowed: false, reason: "controlled_test_not_authorised" };
  const table = campaign === "guest_article" ? "guest_article_controlled_outbox" : "book_feature_outbox";
  const existing = await repository.d1.query(`SELECT 1 AS existing FROM ${table}
    WHERE configuration_version=? AND status IN ('queued','leased','accepted','delivered','unknown','bounced','quarantined') LIMIT 1`, [mode.version]);
  if (existing.results?.length) return { allowed: false, reason: "controlled_item_already_recorded" };
  return { allowed: true, version: mode.version };
}
