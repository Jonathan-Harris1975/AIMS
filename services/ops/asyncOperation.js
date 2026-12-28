import { confirmedPodcastRssReceipt } from "../podcast/pipelineOutcome.js";
function normalise(value) {
  return value === undefined || value === null ? "" : String(value).trim();
}

const LONG_CHILD_OBSERVATION_MS = 6 * 60 * 60_000;
// Match MAST's Blotato observer: the normal hour-long render has another
// 15 minutes for QA and receipts, but cannot hold the other content lanes.
const BLOTATO_CHILD_OBSERVATION_MS = 75 * 60_000;

export function operationAsyncTimeoutMs(path, configured = process.env.AIMS_OPERATION_ASYNC_JOB_TIMEOUT_MS) {
  const input = Number(configured || LONG_CHILD_OBSERVATION_MS);
  const budget = Number.isFinite(input) ? Math.max(60_000, input) : LONG_CHILD_OBSERVATION_MS;
  return normalise(path).startsWith("/blotato/") ? Math.min(budget, BLOTATO_CHILD_OBSERVATION_MS) : budget;
}

const PODCAST_POST_PUBLICATION_ISSUES = new Set([
  "website-rebuild",
  "editorial-brief-handoff",
  "comms-publication-handoff",
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms || 0))));
}

export function extractAsyncStatusUrl(payload) {
  return normalise(payload?.statusUrl || payload?.job?.statusUrl) || null;
}

export function assessAsyncOperationPayload(payload) {
  const job = payload?.job && typeof payload.job === "object" ? payload.job : payload;
  const status = normalise(job?.status || payload?.status).toLowerCase();
  const result = job?.result ?? payload?.result ?? null;
  const resultFailed = Boolean(
    job?.ok === false
    || result?.ok === false
    || result?.failed === true
    || result?.quarantined === true
    || result?.partialFailure === true
    || result?.partial === true
  );

  if (["completed", "succeeded", "success"].includes(status)) {
    return { terminal: true, ok: !resultFailed, status, result };
  }

  if (["failed", "cancelled", "canceled", "quarantined", "completed-with-failures"].includes(status)) {
    return { terminal: true, ok: false, status, result };
  }

  if (["queued", "accepted", "running", "pending", "processing", "rendering", "scheduled"].includes(status)) {
    return { terminal: false, ok: null, status, result };
  }

  return { terminal: false, ok: null, status, result, unknown: true };
}

export function assessAsyncTaskOutcome(path, asyncJob = {}) {
  if (asyncJob?.ok === true) {
    return { ok: true, warning: false, nonRetryablePartialPublication: false };
  }

  const terminalStatus = normalise(asyncJob?.status).toLowerCase();
  if (normalise(path) !== "/podcast/run" || !["completed", "failed"].includes(terminalStatus)) {
    return { ok: false, warning: false, nonRetryablePartialPublication: false };
  }

  const result = asyncJob?.result;
  const issues = Array.isArray(result?.issues) ? result.issues : [];
  const episodeUrl = normalise(result?.rss?.result?.episode?.url);
  const rssPublished = Boolean(
    result?.rss?.ok === true
    && result?.rss?.result?.ok !== false
    && /^https:\/\//i.test(episodeUrl)
  );
  // Actual route records partial publication as a failed job. Accept only
  // exact episode identity in that case, never an arbitrary successful URL.
  const receiptVerified = terminalStatus === "completed" || confirmedPodcastRssReceipt(result);
  const postPublicationOnly = issues.length > 0 && issues.every((issue) =>
    PODCAST_POST_PUBLICATION_ISSUES.has(normalise(issue?.stage).toLowerCase())
  );

  if (rssPublished && receiptVerified && result?.partialFailure === true && postPublicationOnly) {
    return {
      // Once the RSS item is live the publication is irreversible. Re-running
      // the full Friday pipeline is the wrong recovery action for a failed site
      // rebuild or Comms Hub hand-off; those are reconciled separately.
      ok: true,
      warning: true,
      nonRetryablePartialPublication: true,
      episodeUrl,
      issues,
    };
  }

  return { ok: false, warning: false, nonRetryablePartialPublication: false };
}

