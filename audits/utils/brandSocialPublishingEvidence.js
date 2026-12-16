import { getObjectAsBuffer } from "../../services/shared/utils/r2-client.js";
import { assessSocialPublishingSlo, publicationTimestampMs } from "../../services/social/publishingSlo.js";
import { operationTaskSucceeded, operationWindowPollStatus } from "../../services/ops/operationWindowState.js";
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

export function publicationTimestamp(value) {
  return Number.isFinite(publicationTimestampMs(value));
}

function accountId(value) { return typeof value === "object" ? value?._id || value?.id : value; }
function providerPost(result) {
  const response = result?.zernioResponse;
  return response?.post || response?.existingPost || response?.item || response?.data?.post || response?.data?.existingPost || response?.data || response;
}

function publicationReceipts(result, provider, expectedPlatforms, analytics) {
  if (!result || result.dryRun || result.rolledBack || result.rollbackFailed) return [];
  const receipts = [];
  if (provider === "zernio") {
    const post = providerPost(result);
    const id = post?._id || post?.id || post?.postId;
    for (const target of list(result.targeting?.targetedAccounts)) {
      const expectedAccount = target.id || target.accountId;
      if (!hasId(expectedAccount) || !expectedPlatforms.includes(target.platform)) continue;
      const rows = [...list(post?.platforms).map(row => ({ ...row, postId: id, observedPublishedAt: row.publishedAt })), ...list(analytics)];
      for (const row of rows) {
        if (row.postId !== id || row.platform !== target.platform || accountId(row.accountId) !== expectedAccount ||
            row.status !== "published" || !hasId(row.platformPostId) || !publicationTimestamp(row.observedPublishedAt)) continue;
        const observedAt = row.observedAt || result.publicationObservedAt;
        receipts.push({ destination: `${target.platform}:${expectedAccount}`, status: publicationTimestamp(observedAt) ? "published" : "unverified", postId: row.platformPostId,
          providerPostId: id, publishedAt: row.observedPublishedAt, observedAt,
          ...(!publicationTimestamp(observedAt) ? { evidenceLimitation: "original-publication-observation-time-unavailable" } : {}),
          provenance: "zernio-exact-account-publication" });
      }
    }
  }
  return receipts;
}

