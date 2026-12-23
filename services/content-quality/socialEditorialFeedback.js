// Bounded, numeric observations only; no raw audit prose enters prompts.
export function buildSocialEditorialFeedback(latest, { kind, now = Date.now() } = {}) {
  const q = latest?.editorialQuality, updated = Date.parse(latest?.updatedAt || ""), end = Date.parse(q?.period?.toDate || "");
  const maxAge = 62 * 86400000;
  if (latest?.auditType !== "social-performance" || q?.status !== "measured" || q.sourceComplete !== true ||
      !Number.isFinite(updated) || !Number.isFinite(end) || updated > now || end > now ||
      now - updated > maxAge || now - end > maxAge) return "";
  const lines = [];
  for (const row of Array.isArray(q.socialAssociations) ? q.socialAssociations : []) {
    if (!["facebook","instagram","youtube","tiktok"].includes(row?.platform) || !/^[a-z0-9_-]{1,24}$/.test(row.format || "") ||
        !Number.isInteger(row.sampleSize) || row.sampleSize < 12 || !Number.isInteger(row.perCohort) || row.perCohort < 4) continue;
    const video = /video|reel|short/.test(row.format) || ["youtube","tiktok"].includes(row.platform);
    if ((kind === "video") !== video) continue;
    const high = row.higherEngagement?.openingWordsMean, low = row.lowerEngagement?.openingWordsMean;
    if (!Number.isFinite(high) || !Number.isFinite(low) || high < 1 || low < 1 || high > 80 || low > 80 || Math.abs(high-low) < 2) continue;
    lines.push(row.platform + " " + row.format + ": " + row.sampleSize + " comparable posts; higher/lower engagement groups averaged " +
      high.toFixed(1) + "/" + low.toFixed(1) + " opening words. Try a " + (high < low ? "more concise" : "more informative") + " opening if supported by the source.");
    if (lines.length >= 4) break;
  }
  return lines.length ? "Audience evidence (advisory association, not causation; never overrides facts or lane structure):\n" + lines.join("\n") : "";
}
export async function loadSocialEditorialFeedback(kind, options = {}) {
  try {
    const read = options.read || (await import("../../audits/utils/publishAuditArtifacts.js")).readBoundedAuditJson;
    const latest = await read({ key: "audits/social-performance/latest.json", signal: AbortSignal.timeout(2500) });
    return buildSocialEditorialFeedback(latest, { kind });
  } catch { return ""; }
}