async function fetchStatus(url, { fetchImpl, headers, requestTimeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = { raw: text.slice(0, 1000) }; }
    if (!response.ok) {
      const error = new Error(`Async operation status returned HTTP ${response.status}`);
      error.statusCode = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

function retryablePollError(error, { elapsedMs = 0, notFoundGraceMs = 120_000 } = {}) {
  const status = Number(error?.statusCode || error?.status || 0);
  if (!status) return true;
  if (status === 404) return elapsedMs <= notFoundGraceMs;
  return [408, 409, 425, 429].includes(status) || status >= 500;
}

export async function waitForAsyncOperation({
  baseUrl,
  statusUrl,
  token,
  fetchImpl = fetch,
  pollIntervalMs = 15_000,
  timeoutMs = LONG_CHILD_OBSERVATION_MS,
  requestTimeoutMs = 60_000,
  maxConsecutiveErrors = 8,
  notFoundGraceMs = 120_000,
  onPoll = null,
  expectedEventId = null,
} = {}) {
  const resolvedStatusUrl = new URL(statusUrl, `${normalise(baseUrl).replace(/\/+$/, "")}/`).toString();
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(1_000, Number(timeoutMs || 0));
  const remainingMs = () => Math.max(0, deadline - Date.now());
  const sleepWithinBudget = (ms) => sleep(Math.min(ms, remainingMs()));
  const requestBudgetMs = Math.max(1_000, Number(requestTimeoutMs || 60_000));
  const errorBudget = Math.max(1, Number(maxConsecutiveErrors || 1));
  let polls = 0;
  let pollErrors = 0;
  let consecutiveErrors = 0;

  while (Date.now() < deadline) {
    let payload;
    try {
      payload = await fetchStatus(resolvedStatusUrl, {
        fetchImpl, headers, requestTimeoutMs: Math.min(requestBudgetMs, remainingMs()),
      });
      consecutiveErrors = 0;
    } catch (error) {
      pollErrors += 1;
      consecutiveErrors += 1;
      const elapsedMs = Date.now() - startedAt;
      const retryable = retryablePollError(error, { elapsedMs, notFoundGraceMs });
      onPoll?.({
        polls,
        pollErrors,
        consecutiveErrors,
        statusUrl: resolvedStatusUrl,
        error,
        retryable,
      });
      if (!remainingMs()) break;
      if (!retryable || consecutiveErrors > errorBudget) {
        error.statusUrl = resolvedStatusUrl;
        error.pollErrors = pollErrors;
        error.consecutiveErrors = consecutiveErrors;
        throw error;
      }
      const backoff = Math.min(
        Math.max(500, Number(pollIntervalMs || 0)) * Math.max(1, consecutiveErrors),
        60_000,
      );
      await sleepWithinBudget(backoff);
      continue;
    }

    if (!remainingMs()) break;
    polls += 1;
    // A recovered podcast uses the same session ID. Ignore the persisted
    // failure from the previous attempt until this execution's job appears.
    const childJob = payload?.job && typeof payload.job === "object" ? payload.job : payload;
    if (expectedEventId && String(childJob?.eventId || "") !== String(expectedEventId)) {
      onPoll?.({ polls, pollErrors, statusUrl: resolvedStatusUrl, staleEventId: true });
      await sleepWithinBudget(pollIntervalMs);
      continue;
    }
    const assessment = assessAsyncOperationPayload(payload);
    onPoll?.({ polls, pollErrors, statusUrl: resolvedStatusUrl, payload, assessment });

    if (assessment.terminal) {
      return {
        ...assessment,
        polls,
        pollErrors,
        statusUrl: resolvedStatusUrl,
        payload,
      };
    }

    if (assessment.unknown) {
      const error = new Error("Async operation status response omitted a recognised job status");
      error.payload = payload;
      error.statusUrl = resolvedStatusUrl;
      throw error;
    }

    await sleepWithinBudget(pollIntervalMs);
  }

  const error = new Error(`Async operation exceeded ${timeoutMs}ms timeout`);
  error.code = "AIMS_OPERATION_ASYNC_TIMEOUT";
  error.statusUrl = resolvedStatusUrl;
  error.pollErrors = pollErrors;
  throw error;
}

export default {
  extractAsyncStatusUrl,
  assessAsyncOperationPayload,
  assessAsyncTaskOutcome,
  waitForAsyncOperation,
};
