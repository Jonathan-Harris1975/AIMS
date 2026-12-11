const SCHEDULE_LIFECYCLE = new Set(["scheduled", "publishing", "published"]);
const WAITING_TARGET = new Set(["pending", "scheduled", "publishing"]);
const FAILED = new Set(["failed", "error", "partial", "cancelled", "canceled", "expired", "rejected"]);
const trim = (value) => String(value ?? "").trim();

function identity(row = {}) {
  const account = row?.accountId;
  return {
    platform: trim(row?.platform).toLowerCase(),
    accountId: trim(typeof account === "object" && account ? account._id || account.id || account.accountId : account),
  };
}

const keyOf = ({ platform, accountId }) => `${platform}:${accountId}`;

export function assessZernioPostTargets(record = {}, expected = []) {
  const targets = expected.map(identity);
  const rowStatus = trim(record?.status || record?.state).toLowerCase();
  const observed = (Array.isArray(record?.platforms) ? record.platforms : []).map((row) => ({
    ...identity(row),
    status: trim(row?.status).toLowerCase(),
    platformPostId: trim(row?.platformPostId) || null,
    platformPostUrl: /^https?:\/\//i.test(trim(row?.platformPostUrl)) ? trim(row.platformPostUrl) : null,
  }));
  const keys = new Set(targets.map(keyOf));
  const hasExactTargets = targets.length > 0
    && keys.size === targets.length
    && targets.every(({ platform, accountId }) => platform && accountId)
    && observed.length === targets.length
    && new Set(observed.map(keyOf)).size === keys.size
    && observed.every((row) => keys.has(keyOf(row)));
  const failed = FAILED.has(rowStatus) || observed.some((row) => FAILED.has(row.status));
  const published = hasExactTargets && !failed && rowStatus === "published"
    && observed.every((row) => row.status === "published" && (row.platformPostId || row.platformPostUrl));
  const scheduled = hasExactTargets && !failed && SCHEDULE_LIFECYCLE.has(rowStatus)
    && observed.every((row) => WAITING_TARGET.has(row.status) || row.status === "published");
  return {
    state: failed ? "blocked" : published ? "published" : scheduled ? "scheduled" : "unverified",
    scheduled,
    published,
    hasExactTargets,
    accounts: observed,
  };
}
