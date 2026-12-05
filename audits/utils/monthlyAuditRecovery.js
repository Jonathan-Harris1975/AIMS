const policy = Object.freeze({
  website: { occurrence: 1, jobPrefix: "website", sessionPrefix: "AUD-WEBSITE-monthly", statusPath: "website" },
  aims: { occurrence: 2, jobPrefix: "aims", sessionPrefix: "content-master-monthly", statusPath: "content-master" },
});
const DAY = 86400000;
const LOST_ADMISSION_WAIT = 6 * 60 * 60 * 1000;
const RECOVERY_DAYS = new Set([1, 3, 8, 13]);
export function safeMonthlyAuditSession(kind, value) {
  if (typeof value !== "string") return false;
  if (kind === "website") return /^[A-Za-z0-9_-]{1,80}$/.test(value);
  return kind === "aims" && /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && !value.includes("..");
}

export function londonAuditDate(now = new Date()) {
  const pieces = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const { year, month, day, hour, minute } = Object.fromEntries(pieces.map(({ type, value }) => [type, value]));
  return { date: `${year}-${month}-${day}`, month: `${year}-${month}`, time: `${hour}:${minute}` };
}

function scheduledFriday(month, occurrence) {
  const first = new Date(`${month}-01T12:00:00Z`);
  return first.getTime() + ((5 + 7 - first.getUTCDay()) % 7 + (occurrence - 1) * 7) * DAY;
}

export function monthlyAuditTrigger(kind, { key, auditMonth, recovery = false, now = new Date() }) {
  const p = policy[kind];
  if (!p) return null;
  const local = londonAuditDate(now);
  const prefix = `${p.jobPrefix}-audit-${recovery ? "recovery-" : ""}pipeline:Europe/London:`;
  if (!String(key || "").startsWith(prefix)) return null;
  const match = /^(\d{4}-\d{2}-\d{2}):((?:[01]\d|2[0-3]):[0-5]\d)$/.exec(key.slice(prefix.length));
  if (!match || match[1] !== local.date || (recovery && auditMonth !== local.month)) return null;
  const offset = (Date.parse(`${local.date}T12:00:00Z`) - scheduledFriday(local.month, p.occurrence)) / DAY;
  if (recovery ? (!RECOVERY_DAYS.has(offset) || match[2] !== "21:30" || local.time < "21:30" || local.time > "23:30") : (offset !== 0)) return null;
  return { kind, month: local.month, recovery, slot: local.date, now };
}

export function isVerifiedMonthlyCompletion(kind, job) {
  if (job?.status !== "completed") return false;
  const website = kind === "website";
  const evidence = website ? job : job.result;
  const dispatch = evidence?.ramsDispatch;
  const pipeline = website ? "website" : "content";
  const completion = dispatch?.completion;
  const expectedKey = website ? evidence?.finalReportKeys?.json : dispatch?.auditJsonKey;
  if (!expectedKey || completion?.auditJsonKey !== expectedKey || !dispatch?.runId || dispatch.status !== "completed" || completion?.runId !== dispatch.runId ||
      completion.pipeline !== pipeline || completion.status !== "completed" || !Array.isArray(completion.batches) ||
      !Array.isArray(completion.manualReview) || completion.manualReview.length ||
      (!completion.batches.length && completion.completionBasis !== "no actionable findings") ||
      completion.batches.some(batch => batch?.status !== "verified" || !/^[a-f0-9]{40}$/.test(batch.mergeSha || "") ||
        !/^[a-f0-9]{40}$/.test(batch.verification?.deployedSha || "") ||
        !batch.verification?.regressionTestPath || !batch.verification?.productionCheck)) return false;
  if (String(evidence.synthesisState).toLowerCase() !== "complete") return false;
  return website
    ? Boolean(evidence.sourceStageHealth?.ok === true && evidence.finalReportPdfUrl && evidence.finalReportHtmlUrl && evidence.finalReportJsonUrl)
    : Boolean(evidence.sourceRefresh?.freshnessLocked === true && evidence.reportUrl && evidence.reportHtmlUrl && evidence.reportJsonUrl);
}

function receipt(kind, sessionId, job, extra = {}) {
  const status = job?.status === "completed" && !isVerifiedMonthlyCompletion(kind, job) ? "failed" : job?.status || "queued";
  return {
    ok: status !== "failed",
    accepted: true,
    sessionId,
    status,
    statusUrl: `/audits/${policy[kind].statusPath}/jobs/${encodeURIComponent(sessionId)}`,
    ...extra,
  };
}

