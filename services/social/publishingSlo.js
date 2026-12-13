// Only unique original slots with every expected destination count as passes.
// Provider scheduling acknowledgements never establish publication.
export function publicationTimestampMs(value) {
  if (typeof value !== "string") return NaN;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/i.exec(value);
  if (!parts) return NaN;
  const [, rawYear, rawMonth, rawDay, rawHour, rawMinute, rawSecond] = parts;
  const [year, month, day, hour, minute, second] = [rawYear, rawMonth, rawDay, rawHour, rawMinute, rawSecond || "0"].map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] || hour > 23 || minute > 59 || second > 59 ||
      (parts[8].toUpperCase() !== "Z" && (Number(parts[10]) > 23 || Number(parts[11]) > 59))) return NaN;
  return Date.parse(value);
}

export function assessSocialPublishingSlo(slots = [], observedAt = new Date()) {
  const cutoff = observedAt.getTime();
  const keys = new Set();
  if (!Number.isFinite(cutoff)) throw new Error("A valid observation timestamp is required.");
  const counts = { due: 0, onTime: 0, late: 0, missingOrUnverified: 0, duplicate: 0, notDue: 0, notRequired: 0 };

  for (const slot of slots) {
    if (!slot?.key || keys.has(slot.key)) throw new Error("Expected slots require unique original keys.");
    keys.add(slot.key);
    if (slot.required === false) { counts.notRequired++; continue; }
    const target = publicationTimestampMs(slot.scheduledAt);
    const expected = new Set(slot.destinations);
    if (!Number.isFinite(target) || !expected.size || expected.has("") || expected.size !== slot.destinations?.length) {
      throw new Error("Each required slot needs an exact offset-aware time and unique destinations.");
    }
    if (target > cutoff) { counts.notDue++; continue; }
    counts.due++;
    const idsByDestination = new Map([...expected].map((id) => [id, new Map()]));
    for (const receipt of slot.receipts || []) {
      const published = publicationTimestampMs(receipt?.publishedAt);
      const observed = receipt?.observedAt === undefined ? cutoff : publicationTimestampMs(receipt.observedAt);
      if (receipt?.status === "published" && receipt?.postId && Number.isFinite(published) && Number.isFinite(observed) &&
          observed <= cutoff && published <= observed) {
        const ids = idsByDestination.get(receipt.destination);
        if (ids) ids.set(receipt.postId, Math.min(published, ids.get(receipt.postId) ?? Infinity));
      }
    }
    const destinations = [...idsByDestination.values()];
    if (destinations.some((ids) => ids.size > 1)) counts.duplicate++;
    else if (destinations.some((ids) => !ids.size)) counts.missingOrUnverified++;
    else if (destinations.some((ids) => [...ids.values()][0] > target)) counts.late++;
    else counts.onTime++;
  }

  const unsuccessful = counts.due - counts.onTime;
  return { ...counts, unsuccessful,
    unsuccessfulRate: counts.due ? unsuccessful / counts.due : null,
    target: 0.005,
    meetsObservedTarget: counts.due ? unsuccessful / counts.due < 0.005 : null };
}
