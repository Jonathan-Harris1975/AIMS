import { getObjectAsBuffer } from "../../services/shared/utils/r2-client.js";
import { OPERATION_WINDOWS } from "../../services/ops/operationWindows.js";
import { addDays, zonedDateString, zonedDateTimeToUtcDate } from "../../services/zernio/utils/date.js";
import { BLOG_RSS_CONFIG, EBOOK_CONFIG, LANE_CONFIG, MINI_SERIES_CONFIG, NEWSLETTER_PROMO_CONFIG, PODCAST_PROMO_CONFIG, QUIZ_CONFIG,
  ZERNIO_EBOOK_POST_DAYS, getZernioRequiredPlatforms } from "../../services/zernio/utils/config.js";

const ZONE = "Europe/London";
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const STATE_KEYS = {
  mast: "state/mast/scheduler-state.json", operations: "state/operation-window-state.json",
  jobs: "state/job-store.json", zernio: "state/zernio-social-state.json",
};
const list = value => Array.isArray(value) ? value : [];
const hasId = value => typeof value === "string" && value.trim().length > 0;
function timestamp(value) {
  if (typeof value !== "string") return NaN;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(value)) return zonedDateTimeToUtcDate(value, ZONE).getTime();
  return /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? Date.parse(value) : NaN;
}

function onDate(value, date) {
  const instant = timestamp(value);
  return Number.isFinite(instant) && zonedDateString(new Date(instant), ZONE) === date;
}

function independentlyPublished(analytics, platform, providerId, date) {
  return analytics.some(row => row.platform === platform && row.postId === providerId &&
    hasId(row.platformPostId) && onDate(row.observedPublishedAt, date));
}

function platformEvidence(result, date, provider, expectedPlatforms, analytics) {
  if (!result || result.dryRun === true || result.rolledBack || result.rollbackFailed) {
    return expectedPlatforms.map(platform => ({ platform, scheduled: "unverified", published: "unverified" }));
  }
  if (provider === "blotato") {
    return expectedPlatforms.map(platform => {
      const proof = onDate(result.scheduledTime, date) && list(result.posts).find(post => post.platform === platform && post.confirmed === true &&
        hasId(post.confirmationSource) && (hasId(post.scheduleId) || hasId(post.postSubmissionId)) &&
        ["scheduled", "published"].includes(post.status));
      return { platform, scheduled: proof ? "confirmed" : "unverified", published: "unverified" };
    });
  }
  const response = result.zernioResponse;
  const post = response?.post || response?.existingPost || response?.item || response?.data?.post || response?.data?.existingPost || response?.data || response;
  const providerId = post?._id || post?.id || post?.postId;
  const providerTime = post?.scheduledFor || post?.scheduledAt || response?.scheduledFor;
  const expectedTime = result.scheduledDateTime;
  const accepted = hasId(providerId) && onDate(providerTime, date) && onDate(expectedTime, date) &&
    timestamp(providerTime) === timestamp(expectedTime) && ["scheduled", "published"].includes(String(post?.status || post?.state || post?.publishStatus).toLowerCase());
  const targets = list(result.targeting?.targetedAccounts);
  return expectedPlatforms.map(platform => {
    const accountIds = targets.filter(target => target.platform === platform).map(target => target.id || target.accountId).filter(hasId);
    const acceptedAccounts = list(post?.platforms).filter(platform => ["scheduled", "published"].includes(platform.status || post.status));
    const confirmed = accepted && accountIds.length > 0 && accountIds.every(id => acceptedAccounts.some(target =>
      (target.platform === platform || !target.platform) && (target.accountId?._id || target.accountId?.id || target.accountId) === id));
    return { platform, scheduled: confirmed ? "confirmed" : "unverified",
      published: hasId(providerId) && independentlyPublished(analytics, platform, providerId, date) ? "confirmed" : "unverified" };
  });
}

