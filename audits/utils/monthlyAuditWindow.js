// Europe/London calendar guard shared by the monthly audit routes.
export function nthWeekdayGuard(req, res, { weekday, occurrence, error, hint }, now = new Date()) {
  const override = ["1", "true", "yes"].includes(String(req.body?.force || req.query?.force || "").toLowerCase());
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "short",
    day: "2-digit",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const actualWeekday = values.weekday;
  const dayOfMonth = Number(values.day);
  const actualOccurrence = Math.ceil(dayOfMonth / 7);
  if (!override && (actualWeekday !== weekday || actualOccurrence !== occurrence)) {
    res.status(409).json({ ok: false, error, weekday: actualWeekday, occurrence: actualOccurrence, hint });
    return false;
  }
  return true;
}


// MAST appends the configured local time to its idempotency key. Treat a
// second-Friday date as one audit even if the scheduler's clock setting moves.
export function mastContentAuditSessionId(runKey) {
  const match = /^aims-audit-pipeline:Europe\/London:(\d{4}-\d{2}-\d{2}):(?:[01]\d|2[0-3]):[0-5]\d$/.exec(String(runKey || ""));
  if (!match) return null;
  const siteDate = new Date(`${match[1]}T12:00:00Z`);
  if (!Number.isFinite(siteDate.getTime()) || siteDate.toISOString().slice(0, 10) !== match[1]
      || siteDate.getUTCDay() !== 5 || siteDate.getUTCDate() < 8 || siteDate.getUTCDate() > 14) return null;
  return `content-master-mast-${match[1]}`;
}
