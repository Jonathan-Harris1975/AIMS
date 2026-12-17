import { claimDurableLease, releaseDurableLease } from "../shared/utils/durableLease.js";
import { getObjectAsText, putPrivateJson, parseR2Reference, listObjects } from "../shared/utils/r2-client.js";
import { hasDurableStateEnv } from "../shared/utils/durableStateEnv.js";
import { listKdpEbooks } from "./catalogue.js";
import { readKdpAuditReport, readKdpMetadataSnapshot, persistKdpMetadata } from "./storage.js";
import { syncAllBookMetadata } from "./engine/kdpMetadata.ts";
import { isCompleteKdpMetadataSnapshot } from "./engine/metadataStore.ts";
import { discoverBookResearch } from "./researchDiscovery.js";
import { captureCompetitorEvidence } from "./researchEvidence.js";
import { draftOptimisation } from "./optimisationProposal.js";
import { inWeeklyWindow, isMondayClosureWindow, londonTime, selectWeeklyBatch } from "./weeklyResearch.js";

import { queueOptimisation, runOptimisationUpdates } from "./optimisationUpdates.js";

const KEY = "research/weekly/state.json";

export function londonWeek(date) {
  const local = londonTime(date);
  const day = new Date(Date.UTC(Number(local.year), Number(local.month) - 1, Number(local.day)));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

// A fixed UTC Monday anchor creates stable, non-overlapping 28-day cycles.
export function reviewCycle(date) {
  const monday = londonWeek(date);
  const weeks = Math.floor((Date.parse(monday + "T00:00:00Z") - Date.parse("2026-10-26T00:00:00Z")) / (7 * 86400000));
  const start = new Date(Date.parse("2026-10-26T00:00:00Z") + Math.floor(weeks / 4) * 28 * 86400000);
  return start.toISOString().slice(0, 10);
}

export function validMondayAudit(report, now) {
  if (!report || report.mode !== "public" || report.ok !== true || report.complete !== true) return false;
  const created = new Date(report.createdAt);
  const completed = new Date(report.completedAt);
  if (!Number.isFinite(created.getTime()) || !Number.isFinite(completed.getTime()) || completed > now || completed < created) return false;
  return londonWeek(created) === londonWeek(now) && inWeeklyWindow(created, "audit");
}

async function readJson(key) {
  try { return JSON.parse(await getObjectAsText("kdp", key)); }
  catch (error) {
    if (error?.name === "NoSuchKey" || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

export async function readWeeklyResearchState() { return readJson(KEY); }

export async function latestAudit(now, { readPointer = () => readJson("audit/reports/latest.json"),
  readReport = readKdpAuditReport, listReports = listObjects } = {}) {
  const pointer = await readPointer();
  const parsed = pointer?.reportRef && parseR2Reference(pointer.reportRef);
  if (parsed?.key?.startsWith("audit/reports/")) {
    const latest = await readReport(parsed.key);
    if (validMondayAudit(latest, now)) return latest;
  }
  // Other audit modes can replace latest.json; inspect this week's Monday
  // reports instead of discarding a valid public audit.
  const monday = londonWeek(now);
  const objects = await listReports("kdp", `audit/reports/${monday}/`);
  const reports = [];
  for (const object of objects) {
    const report = await readReport(object.key);
    if (validMondayAudit(report, now)) reports.push(report);
  }
  reports.sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
  return reports[0] || null;
}

function batchSize(env) {
  const value = Number(env.KDP_RESEARCH_BATCH_SIZE || 15);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) throw new Error("KDP_RESEARCH_BATCH_SIZE must be between 1 and 100");
  return value;
}

const MAX_TECHNICAL_ATTEMPTS_PER_BOOK = 2;
const METADATA_RETRY_MS = 4 * 3600000;
const MAX_METADATA_ATTEMPTS = 4;
const SHARED_METADATA_RETRY_MS = 30 * 60_000;
const SHARED_METADATA_MAX_AGE_MS = 8 * 3600000;

function usableMetadata(snapshot, now) {
  const stamp = Date.parse(snapshot?.syncedAt || "");
  return isCompleteKdpMetadataSnapshot(snapshot) && Number.isFinite(stamp) &&
    stamp <= +now && +now - stamp <= SHARED_METADATA_MAX_AGE_MS;
}
const VERIFIED_UPDATE = new Set(["publication_verified", "catalogue_updated", "website_pending", "complete"]);
const EVIDENCE_HOLDS = new Set(["legacy_keyword_evidence_unverified", "mixed_keyword_evidence_unverified"]);
const TERMINAL_UPDATE_FAILURE = new Set(["conflict", "expired", "needs_attention", "price_cooldown", ...EVIDENCE_HOLDS]);
const OBSERVED_UPDATE_STAGES = new Set([...VERIFIED_UPDATE, ...TERMINAL_UPDATE_FAILURE,
  "prepared", "submitting", "submitted", "submission_uncertain"]);

function metadataRetryReason(proposal) {
  const blocked = proposal?.status === "blocked" ? proposal.reason : null;
  return ["kdp_identity_unmatched", "kdp_identity_ambiguous", "metadata_stale", "metadata_snapshot_unavailable", "live_listing_unverified"].includes(blocked)
    ? blocked : null;
}

function retainedResearch(result) {
  const { optimisation: _proposal, update: _update, updateDispatch: _dispatch, ...research } = result;
  return research;
}

function seedMetadataRetries(state, now) {
  state.metadataRecovery ||= {};
  for (const result of state.results || []) {
    const reason = metadataRetryReason(result.optimisation);
    if (!reason || result.update?.key || state.metadataRecovery[result.ebookId] ||
        !Number.isSafeInteger(result.ebookId) || result.ebookId < 1 || !result.trendSources) continue;
    state.metadataRecovery[result.ebookId] = {
      research: retainedResearch(result), reason, stage: "awaiting_metadata", attempts: 0,
      nextRetryAt: now.toISOString(),
    };
  }
}

function reconcileUpdateEvidence(state, outcome) {
  if (!Array.isArray(outcome?.results)) return;
  const byKey = new Map(outcome.results.filter((row) => row?.key).map((row) => [row.key, row]));
  // Preserve the last observed stage across ticks (the update worker may have no work).
  for (const result of state.results || []) {
    const row = byKey.get(result.update?.key);
    if (!row) continue;
    const status = EVIDENCE_HOLDS.has(row.status) ? row.status : row.intentStatus || row.status;
    if (typeof row.publicationVerified === "boolean") result.update.publicationVerified = row.publicationVerified;
    else if (VERIFIED_UPDATE.has(status)) result.update.publicationVerified = true;
    if (OBSERVED_UPDATE_STAGES.has(status)) result.update.observedStatus = status;
    if (status === "needs_attention" && row.reason === "mixed_metadata_pricing_requires_separate_intents") {
      result.update.reason = row.reason;
    }
  }
}

function summariseState(state) {
  const items = state.results || [];
  const recovery = Object.values(state.metadataRecovery || {});
  const queued = items.filter((item) => item.update?.status === "prepared" || item.update?.key);
  const updateStatus = (item) => item.update.observedStatus || item.update.status;
  const verified = (item) => item.update.publicationVerified === true ||
    (item.update.publicationVerified === undefined && VERIFIED_UPDATE.has(updateStatus(item)));
  const verifiedPublications = queued.filter(verified).length;
  const awaitingVerification = queued.filter((item) => !verified(item) &&
    !TERMINAL_UPDATE_FAILURE.has(updateStatus(item))).length;
  return {
    researchComplete: (state.pending || []).length === 0,
    metadataRetriesPending: recovery.filter((item) => item.stage !== "needs_attention").length,
    metadataRetryExhausted: recovery.filter((item) => item.stage === "needs_attention").length,
    verifiedPublications, awaitingVerification,
    updateFailures: queued.filter((item) => TERMINAL_UPDATE_FAILURE.has(updateStatus(item))).length,
    listingUpdates: verifiedPublications,
  };
}

function completionStatus(summary, completeStatus = "complete") {
  return !summary.researchComplete ? "pending"
    : summary.metadataRetriesPending || summary.metadataRetryExhausted ? "optimisation_blocked"
    : summary.awaitingVerification ? "optimisation_verification_pending"
    : summary.updateFailures ? "optimisation_update_failed" : completeStatus;
}

// Persist identifiers, not provider text or source snippets, in operational failure records.
export function researchFailureDetail(error, stage) {
  const code = String(error?.code || error?.name || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) || 'unknown';
  const status = Number(error?.statusCode ?? error?.status);
  const sanitise = (value) => String(value || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
  return { stage, code, ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { httpStatus: status } : {}),
    ...(error?.freeFailure ? { freeFailure: sanitise(error.freeFailure) } : {}),
    ...(error?.paidFailure ? { paidFailure: sanitise(error.paidFailure) } : {}) };
}

export function countTechnicalFailures(results = []) {
  return results.filter((result) => result.optimisation?.technical === true ||
    (result.updateDispatch?.ok === false && result.update?.publicationVerified !== true &&
     !VERIFIED_UPDATE.has(result.update?.observedStatus))).length;
}

export async function runResearchTick({
  now = () => new Date(), env = process.env, readState = () => readJson(KEY),
  writeState = (state) => putPrivateJson("kdp", KEY, state),
  archive = (week, state) => putPrivateJson("kdp", `research/weekly/${week}.json`, state),
  getAudit = latestAudit, getBooks = listKdpEbooks, discover = discoverBookResearch, captureEvidence = captureCompetitorEvidence,
  getMetadata = readKdpMetadataSnapshot, refreshMetadata = syncAllBookMetadata, saveMetadata = persistKdpMetadata,
  draft = draftOptimisation, queueUpdate = queueOptimisation, updateTick = runOptimisationUpdates,
  claim = claimDurableLease, release = releaseDurableLease,
} = {}) {
  const started = now();
  if (!inWeeklyWindow(started, "update")) return { status: "outside_window" };
  if (!env.TAVILY_SEARCH_API) return { status: "search_not_configured" };
  if (!hasDurableStateEnv(env) || ["local", "file", "filesystem"].includes(String(env.STATE_BACKEND || "").toLowerCase())) return { status: "durable_state_not_configured" };
  const acquired = await claim({ namespace: "kdp-research", key: "weekly-research-worker", pendingTtlMs: 60 * 60 * 1000 });
  if (!acquired.claimed) return { status: "already_running" };
  try {
    if (acquired.lease.backend !== "r2") return { status: "durable_state_not_configured" };
    const week = londonWeek(started);
    const cycle = reviewCycle(started);
    const state = await readState() || { cursor: 0 };
    // "completed" remains the legacy research-plan flag. Persist a distinct
    // outcome so a drained search queue cannot be mistaken for published edits.
    const refreshCompletion = () => {
      const summary = summariseState(state);
      state.completion = { ...summary, status: completionStatus(summary) };
    };
    const persist = async () => { refreshCompletion(); await writeState(state); };
    const archiveState = async (archiveWeek) => { refreshCompletion(); await archive(archiveWeek, state); };
    seedMetadataRetries(state, started);
    const updateOutcome = await updateTick({ trackedKeys: (state.results || []).map((row) => row.update?.key).filter(Boolean) });
    reconcileUpdateEvidence(state, updateOutcome);
    if (state.week !== week) {
      const audit = await getAudit(started);
      if (!validMondayAudit(audit, started)) return { status: "monday_audit_unavailable" };
      if (state.week && !state.completed) await archiveState(state.week);
      const currentCatalogue = await getBooks();
      const limit = batchSize(env);
      const selection = selectWeeklyBatch(currentCatalogue.filter((book) => !state.metadataRecovery[book.ebookId]),
        state.cursor || 0, limit);
      if (!selection.books.length && !Object.keys(state.metadataRecovery).length) return { status: "no_eligible_books" };
      // Resume unfinished work first. Retest up to 20% of the last batch's
      // technical failures so one broken title cannot starve the whole catalogue.
      const byId = new Map(currentCatalogue.map((item) => [item.ebookId, item]));
      const carryPending = (state.pending || []).map((item) => byId.get(item.ebookId)).filter(Boolean);
      // A queued update with a dispatch failure stays with the separate durable
      // update worker; do not create another weekly proposal for a possibly
      // submitted title merely because its dispatch acknowledgement was lost.
      const failed = (state.results || []).filter((item) => item.optimisation?.technical === true)
        .map((item) => byId.get(item.ebookId)).filter(Boolean)
        .slice(0, Math.max(1, Math.ceil(limit / 5)));
      const next = new Map();
      for (const item of [...carryPending, ...failed, ...selection.books]) {
        if (next.size >= limit) break;
        if (Number.isSafeInteger(item.ebookId) && item.ebookId > 0 && !state.metadataRecovery[item.ebookId]) next.set(item.ebookId, item);
      }
      state.week = week;
      state.cycle = cycle;
      state.auditRunId = audit.runId;
      state.pending = [...next.values()];
      state.auditEvidence = (audit.publicAudit?.listings || []).map((row) => ({
        ebookId: row.ebookId, publicListing: row.publicListing,
      }));
      state.results = [];
      // A rollover is not permission to repeat a reserved search or draft.
      const resumed = next.get(state.inProgress?.ebookId);
      const preserveCheckpoint = resumed && (!state.inProgress.asin || resumed.asin === state.inProgress.asin);
      if (!preserveCheckpoint) state.inProgress = null;
      if (!state.technicalRetry || !next.has(state.technicalRetry.ebookId)) state.technicalRetry = null;
      state.lastTechnicalFailure = null;
      state.completed = false;
      await persist();
    }
    // The authenticated browser engine owns the distributed account lease.
    // A shared snapshot outage must never exhaust individual title budgets.
    let checkedMetadata;
    let metadataChecked = false;
    const ensureMetadata = async () => {
      if (metadataChecked) return checkedMetadata;
      metadataChecked = true;
      try {
        const cached = await getMetadata();
        if (usableMetadata(cached, now())) {
          checkedMetadata = cached;
          delete state.sharedMetadataRecovery;
          return cached;
        }
        if (+now() < Date.parse(state.sharedMetadataRecovery?.nextRetryAt || "")) return null;
        // Persist the cooldown before browser access, including across restarts.
        state.sharedMetadataRecovery = { status: "refreshing", nextRetryAt: new Date(+now() + SHARED_METADATA_RETRY_MS).toISOString() };
        await persist();
        const refreshed = await refreshMetadata();
        if (!usableMetadata(refreshed, now())) throw Object.assign(new Error("Incomplete metadata"), { code: "metadata_snapshot_incomplete" });
        const ref = await saveMetadata(refreshed);
        const stored = await getMetadata();
        if (!ref || !usableMetadata(stored, now()) || stored.syncedAt !== refreshed.syncedAt) {
          throw Object.assign(new Error("Metadata persistence not verified"), { code: "metadata_snapshot_persistence_unverified" });
        }
        checkedMetadata = stored;
        delete state.sharedMetadataRecovery;
        await persist();
        return stored;
      } catch (error) {
        state.sharedMetadataRecovery = { status: "unavailable", failure: researchFailureDetail(error, "shared_metadata_refresh"),
          nextRetryAt: new Date(+now() + SHARED_METADATA_RETRY_MS).toISOString() };
        await persist();
        return null;
      }
    };
    // Do not rerun search or competitor capture for a title whose saved evidence
    // was blocked only by identity/metadata. Prior completed weekly records are
    // migrated in place, including the original evidence and exact ebook IDs.
    const hasDueRetry = () => Object.entries(state.metadataRecovery).some(([, item]) =>
      item.stage !== "needs_attention" && +now() >= Date.parse(item.nextRetryAt));
    const retry = !state.pending?.length && Object.entries(state.metadataRecovery).find(([, item]) =>
      item.stage !== "needs_attention" && +started >= Date.parse(item.nextRetryAt));
    if (retry) {
      const [id, entry] = retry;
      const currentBook = (await getBooks()).find((item) => item.ebookId === Number(id));
      const evidence = state.auditEvidence?.find((row) => row.ebookId === Number(id))
        || (await getAudit(started))?.publicAudit?.listings?.find((row) => row.ebookId === Number(id));
      const pendingProposal = entry.stage === "ready_to_queue";
      if (!currentBook || entry.stage === "proposal_running" || entry.research.asin !== currentBook.asin) {
        entry.reason = !currentBook ? "catalogue_title_unavailable"
          : entry.stage === "proposal_running" ? "previous_proposal_outcome_unknown" : "saved_research_identity_changed";
        entry.stage = "needs_attention";
      } else {
        try {
          if (!pendingProposal) {
            const metadata = await ensureMetadata();
            if (!metadata) {
              entry.reason = "metadata_snapshot_unavailable";
              entry.nextRetryAt = state.sharedMetadataRecovery?.nextRetryAt || new Date(+now() + SHARED_METADATA_RETRY_MS).toISOString();
              await persist();
              const summary = summariseState(state);
              return { status: "optimisation_blocked", week, cycle, ...summary,
                sharedMetadataRecovery: state.sharedMetadataRecovery, proposalCounts: countProposals(state.results) };
            }
            entry.attempts += 1;
            entry.stage = "proposal_running";
            await persist();
            const markets = entry.research.competitorEvidence?.markets || {};
            const safeEvidence = Object.values(markets).some((market) => market.status === "blocked") ? {
              ...entry.research, competitorEvidence: {
                ...entry.research.competitorEvidence,
                markets: Object.fromEntries(Object.entries(markets).map(([market, value]) => [market, { ...value, listings: [] }])),
              },
            } : entry.research;
            entry.proposal = await draft(currentBook, safeEvidence, metadata, { now: started, liveListing: evidence });
            entry.reason = metadataRetryReason(entry.proposal);
            entry.stage = entry.reason ? "awaiting_metadata" : "ready_to_queue";
            await persist();
          }
          if (entry.reason && entry.stage === "awaiting_metadata") {
            if (entry.attempts >= MAX_METADATA_ATTEMPTS) entry.stage = "needs_attention";
          } else {
            const recovered = { ...entry.research, ebookId: Number(id), optimisation: entry.proposal };
            if (entry.proposal?.status === "approved") recovered.update = await queueUpdate(week, currentBook, entry.proposal);
            const index = state.results.findIndex((result) => result.ebookId === Number(id));
            if (index < 0) state.results.push(recovered); else state.results[index] = recovered;
            delete state.metadataRecovery[id];
            if (recovered.update?.status === "prepared") {
              await persist();
              const dispatched = await updateTick({ trackedKeys: [recovered.update.key].filter(Boolean) });
              recovered.updateDispatch = dispatched;
              reconcileUpdateEvidence(state, dispatched);
            }
          }
        } catch (error) {
          if (entry.stage === "proposal_running") entry.stage = "needs_attention";
          entry.reason = researchFailureDetail(error, "optimisation_recovery").code;
          entry.failure = researchFailureDetail(error, "optimisation_recovery");
          if (entry.stage === "awaiting_metadata" && entry.attempts >= MAX_METADATA_ATTEMPTS) entry.stage = "needs_attention";
          if (entry.stage === "ready_to_queue") {
            entry.queueAttempts = (entry.queueAttempts || 0) + 1;
            if (entry.queueAttempts >= MAX_METADATA_ATTEMPTS) entry.stage = "needs_attention";
          }
        }
        entry.nextRetryAt = new Date(+started + METADATA_RETRY_MS).toISOString();
      }
      await persist();
      if (state.completed) await archiveState(week);
    }
    if (state.completed) {
      // Save migrations and reconciled downstream verification even if no
      // new research was scheduled.
      await persist();
      const summary = summariseState(state);
      return { status: hasDueRetry() ? "pending" : completionStatus(summary, "already_complete"), week, cycle, ...summary,
        proposalCounts: countProposals(state.results), technicalFailures: countTechnicalFailures(state.results) };
    }
    if (state.pending.length && inWeeklyWindow(now(), "update") && londonWeek(now()) === week) {
      const book = state.pending[0];
      const recordFailure = async (stage, error, partial = {}) => {
        const attempts = state.technicalRetry?.ebookId === book.ebookId ? state.technicalRetry.attempts + 1 : 1;
        const detail = researchFailureDetail(error, stage);
        state.lastTechnicalFailure = { ebookId: book.ebookId, ...detail, attempts, at: now().toISOString() };
        state.technicalRetry = { ebookId: book.ebookId, attempts };
        if (attempts >= MAX_TECHNICAL_ATTEMPTS_PER_BOOK) {
          state.results.push({ ...partial, ebookId: book.ebookId, optimisation: {
            status: "blocked", reason: "technical_failure", technical: true, failure: detail,
          } });
          state.pending.shift();
          state.cursor = book.ebookId;
          state.inProgress = null;
          state.technicalRetry = null;
        }
        state.updatedAt = now().toISOString();
        await persist();
        if (!state.pending.length) {
          state.completed = true;
          await archiveState(week);
          await persist();
        }
        return { status: state.completed ? "complete" : "pending", week, cycle,
          processed: state.results.length, pending: state.pending.length,
          technicalFailures: countTechnicalFailures(state.results), lastTechnicalFailure: state.lastTechnicalFailure,
          technicalRetryScheduled: attempts < MAX_TECHNICAL_ATTEMPTS_PER_BOOK };
      };
      const maxRequests = Number(env.KDP_RESEARCH_MONTHLY_SEARCH_LIMIT || 900);
      if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 1000) throw new Error("Invalid monthly research limit");
      const beforeRequest = async () => {
        const current = londonTime(now());
        const month = `${current.year}-${current.month}`;
        if (state.usageMonth !== month) { state.usageMonth = month; state.requestsReserved = 0; }
        if (state.requestsReserved >= maxRequests) {
          const error = new Error("Monthly search limit reached");
          error.code = "research_monthly_limit";
          throw error;
        }
        state.requestsReserved += 1;
        await persist();
      };
      let result = state.inProgress;
      if (!result || result.ebookId !== book.ebookId) {
        try { result = await discover(book, { apiKey: env.TAVILY_SEARCH_API, now, beforeRequest }); }
        catch (error) {
          if (error?.code === 'research_monthly_limit') {
            state.lastTechnicalFailure = { ebookId: book.ebookId,
              ...researchFailureDetail(error, "discovery"), at: now().toISOString() };
            await persist();
            return { status: 'research_monthly_limit', week, ebookId: book.ebookId };
          }
          return recordFailure("discovery", error);
        }
        state.inProgress = result;
        await persist();
      }
      const auditedBook = state.auditEvidence?.find((row) => row.ebookId === book.ebookId)?.publicListing;
      if (auditedBook?.status === "captured" && auditedBook.data?.asin === book.asin) {
        const recommended = (auditedBook.data.recommendedAsins || []).filter((asin) => /^B0[A-Z0-9]{8}$/.test(asin) && asin !== book.asin).slice(0, 3);
        result.competitors ||= {};
        for (const market of ["US", "UK"]) {
          const leads = recommended.map((asin) => ({ asin, url: `https://www.amazon.${market === "US" ? "com" : "co.uk"}/dp/${asin}`, source: "amazon_recommendation" }));
          result.competitors[market] = [...leads, ...(result.competitors[market] || [])].filter((lead, i, all) => all.findIndex((x) => x.asin === lead.asin) === i);
        }
      }
      if (!result.competitorEvidence) {
        try { result.competitorEvidence = await captureEvidence(result); await persist(); }
        catch (error) { return recordFailure("competitor_evidence", error, result); }
      }
      // Amazon may deny competitor product-page capture while its own public
      // Kindle listing and independent dated topic sources remain verifiable.
      // Do not keep the entire 40-book research queue stuck on this one title.
      // Preserve the original capture failure in the durable research record,
      // but never pass incomplete competitor evidence to the pricing reviewer.
      const amazonBlocked = Object.values(result.competitorEvidence.markets)
        .some((market) => market.status === "blocked");
      const draftResearch = amazonBlocked
        ? {
            ...result,
            competitorEvidence: {
              ...result.competitorEvidence,
              markets: Object.fromEntries(Object.entries(result.competitorEvidence.markets)
                .map(([marketplace, market]) => [marketplace, { ...market, listings: [] }])),
            },
          }
        : result;
      if (amazonBlocked) {
        const warning = "Amazon competitor pages blocked: comparable-price proposals disabled; evidence-backed metadata review may continue.";
        result.limitations = [...new Set([...(result.limitations || []), warning])];
      }
      try {
        let liveListing = state.auditEvidence?.find((row) => row.ebookId === book.ebookId);
        if (!liveListing) {
          const currentAudit = await getAudit(started);
          liveListing = currentAudit?.runId === state.auditRunId
            ? currentAudit.publicAudit?.listings?.find((row) => row.ebookId === book.ebookId)
            : null;
        }
        if (!result.optimisation) {
          const metadata = await ensureMetadata();
          result.optimisation = metadata ? await draft(book, draftResearch, metadata, { now: now(), liveListing })
            : { status: "blocked", reason: "metadata_snapshot_unavailable" };
          await persist(); // retain a paid proposal before attempting the queue
        }
      } catch (error) {
        return recordFailure("proposal", error, result);
      }
      if (result.optimisation?.status === "approved") {
        try { result.update = await queueUpdate(week, book, result.optimisation); }
        catch (error) { return recordFailure("queue", error, result); }
      }
      state.results.push(result);
      seedMetadataRetries(state, now());
      const recovery = state.metadataRecovery[book.ebookId];
      if (recovery?.attempts === 0) {
        if (recovery.reason === "metadata_snapshot_unavailable") {
          recovery.nextRetryAt = state.sharedMetadataRecovery?.nextRetryAt || new Date(+now() + SHARED_METADATA_RETRY_MS).toISOString();
        } else {
          recovery.attempts = 1;
          recovery.nextRetryAt = new Date(+now() + METADATA_RETRY_MS).toISOString();
        }
      }
      state.inProgress = null;
      state.cursor = book.ebookId;
      state.pending.shift();
      state.technicalRetry = null;
      state.updatedAt = now().toISOString();
      // Cursor and result are committed together. A crash can repeat a search,
      // but cannot silently skip an ebook or trigger a KDP listing update.
      await persist();
      // A final research tick can otherwise leave a prepared update stranded
      // until after Thursday's submission cutoff. Reconcile immediately.
      if (result.update?.status === "prepared") {
        try {
          result.updateDispatch = await updateTick({ trackedKeys: [result.update.key].filter(Boolean) });
          reconcileUpdateEvidence(state, result.updateDispatch);
        }
        catch (error) { result.updateDispatch = { ok: false, status: "update_dispatch_failed",
          failure: researchFailureDetail(error, "update_dispatch") }; }
        await persist();
      }
    }
    if (!state.pending.length) { state.completed = true; await archiveState(week); await persist(); }
    const summary = summariseState(state);
    return { status: hasDueRetry() ? "pending" : completionStatus(summary), week, cycle, processed: state.results.length, pending: state.pending.length,
      ...summary, proposalCounts: countProposals(state.results),
      technicalFailures: countTechnicalFailures(state.results) };
  } finally { await release(acquired.lease); }
}

function countProposals(results = []) {
  const counts = {};
  for (const item of results) {
    const status = item.optimisation?.status || "unavailable";
    counts[status] = (counts[status] || 0) + 1;
  }
  return counts;
}

export async function runResearchBatch({ tick = runResearchTick, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  for (;;) {
    const result = await tick();
    if (result.status === "pending") { await pause(60_000); continue; }
    if (["complete", "already_complete"].includes(result.status)) return {
      ...result, ok: !(result.technicalFailures > 0),
    };
    if (result.status === "already_running") return { ...result, ok: true };
    // A missing audit, search key, provider outage or blocked marketplace must
    // fail the MAST terminal check. Calling that a successful skip hid failures.
    return { ...result, ok: false };
  }
}

/** Reuse the existing verification slots for the owner-authorised Monday only.
 * One normal research tick, not a new schedule or an unbounded batch.
 * All existing Monday audit, approval, session, lease and submission guards apply.
 */
export async function runScheduledOptimisationUpdates({ now = () => new Date(),
  research = runResearchTick, update = runOptimisationUpdates } = {}) {
  if (!isMondayClosureWindow(now())) return update({ now });
  const updateRuns = [];
  const updateTick = async (options = {}) => {
    const result = await update({ ...options, now });
    updateRuns.push(result);
    return result;
  };
  const researchResult = await research({ now, updateTick });
  // Research can stop before its own update tick, e.g. due to unavailable
  // configuration or an occupied research lease. Verification is independent.
  if (!updateRuns.length) await updateTick();
  const healthyResearch = ['pending', 'complete', 'already_complete', 'optimisation_verification_pending', 'no_eligible_books', 'already_running']
    .includes(researchResult.status) && !researchResult.lastTechnicalFailure && !(researchResult.technicalFailures > 0);
  return { ok: healthyResearch && updateRuns.every(run => run.ok === true),
    status: 'monday_closure_tick', research: researchResult, updateRuns };
}