function operationSlots(date, weekday, task, result) {
  if (task === "zernio-ebooks") return ZERNIO_EBOOK_POST_DAYS.map(({ key, offset, publishTimeKey }) => ({
    slot: `ebook-${key}`, date: addDays(date, offset), expectedTime: EBOOK_CONFIG[publishTimeKey], result: result?.posts?.[key],
  }));
  if (task === "zernio-quiz") return [
    { slot: "quiz-question", date: addDays(date, 2), expectedTime: QUIZ_CONFIG.questionPublishTime, result: result?.question },
    { slot: "quiz-answer", date: addDays(date, 3), expectedTime: QUIZ_CONFIG.answerPublishTime, result: result?.answer },
  ];
  const offset = weekday === "friday" ? (task.includes("saturday") ? 1 : task.includes("sunday") ? 2 : 0) : 0;
  const targetDay = offset ? DAYS[(5 + offset) % DAYS.length] : weekday;
  const expectedTime = task.startsWith("blotato-") ?
    process.env[`BLOTATO_SCHEDULE_${targetDay.toUpperCase()}_${task.split("-").at(-1).toUpperCase()}`] :
    task === "zernio-blog-social" ? BLOG_RSS_CONFIG.publishTime : LANE_CONFIG[targetDay]?.publishTime;
  return [{ slot: task, date: addDays(date, offset), expectedTime, result }];
}

function inspectSlot({ slot, date, expectedTime, result }, preparationDate, analytics, failed = false) {
  const provider = slot.startsWith("blotato-") ? "blotato" : "zernio";
  const targetTime = result?.scheduledTime || result?.scheduledDateTime;
  const matches = onDate(targetTime, date);
  const receiptPlatforms = provider === "blotato" ? list(result?.defaults?.channels) :
    list(result?.targeting?.targetedAccounts).map(target => target.platform);
  const configuredPlatforms = provider === "blotato" ?
    (process.env.BLOTATO_DEFAULT_CHANNELS || "instagram,youtube,tiktok,facebook").split(",").map(name => name.trim()) :
    getZernioRequiredPlatforms();
  const expectedPlatforms = [...new Set((receiptPlatforms.length ? receiptPlatforms : configuredPlatforms).filter(hasId))];
  const platforms = platformEvidence(result, date, provider, expectedPlatforms, analytics);
  const rendered = matches && (provider === "blotato" ? hasId(result.visualId) && hasId(result.mediaUrl) : hasId(result.post?.content)) &&
    result?.dryRun !== true && result?.duplicatePrevented !== true;
  return { slot, provider, targetDate: date, preparationDate, expectedLocalTime: expectedTime || null,
    platformScope: receiptPlatforms.length ? "receipt-targets" : "current-configuration",
    scheduledTime: matches ? targetTime : null,
    timing: matches && expectedTime ? (timestamp(targetTime) === timestamp(`${date} ${expectedTime}`) ? "on-configured-slot" : "different-from-configured-slot") : "unverified",
    creation: rendered ? "confirmed" : "unverified", platforms,
    status: platforms.length > 0 && platforms.every(platform => platform.scheduled === "confirmed") ? "scheduled" :
      failed ? "failed" : "unverified" };
}

function standaloneResults(mast) {
  return list(mast?.recentResults).filter(row =>
    /^(?:zernio-newsletter-promo-(?:monday|wednesday|friday)|zernio-thursday-podcast-promo|zernio-weekly-mini-series)$/.test(row.job || ""));
}