function platformEvidence(result, date, provider, expectedPlatforms, analytics, expectedTime) {
  if (!result || result.dryRun === true || result.rolledBack || result.rollbackFailed) {
    return expectedPlatforms.map(platform => ({ platform, scheduled: "unverified", published: "unverified" }));
  }
  if (!expectedTime || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(expectedTime)) {
    return expectedPlatforms.map(platform => ({ platform, scheduled: "unverified", published: "unverified", limitation: "missing-or-invalid-expected-time" }));
  }
  if (provider === "blotato") {
    const rows = list(result.posts);
    const expectedAt = timestamp(`${date} ${expectedTime || ""}`);
    const exactSlotTime = Number.isFinite(expectedAt) && timestamp(result.scheduledTime) === expectedAt;
    const exactPlatformSet = rows.length === expectedPlatforms.length &&
      new Set(rows.map(row => row?.platform).filter(hasId)).size === expectedPlatforms.length &&
      expectedPlatforms.every(platform => rows.some(row => row?.platform === platform));
    const uniqueIds = key => {
      const values = rows.map(row => row?.[key]);
      return values.every(hasId) && new Set(values).size === rows.length;
    };
    const completeReceipts = exactSlotTime && exactPlatformSet && uniqueIds("postSubmissionId") && uniqueIds("scheduleId");
    return expectedPlatforms.map(platform => {
      const matching = rows.filter(row => row?.platform === platform);
      const intendedAccount = String(process.env[`BLOTATO_${platform.toUpperCase()}_ACCOUNT_ID`] || "").trim();
      const receipt = matching.length === 1 ? matching[0] : null;
      const proof = completeReceipts && hasId(intendedAccount) && receipt?.accountId === intendedAccount &&
        receipt.confirmed === true && hasId(receipt.confirmationSource) &&
        ["scheduled", "published"].includes(String(receipt.status || "").toLowerCase());
      return { platform, scheduled: proof ? "confirmed" : "unverified", published: "unverified" };
    });
  }
  const response = result.zernioResponse;
  const post = response?.post || response?.existingPost || response?.item || response?.data?.post || response?.data?.existingPost || response?.data || response;
  const providerId = post?._id || post?.id || post?.postId;
  const providerTime = post?.scheduledFor || post?.scheduledAt || response?.scheduledFor;
  const providerScheduledTime = result.scheduledDateTime;
  const originalSlotTime = timestamp(`${date} ${expectedTime || ""}`);
  const requestedOriginalTime = Number.isFinite(originalSlotTime) && timestamp(providerScheduledTime) === originalSlotTime;
  const accepted = hasId(providerId) && Number.isFinite(originalSlotTime) && onDate(providerTime, date) &&
    timestamp(providerTime) === originalSlotTime && requestedOriginalTime &&
    ["scheduled", "published"].includes(String(post?.status || post?.state || post?.publishStatus).toLowerCase());
  const targets = list(result.targeting?.targetedAccounts);
  return expectedPlatforms.map(platform => {
    const accountIds = targets.filter(target => target.platform === platform).map(target => target.id || target.accountId).filter(hasId);
    const acceptedAccounts = list(post?.platforms).filter(platform => ["scheduled", "published"].includes(platform.status || post.status));
    const confirmed = accepted && accountIds.length > 0 && accountIds.every(id => acceptedAccounts.some(target =>
      (target.platform === platform || !target.platform) && (target.accountId?._id || target.accountId?.id || target.accountId) === id));
    return { platform, scheduled: confirmed ? "confirmed" : "unverified",
      published: publicationReceipts(result, provider, expectedPlatforms, analytics)
        .some(receipt => receipt.destination.startsWith(`${platform}:`)) ? "confirmed" : "unverified" };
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

function inspectSlot({ slot, date, expectedTime, result }, preparationDate, analytics, failed = false, observedAt) {
  if (result && observedAt) result = { ...result, publicationObservedAt: result.publicationObservedAt || observedAt };
  const provider = slot.startsWith("blotato-") ? "blotato" : "zernio";
  const targetTime = result?.scheduledTime || result?.scheduledDateTime;
  const matches = onDate(targetTime, date);
  const receiptPlatforms = provider === "blotato" ? list(result?.defaults?.channels) :
    list(result?.targeting?.targetedAccounts).map(target => target.platform);
  const configuredPlatforms = provider === "blotato" ?
    (process.env.BLOTATO_DEFAULT_CHANNELS || "instagram,youtube,tiktok,facebook").split(",").map(name => name.trim()) :
    getZernioRequiredPlatforms();
  const expectedPlatforms = [...new Set([...configuredPlatforms, ...receiptPlatforms].filter(hasId))];
  const platforms = platformEvidence(result, date, provider, expectedPlatforms, analytics, expectedTime);
  const rendered = matches && (provider === "blotato" ? hasId(result.visualId) && hasId(result.mediaUrl) : hasId(result.post?.content)) &&
    result?.dryRun !== true && result?.duplicatePrevented !== true;
  const targets = provider === "blotato" ? list(result?.posts).map(post => ({ platform: post.platform, id: post.accountId })) :
    list(result?.targeting?.targetedAccounts);
  const destinations = expectedPlatforms.flatMap(platform => {
    const ids = provider === "blotato"
      ? [String(process.env[`BLOTATO_${platform.toUpperCase()}_ACCOUNT_ID`] || "").trim()].filter(hasId)
      : targets.filter(target => target.platform === platform).map(target => target.id || target.accountId).filter(hasId);
    return ids.length ? [...new Set(ids)].map(id => `${platform}:${id}`) : [`${platform}:unverified-account`];
  });
  const scheduledAt = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(expectedTime || "") ? zonedDateTimeToUtcDate(`${date} ${expectedTime}`, ZONE).toISOString() : null;
  const post = providerPost(result);
  const providerIds = provider === "blotato" ? list(result?.posts).filter(row => hasId(row.postSubmissionId) && hasId(row.accountId))
    .map(row => ({ provider, id: row.postSubmissionId, destination: `${row.platform}:${row.accountId}`, platform: row.platform })) :
    hasId(post?._id || post?.id || post?.postId) ? [{ provider, id: post._id || post.id || post.postId,
      targets: targets.map(target => ({ platform: target.platform, accountId: target.id || target.accountId })).filter(target => hasId(target.accountId)) }] : [];
  return { key: `${date}:${slot}`, slot, provider, required: true, targetDate: date, preparationDate,
    expectedLocalTime: expectedTime || null, scheduledAt, destinations, providerIds,
    receipts: publicationReceipts(result, provider, expectedPlatforms, analytics),
    platformScope: "current-configuration-and-original-targets",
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

function qualityEvidence(result = {}) {
  const gate = value => value && typeof value === "object" ? { ok: value.ok ?? null, score: value.score ?? null,
    defects: list(value.defects).slice(0, 20), warnings: list(value.warnings).slice(0, 20) } : null;
  const recovery = value => value ? { sessionId: value.sessionId || null, visualId: value.visualId || null,
    attempt: value.attempt || null, replacementCount: value.replacementCount || null, reason: value.reason || null } : null;
  return { gates: Object.fromEntries(["blotatoShortGate", "zernioSocialGate", "phase5Gate", "renderedVideoQa", "finalGate"]
    .map(name => [name, gate(result[name])]).filter(([, value]) => value)),
    qualityAttempts: list(result.qualityAttempts).slice(0, 5).map(row => ({ attempt: row.attempt, ...gate(row) })),
    replacement: recovery(result.failedRenderReplacement), recovery: recovery(result.failedPublishRecovery),
    cost: result.creditBudget || result.cost || null, actualCreditsUsed: result.actualCreditsUsed || null,
    creditSourceOfTruth: result.creditSourceOfTruth || null, headroom: result.headroom || null };
}

function zernioScope(slot) {
  if (slot === "zernio-blog-social") return "blog-rss:daily";
  if (slot === "zernio-thursday-podcast-promo") return "podcast:thursday-promo";
  if (slot.startsWith("zernio-newsletter-promo-")) return `newsletter-promo:${slot.split("-").at(-1)}`;
  if (slot.startsWith("ebook-")) return `ebooks:${slot.slice(6)}`;
  if (slot.startsWith("quiz-")) return `quiz:${slot.slice(5)}`;
  if (slot.startsWith("mini-series-")) return `mini-series:${slot.slice(12)}`;
  return /^zernio-(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/.test(slot) ? `daily:${slot.slice(7)}` : null;
}

function attachRetainedZernioIdentities(slot, state) {
  if (slot.provider !== "zernio") return;
  for (const claim of list(state?.slotClaims)) {
    if (claim.scope !== zernioScope(slot.slot) || String(claim.scheduledDateTime || "").slice(0, 10) !== slot.targetDate) continue;
    const verification = claim.result?.scheduleVerification;
    const id = verification?.id || claim.result?.remoteId;
    const targets = list(claim.result?.expectedTargets || (verification?.targetReceipt?.hasExactTargets ? verification.targetReceipt.accounts : []))
      .map(row => ({ platform: row.platform, accountId: accountId(row.accountId) })).filter(row => hasId(row.platform) && hasId(row.accountId));
    if (!hasId(id) || !targets.length) continue;
    slot.providerIds.push({ provider: "zernio", id, targets });
    slot.leaseKeys = [...new Set([...list(slot.leaseKeys), claim.key].filter(hasId))];
    slot.destinations = [...new Set([...slot.destinations, ...targets.map(row => `${row.platform}:${row.accountId}`)])]
      .filter(destination => !destination.endsWith(":unverified-account") || !targets.some(row => destination === `${row.platform}:unverified-account`));
  }
}

export function reconcilePublishingEvidence({ period, mast, operations, jobs, zernio, analytics = [], observations = [], now = new Date() }) {
  const from = period?.fromDate;
  const to = period?.toDate;
  const days = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (![from, to].every(value => /^\d{4}-\d{2}-\d{2}$/.test(value || "")) || !Number.isInteger(days) || days < 0 || days > 45) {
    return { status: "unverified", slots: [], campaigns: [], limitations: ["No valid, bounded reporting period was supplied."] };
  }
  const receipts = new Map(list(operations?.receipts).map(receipt => [receipt.id, receipt]));
  const jobRecords = new Map(list(jobs?.jobs).map(job => [job.sessionId, job]));
  const jobResults = new Map(list(jobs?.jobs).map(job => [job.sessionId, job.result]));
  let slots = [];
  const campaigns = [];
  const inside = date => date >= from && date <= to;
  // Read the prior preparation week so a month boundary never drops a weekend
  // or weekly target. The target date, not the receipt timestamp, owns the row.
  for (let date = addDays(from, -6); date <= to; date = addDays(date, 1)) {
    const weekday = DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
    const window = `${weekday}-am`;
    const receipt = receipts.get(`${date}:${window}`);
    const tasks = [...list(receipt?.resumeResults), ...list(receipt?.results)];
    for (const [task, path] of OPERATION_WINDOWS[window] || []) {
      if (!/^\/(blotato|zernio)\//.test(path)) continue;
      const retained = tasks.filter(row => row.name === task && row.path === path);
      for (const outcome of retained.length ? retained : [null]) {
        const rawResult = outcome?.asyncJob?.result || (outcome?.sessionId && jobResults.get(outcome.sessionId)) || outcome?.result;
        const result = rawResult ? { ...rawResult,
          publicationObservedAt: outcome?.asyncJob?.updatedAt || jobRecords.get(outcome?.sessionId)?.updatedAt || receipt?.updatedAt } : rawResult;
        for (const expected of operationSlots(date, weekday, task, result)) {
          if (!inside(expected.date)) continue;
          const explicitFailure = expected.result?.failed === true ||
            (result === expected.result && outcome?.ok === false && outcome.retryable === false);
          const slot = inspectSlot(expected, date, analytics, explicitFailure, result?.publicationObservedAt);
          slot.jobSessions = [outcome?.sessionId || outcome?.asyncJob?.sessionId].filter(hasId);
          slot.attempts = [{ operationId: receipt?.id || `${date}:${window}`, attempt: receipt?.attempt || null,
            sessionId: slot.jobSessions[0] || null, scheduledTime: slot.scheduledTime, status: slot.status,
            ...qualityEvidence({ ...jobRecords.get(slot.jobSessions[0]), ...expected.result }) }];
          slots.push(slot);
        }
      }
    }
  }
  const mastRows = standaloneResults(mast);
  // A missing invocation remains an expected slot. MAST runs these four fixed
  // promotions; the optional mini-series has a separately evidenced disposition.
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const weekday = DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
    const job = ["monday", "wednesday", "friday"].includes(weekday) ? `zernio-newsletter-promo-${weekday}` :
      weekday === "thursday" ? "zernio-thursday-podcast-promo" : null;
    if (!job) continue;
    const rows = mastRows.filter(row => row.job === job && row.runKey?.includes(`:${date}:`));
    const expectedTime = weekday === "thursday" ? PODCAST_PROMO_CONFIG.publishTime : NEWSLETTER_PROMO_CONFIG.publishTimes[weekday];
    const matching = rows.map(row => row.asyncId ? jobResults.get(row.asyncId) : row.result).filter(Boolean);
    const result = matching.at(-1);
    slots.push(inspectSlot({ slot: job, date, expectedTime, result }, date, analytics, result?.failed === true,
      jobRecords.get(rows.at(-1)?.asyncId)?.updatedAt));
  }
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
          preparationDate, analytics, part.failed === true, jobRecords.get(row.asyncId)?.updatedAt));
      slots.push(...parts);
      if (parts.length || inside(preparationDate)) {
        const plan = list(zernio?.slotClaims).find(claim => claim.scope === "mini-series:weekly" && claim.scheduledDateTime === preparationDate &&
          claim.state === "completed")?.result;
        const disposition = result || plan;
        const skipped = disposition?.skipped === true && disposition.outcome === "no-suitable-topic";
        campaigns.push({ preparationDate, status: parts.length ? "observed" : skipped ? "not_applicable" : "unverified", parts: parts.length });
      }
    }
  }
  const retainedSlotClaims = list(zernio?.slotClaims).filter(claim =>
    claim.state === "completed" && hasId(claim.result?.remoteId) && !claim.result.rollbackFailed &&
    !claim.result.duplicatePrevented && inside(String(claim.scheduledDateTime || "").slice(0, 10))).length;
  const uniqueSlots = new Map();
  for (const slot of slots) {
    const old = uniqueSlots.get(slot.key);
    if (old) {
      slot.destinations = [...new Set([...old.destinations, ...slot.destinations])].filter(destination =>
        !destination.endsWith(":unverified-account") || ![...old.destinations, ...slot.destinations].some(value =>
          value.startsWith(destination.split(":")[0] + ":") && !value.endsWith(":unverified-account")));
      slot.providerIds.push(...old.providerIds);
      slot.receipts.push(...old.receipts);
      slot.jobSessions = [...new Set([...list(old.jobSessions), ...list(slot.jobSessions)])];
      slot.attempts = [...list(old.attempts), ...list(slot.attempts)];
    }
    uniqueSlots.set(slot.key, slot);
  }
  slots = [...uniqueSlots.values()];
  for (const slot of slots) {
    attachRetainedZernioIdentities(slot, zernio);
    for (const row of list(observations)) {
      if (row.slotKey !== slot.key || !slot.destinations.includes(row.destination) || !slot.providerIds.some(candidate =>
        candidate.provider === row.provider && candidate.id === row.providerId)) continue;
      if (row.status === "published" && hasId(row.postId) && publicationTimestamp(row.publishedAt)) slot.receipts.push(row);
    }
  }
  slots = projectPublishingSlots(slots, now);
  const publishingSlo = evaluatePublishingSlots(slots, now);
  return {
    schemaVersion: "social-publishing-outcomes/v1", observedAt: now.toISOString(), period,
    publishingSlo, operationWindows: operationCoverage(period, operations, now),
    status: slots.some(slot => slot.status === "scheduled" || slot.status === "failed" || slot.creation === "confirmed") ? "partial" : "unverified",
    slots: slots.sort((left, right) => left.targetDate.localeCompare(right.targetDate) || left.slot.localeCompare(right.slot)),
    campaigns, retainedSlotClaims,
    limitations: [
      "Expected recurring operation and promotion slots follow the current AIMS/MAST plan, including absent jobs and Friday weekend preparation.",
      "Missing historical configuration, exact receipts or native platform evidence leaves coverage unverified. Current configuration cannot prove historical applicability.",
      "A generated asset, HTTP acknowledgement, completed lease or duplicate flag alone cannot confirm scheduling or live publication.",
    ],
  };
}

export async function loadPublishingEvidence(report, read = async (key, options) => JSON.parse(await getObjectAsBuffer("metasystem", key, options)), options = {}) {
  // The operation store retains full asynchronous receipts. Give that bounded
  // store its own allowance while keeping the smaller state reads capped.
  const states = await Promise.allSettled(Object.entries(STATE_KEYS).map(([source, key]) =>
    read(key, { maxBytes: (source === "operations" ? 64 : 16) * 1024 * 1024 })));
  const evidence = Object.fromEntries(Object.keys(STATE_KEYS).map((key, index) => [key, states[index].status === "fulfilled" ? states[index].value : null]));
  const result = reconcilePublishingEvidence({ ...evidence, period: report?.period,
    analytics: list(report?.rawRows).map(row => ({ ...row, observedAt: row.observedAt || report.generatedAt })), ...options });
  const observedAt = options.now || new Date();
  return { ...result, sources: Object.fromEntries(Object.entries(evidence).map(([key, value]) => [key, value ? "available" : "unverified"])),
    sourceEvidence: Object.fromEntries(Object.entries(evidence).map(([source, value]) => {
      const dates = [value?.updatedAt, ...list(value?.receipts).map(row => row.updatedAt), ...list(value?.jobs).map(row => row.updatedAt)]
        .filter(publicationTimestamp).sort();
      const at = dates.at(-1) || null;
      return [source, { key: STATE_KEYS[source], observedAt: observedAt.toISOString(), evidenceAt: at,
        ageMs: at ? Math.max(0, observedAt.getTime() - Date.parse(at)) : null, status: value ? at ? "available" : "age-unverified" : "unavailable" }];
    })) };
}


export function evaluatePublishingSlots(slots, now = new Date()) {
  const invalid = slots.filter(slot => !publicationTimestamp(slot.scheduledAt) || !slot.destinations?.length);
  const valid = slots.filter(slot => !invalid.includes(slot));
  const result = assessSocialPublishingSlo(valid, now);
  return { ...result, expected: slots.length, scheduled: slots.filter(slot => slot.status === "scheduled").length,
    unavailableSlots: invalid.map(slot => ({ key: slot.key, reason: "original-schedule-or-destination-configuration-unavailable" })),
    status: invalid.length ? "unavailable" : result.due ? "observed" : "unavailable",
    // Invalid configuration cannot silently shrink the declared denominator.
    meetsObservedTarget: invalid.length ? null : result.meetsObservedTarget,
    unsuccessfulRate: invalid.length ? null : result.unsuccessfulRate,
    assessedSubsetUnsuccessfulRate: invalid.length ? result.unsuccessfulRate : null,
    denominatorComplete: invalid.length === 0, observedAt: now.toISOString() };
}

export function projectPublishingSlots(slots, now, observedAt = now.toISOString()) {
  return slots.map(slot => {
    const bound = { ...slot, receipts: list(slot.receipts).map(row => {
      const observed = row.observedAt || observedAt;
      const valid = publicationTimestamp(row.publishedAt) && publicationTimestamp(observed) &&
        Date.parse(observed) <= now.getTime() && Date.parse(row.publishedAt) <= Date.parse(observed);
      return { ...row, observedAt: observed, ...(valid ? {} : { status: "unverified", evidenceLimitation: "invalid-publication-time-at-observation" }) };
    }) };
    const assessment = evaluatePublishingSlots([bound], now);
    const publicationOutcome = assessment.unavailableSlots.length ? "unverified" :
      ["onTime", "late", "missingOrUnverified", "duplicate", "notDue", "notRequired"].find(key => assessment[key]) || "unverified";
    return { ...bound, publicationOutcome, platforms: list(slot.platforms).map(platform => {
      const destinations = slot.destinations.filter(destination => destination.startsWith(platform.platform + ":"));
      const receipts = bound.receipts.filter(row => destinations.includes(row.destination) && row.status === "published" &&
        publicationTimestamp(row.publishedAt) && Date.parse(row.observedAt) <= now.getTime());
      return { ...platform, published: destinations.length && destinations.every(destination => receipts.some(row => row.destination === destination))
        ? "confirmed" : "unverified", publicationReceipts: receipts };
    }) };
  });
}

export function projectOperationCoverage(windows, now) {
  const configured = Number(process.env.AIMS_OPERATION_STALE_AFTER_MS);
  const staleAfterMs = Number.isFinite(configured) && configured > 0 ? Math.min(24 * 3600000, Math.max(5 * 60000, configured)) : 30 * 60000;
  return list(windows).map(window => {
    const receipt = window.receiptState ? operationWindowPollStatus(window.receiptState, { nowMs: now.getTime(), staleAfterMs }) : null;
    return receipt ? { ...window, status: receipt.status, previousStatus: receipt.previousStatus || null } : window;
  });
}

function operationCoverage(period, operations, now) {
  const retained = new Map(list(operations?.receipts).map(receipt => [receipt.id, receipt]));
  const windows = [];
  for (let date = period.fromDate; date <= period.toDate; date = addDays(date, 1)) {
    const weekday = DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
    for (const suffix of ["am", "pm"]) {
      const window = `${weekday}-${suffix}`;
      if (!OPERATION_WINDOWS[window]) continue;
      const receipt = retained.get(`${date}:${window}`);
      const tasks = new Map([...list(receipt?.resumeResults), ...list(receipt?.results)].map(task => [task.name, task]));
      const configuredStale = Number(process.env.AIMS_OPERATION_STALE_AFTER_MS);
      const staleAfterMs = Number.isFinite(configuredStale) && configuredStale > 0 ?
        Math.min(24 * 3600000, Math.max(5 * 60000, configuredStale)) : 30 * 60000;
      const projection = receipt ? operationWindowPollStatus(receipt, { nowMs: now.getTime(), staleAfterMs }) : null;
      windows.push({ id: `${date}:${window}`, status: projection?.status || "unverified", previousStatus: projection?.previousStatus || null,
        receiptState: receipt ? { status: receipt.status, updatedAt: receipt.updatedAt, startedAt: receipt.startedAt,
          attempt: receipt.attempt, failures: receipt.failures, results: [] } : null,
        attempt: receipt?.attempt || null, startedAt: receipt?.startedAt || null, completedAt: receipt?.completedAt || null,
        tasks: OPERATION_WINDOWS[window].map(([name, path]) => {
          const task = tasks.get(name);
          const verified = task?.path === path && operationTaskSucceeded(task);
          return { name, path, sessionId: task?.sessionId || task?.asyncJob?.sessionId || null,
            status: verified ? "completed-receipt" : task ? "incomplete-receipt" : "unverified", servicePublication: "not-established-by-operation-receipt",
            semantics: name === "newsletter-send" ? "SMTP acceptance does not establish inbox delivery." :
              "Task-specific completion receipt; social publication is assessed separately.",
            evidence: { stage: task?.asyncJob?.stage || null, outcome: task?.asyncJob?.status || null,
              quality: task?.asyncJob?.result?.quality || task?.result?.quality || null,
              recovery: task?.reusedFromPreviousAttempt === true || task?.reused === true,
              cost: task?.asyncJob?.result?.cost || task?.result?.cost || null } };
        }) });
    }
  }
  return windows;
}