function checkedState(state, kind, month) {
  if (!state) return { kind, month, attempts: [], actions: [] };
  if (state.kind !== kind || state.month !== month || !Array.isArray(state.attempts) ||
      state.attempts.length > 2 || state.attempts.some(a => !safeMonthlyAuditSession(kind, a?.sessionId) ||
      !Number.isFinite(Date.parse(a.createdAt))) ||
      !Array.isArray(state.actions) || state.actions.length > RECOVERY_DAYS.size ||
      state.actions.some(a => !safeMonthlyAuditSession(kind, a?.sessionId) || !/^\d{4}-\d{2}-\d{2}$/.test(a.slot || ""))) {
    throw Object.assign(new Error("Monthly audit recovery ledger is invalid; refusing to launch work"), { code: "INVALID_MONTHLY_AUDIT_LEDGER" });
  }
  return state;
}

// List/get and start methods refer to existing authenticated audit machinery.
// The ETag guard is persisted BEFORE a paid runner or resumed handoff is called.
export async function coordinateMonthlyAudit(trigger, { store, findLegacy, getJob, start, recoverPublished }) {
  const { kind, month, recovery, slot, now } = trigger;
  if (!policy[kind]) throw new Error(`Unknown monthly audit kind: ${kind}`);
  for (let contention = 0; contention < 6; contention += 1) {
    const record = await store.read(kind, month);
    const state = checkedState(record?.state, kind, month);
    const write = (value) => store.compareAndSet(kind, month, record?.etag, value);
    const attempt = state.attempts.at(-1);
    if (!attempt) {
      const legacy = await findLegacy(month);
      const sessionId = legacy?.sessionId || `${policy[kind].sessionPrefix}-${month}-1`;
      if (!safeMonthlyAuditSession(kind, sessionId)) throw new Error("Invalid monthly audit session identity");
      const attempts = [{ sessionId, createdAt: now.toISOString(), adopted: Boolean(legacy) }];
      if (!await write({ ...state, attempts })) continue;
      if (legacy) continue;
      return receipt(kind, sessionId, await start(sessionId, month), { started: true });
    }
    const { sessionId } = attempt;
    const job = await getJob(sessionId, { recovery });
    if (!recovery || isVerifiedMonthlyCompletion(kind, job) ||
        (!job && !attempt.adopted && now - Date.parse(attempt.createdAt) < LOST_ADMISSION_WAIT)) {
      return receipt(kind, sessionId, job, { reused: true });
    }

    // A stable report or exact accepted dispatch must be resumed in place,
    // even after a missing job snapshot; it is never grounds for a source replay.
    if (!state.actions.some(action => action.slot === slot)) {
      const operation = await recoverPublished.inspect(sessionId, month, job);
      if (operation?.startsWith("hold-")) {
        return receipt(kind, sessionId, job || { status: "failed" }, { recoveryHeld: operation });
      }
      if (operation) {
        if (!await write({ ...state, actions: [...state.actions, { sessionId, slot, operation }] })) continue;
        try {
          return receipt(kind, sessionId, await recoverPublished.run(operation, sessionId, month, job), { recovery: operation });
        } catch (error) {
          // Roll back the action on run() failure so the slot can be retried.
          // Read fresh state and remove the action we just added.
          const freshRecord = await store.read(kind, month);
          const freshState = checkedState(freshRecord?.state, kind, month);
          const rolledBack = freshState.actions.filter(a => !(a.sessionId === sessionId && a.slot === slot && a.operation === operation));
          if (rolledBack.length !== freshState.actions.length) {
            await store.compareAndSet(kind, month, freshRecord?.etag, { ...freshState, actions: rolledBack });
          }
          throw error;
        }
      }
    }
    if (state.actions.some(action => action.slot === slot) || (job && !["failed", "completed"].includes(job.status))) {
      return receipt(kind, sessionId, job, { reused: true });
    }
    // Only one full re-run per month, and only after verified terminal failure
    // or a durable admission that never produced a job before its grace elapsed.
    // No elapsed timeout may overwrite a live/running job.
    const evidenceForDispatch = kind === "website" ? job : job?.result;
    if (state.attempts.length >= 2 || evidenceForDispatch?.ramsDispatch?.runId) {
      return receipt(kind, sessionId, job || { status: "failed" }, { recoveryExhausted: true });
    }
    const next = `${policy[kind].sessionPrefix}-${month}-2`;
    if (!await write({ ...state, attempts: [...state.attempts, { sessionId: next, createdAt: now.toISOString() }],
      actions: [...state.actions, { sessionId: next, slot, operation: "full-retry" }] })) continue;
    return receipt(kind, next, await start(next, month), { started: true, recovery: "full-retry" });
  }
  throw Object.assign(new Error("Monthly audit admission contended; no unclaimed work will be started"), { code: "MONTHLY_AUDIT_LEDGER_CONTENTION" });
}