export function reconcilePublishingEvidence({ period, mast, operations, jobs, zernio, analytics, now = new Date() }) {
  const from = period?.fromDate;
  const to = period?.toDate;
  const days = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (![from, to].every(value => /^\d{4}-\d{2}-\d{2}$/.test(value || "")) || !Number.isInteger(days) || days < 0 || days > 45) {
    return { status: "unverified", slots: [], campaigns: [], limitations: ["No valid, bounded reporting period was supplied."] };
  }
  const receipts = new Map(list(operations?.receipts).map(receipt => [receipt.id, receipt]));
  const jobResults = new Map(list(jobs?.jobs).map(job => [job.sessionId, job.result]));
  const slots = [];
  const campaigns = [];
  const today = zonedDateString(now, ZONE);
  const inside = date => date >= from && date <= to && date <= today;
  // Read the prior preparation week so a month boundary never drops a weekend
  // or weekly target. The target date, not the receipt timestamp, owns the row.
  for (let date = addDays(from, -6); date <= to && date <= today; date = addDays(date, 1)) {
    const weekday = DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
    const window = `${weekday}-am`;
    const receipt = receipts.get(`${date}:${window}`);
    const tasks = new Map([...list(receipt?.resumeResults), ...list(receipt?.results)].map(task => [task.name, task]));
    for (const [task, path] of OPERATION_WINDOWS[window] || []) {
      if (!/^\/(blotato|zernio)\//.test(path)) continue;
      const retained = tasks.get(task);
      const outcome = retained?.path === path ? retained : null;
      const result = outcome?.asyncJob?.result || (outcome?.sessionId && jobResults.get(outcome.sessionId)) || outcome?.result;
      for (const expected of operationSlots(date, weekday, task, result)) {
        if (!inside(expected.date)) continue;
        const explicitFailure = expected.result?.failed === true ||
          (result === expected.result && outcome?.ok === false && outcome.retryable === false);
        slots.push(inspectSlot(expected, date, analytics, explicitFailure));
      }
    }
  }
  const mastRows = standaloneResults(mast);
  const seen = new Set();
  for (const row of mastRows) {
    if (!row.runKey || seen.has(row.runKey)) continue;
    seen.add(row.runKey);
    const preparationDate = /:(\d{4}-\d{2}-\d{2}):/.exec(row.runKey)?.[1];
    const result = row.asyncId ? jobResults.get(row.asyncId) : null;
    if (!preparationDate) continue;
    if (row.job === "zernio-weekly-mini-series") {
      const parts = list(result?.posts).filter(part => inside(part.publishDate)).map(part =>
        inspectSlot({ slot: `mini-series-${part.index}`, date: part.publishDate, expectedTime: MINI_SERIES_CONFIG.publishTimes[part.day], result: part },
          preparationDate, analytics, part.failed === true));
      slots.push(...parts);
      if (parts.length || inside(preparationDate)) {
        const plan = list(zernio?.slotClaims).find(claim => claim.scope === "mini-series:weekly" && claim.scheduledDateTime === preparationDate &&
          claim.state === "completed")?.result;
        const disposition = result || plan;
        const skipped = disposition?.skipped === true && disposition.outcome === "no-suitable-topic";
        campaigns.push({ preparationDate, status: parts.length ? "observed" : skipped ? "not_applicable" : "unverified", parts: parts.length });
      }
    } else {
      const date = result?.publishDate || preparationDate;
      const expectedTime = row.job === "zernio-thursday-podcast-promo" ? PODCAST_PROMO_CONFIG.publishTime :
        NEWSLETTER_PROMO_CONFIG.publishTimes[row.job.split("-").at(-1)];
      if (inside(date)) slots.push(inspectSlot({ slot: row.job, date, expectedTime, result }, preparationDate, analytics, result?.failed === true));
    }
  }
  const retainedSlotClaims = list(zernio?.slotClaims).filter(claim =>
    claim.state === "completed" && hasId(claim.result?.remoteId) && !claim.result.rollbackFailed &&
    !claim.result.duplicatePrevented && inside(String(claim.scheduledDateTime || "").slice(0, 10))).length;
  return {
    status: slots.some(slot => slot.status === "scheduled" || slot.status === "failed" || slot.creation === "confirmed") ? "partial" : "unverified",
    slots: slots.sort((left, right) => left.targetDate.localeCompare(right.targetDate) || left.slot.localeCompare(right.slot)),
    campaigns, retainedSlotClaims,
    limitations: [
      "Expected recurring operation slots follow the current AIMS plan. Retained MAST run history establishes observed standalone runs only.",
      "Missing historical configuration, exact receipts or native platform evidence leaves coverage unverified. Current configuration cannot prove historical applicability.",
      "A generated asset, HTTP acknowledgement, completed lease or duplicate flag alone cannot confirm scheduling or live publication.",
    ],
  };
}

export async function loadPublishingEvidence(report, read = async (key, options) => JSON.parse(await getObjectAsBuffer("metasystem", key, options))) {
  // The operation store retains full asynchronous receipts. Give that bounded
  // store its own allowance while keeping the smaller state reads capped.
  const states = await Promise.allSettled(Object.entries(STATE_KEYS).map(([source, key]) =>
    read(key, { maxBytes: (source === "operations" ? 64 : 16) * 1024 * 1024 })));
  const evidence = Object.fromEntries(Object.keys(STATE_KEYS).map((key, index) => [key, states[index].status === "fulfilled" ? states[index].value : null]));
  const result = reconcilePublishingEvidence({ ...evidence, period: report?.period, analytics: list(report?.rawRows) });
  return { ...result, sources: Object.fromEntries(Object.entries(evidence).map(([key, value]) => [key, value ? "available" : "unverified"])) };
}
