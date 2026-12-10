// Live, bounded KDP paperback/hardcover production worker. The existing
// authenticated browser engine performs the remote KDP work; MAST merely
// dispatches this route. Every potentially ambiguous remote action consumes a
// durable quota reservation and is never retried blindly.
import { claimDurableLease, releaseDurableLease } from "../shared/utils/durableLease.js";
import { putPrivateJson } from "../shared/utils/r2-client.js";
import { listKdpEbooks } from "./catalogue.js";
import { createPrintAssets } from "./printAssets.js";
import { readKindleAiDeclaration } from "./printAiDisclosure.js";
import { reconcileLivePrintListings } from "./printVerification.js";
import { reconcileInterruptedPrintJobs } from "./printReconciliation.js";
import { planPrintPrices } from "./printPricePolicy.js";
import { getPrintRolloutCapacity, parsePrintWeeklyLimit } from "./printPreflight.js";
import { canAttemptPrintJob, ensurePrintStateTables, getPrintJob, listKnownPrintJobs, markPrintQuota,
  reservePrintQuota, savePrintJob, utcPrintWeek, writePrintEditionState, getPrintQuotaUsage } from "./printState.js";
import { publishBook } from "./engine/kdpPublish.ts";
import { listBookshelf, syncBookMetadata } from "./engine/kdpMetadata.ts";

const MAX_BOOKS = 3;
const PRINT_WINDOW_OPEN_MINUTE = 16 * 60 + 10;
const MAX_FORMAT_START_MINUTE = 18 * 60 + 35;
const PRINT_WINDOW_CLOSE_MINUTE = 19 * 60;
const SPECIAL_FIRST_BOOK = 7;
const STORAGE_ROOT = "print/production/reports/";

export function successfulPrintRun(outcomes, submittedBefore, expectedEditions) {
  if (!Array.isArray(outcomes) || !Number.isSafeInteger(submittedBefore) ||
      !Number.isSafeInteger(expectedEditions) || expectedEditions < 1 ||
      submittedBefore < 0 || submittedBefore > expectedEditions) return false;
  const accepted = new Set([
    "submitted_to_kdp_review", "already_in_progress_or_submitted",
    "weekly_quota_exhausted", "quota_deferred", "draft_saved_window_closed", "assets_ready_window_closed",
  ]);
  // Quota exhaustion or time-window closure is not evidence that a book was
  // published. Never report success for a zero-submission run with backlog.
  const submittedNow = outcomes.filter(item => item.status === "submitted_to_kdp_review").length;
  return outcomes.every(item => accepted.has(item.status)) &&
    (submittedNow > 0 || submittedBefore === expectedEditions);
}

export function localPrintClock(at = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const fields = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return { weekday: fields.weekday.toLowerCase(), minute: Number(fields.hour) * 60 + Number(fields.minute) };
}

export function printWindowAllowsAction(at = new Date(), { start = false } = {}) {
  const clock = localPrintClock(at);
  if (!["monday", "tuesday", "wednesday", "thursday"].includes(clock.weekday)) return false;
  return clock.minute >= PRINT_WINDOW_OPEN_MINUTE &&
    clock.minute < (start ? MAX_FORMAT_START_MINUTE : PRINT_WINDOW_CLOSE_MINUTE);
}

function cleanTitle(value) {
  return String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function existingPrintMatches(shelf, book, format) {
  // Reports API is a valid complete Bookshelf source with pagesScanned=0;
  // browser scans have pagesScanned>=1. Either must contain usable refs.
  if (!Array.isArray(shelf?.refs) || !shelf.refs.length ||
      !Number.isInteger(shelf.pagesScanned) || shelf.pagesScanned < 0 ||
      shelf.refs.some(ref => !ref.titleId || !ref.format)) {
    throw new Error("Cannot establish a complete signed-in KDP Bookshelf inventory.");
  }
  const printRefs = shelf.refs.filter(r => r.format === format);
  // A print ref with no title cannot be safely ruled out as the same book.
  if (printRefs.some(r => !r.title)) throw new Error("KDP Bookshelf includes print editions with unverified title identity.");
  return printRefs.filter(r => cleanTitle(r.title) === cleanTitle(book.title));
}

export function verifyKindleCatalogueInventory(shelf, books) {
  const refs = Array.isArray(shelf?.refs) ? shelf.refs : [];
  if (!refs.length || !Number.isInteger(shelf.pagesScanned) || shelf.pagesScanned < 0 || !books.length) {
    throw new Error("Signed-in KDP Bookshelf inventory is incomplete.");
  }
  const asins = new Set();
  const titleIds = new Set();
  for (const book of books) {
    const asin = String(book.asin ?? "").trim().toUpperCase();
    const candidates = refs.filter(ref => ref.format === "kindle" &&
      String(ref.asin ?? "").trim().toUpperCase() === asin);
    const titleId = String(candidates[0]?.titleId ?? "").trim();
    if (!/^[A-Z0-9]{10}$/.test(asin) || asins.has(asin) || candidates.length !== 1 ||
        candidates[0].asinConflict || !titleId || titleIds.has(titleId)) {
      throw new Error("Cannot verify exactly one signed-in Kindle identity for catalogue ebook " + book.ebookId + ".");
    }
    asins.add(asin);
    titleIds.add(titleId);
  }
}

export function choosePrintCandidates(books) {
  const seen = new Set();
  return [...books].filter(book => {
    if (!Number.isSafeInteger(book.ebookId) || seen.has(book.ebookId)) throw new Error("Invalid KDP catalogue identity.");
    seen.add(book.ebookId);
    return true;
  }).sort((a,b) => (a.ebookId === SPECIAL_FIRST_BOOK ? -1 : b.ebookId === SPECIAL_FIRST_BOOK ? 1 : a.ebookId - b.ebookId));
}

// Use an externally evidenced print-books category when KDP's signed-in
// Kindle metadata lacks the public breadcrumb. KDP still has to confirm every
// category-picker level before any title is submitted. Never invent node IDs.
// Amazon.com print: Books > Computers & Technology > Computer Science > AI & Machine Learning
// Amazon.co.uk print: Books > Computing & Internet > Computer Science > Artificial Intelligence
const PRINT_AI_CATEGORY = Object.freeze({
  us: Object.freeze(["Computers & Technology", "Computer Science", "AI & Machine Learning"]),
  uk: Object.freeze(["Computing & Internet", "Computer Science", "Artificial Intelligence"]),
});

function isAiCatalogueBook(book) {
  if (!book || typeof book !== "object") return false;
  const text = [book.title, book.description, book.summary, ...(Array.isArray(book.keywords) ? book.keywords : [])]
    .filter(value => typeof value === "string").join(" ");
  return /\b(?:artificial intelligence|ai|machine learning|deepfakes?|neural networks?)\b/i.test(text);
}

export function categorySpecsFromKindle(categories = [], book = null, homeMarketplace = "") {
  const specs = [];
  for (const entry of categories || []) {
    const path = String(entry).split(/\s*›\s*/).map(x => x.trim()).filter(Boolean);
    if (!["Books","Kindle Books"].includes(path[0]) || path.length < 3) continue;
    const nodes = path.slice(1).filter(x => x !== "Books").slice(0,4);
    if (nodes.length >= 2) specs.push({ path:nodes });
    if (specs.length >= 3) break;
  }
  if (specs.length) return specs;
  // 40/40 existing KDP metadata snapshots currently have empty categories.
  // Only classify the known AI catalogue where its real description confirms
  // the subject. Unknown subjects remain blocked until source categories exist.
  if (!isAiCatalogueBook(book)) {
    throw new Error("Existing Kindle print-compatible categories cannot be verified.");
  }
  const marketplace = String(homeMarketplace).toLowerCase();
  if (!["amazon.com", "amazon.co.uk"].includes(marketplace)) {
    throw new Error("Unknown Kindle home marketplace; no print category can be selected safely.");
  }
  const path = marketplace === "amazon.co.uk" ? PRINT_AI_CATEGORY.uk : PRINT_AI_CATEGORY.us;
  return [{ path: [...path] }];
}

export function buildPrintDetails(book, kindle) {
  const language = String(kindle?.language || "").trim();
  if (!language) throw new Error("The signed-in Kindle source language could not be verified.");
  const names = book.author.trim().split(/\s+/);
  const seen = new Set();
  const keywords = [];
  for (const raw of book.keywords || []) {
    if (typeof raw !== "string") continue;
    const keyword = raw.trim();
    const key = keyword.toLowerCase();
    if (!keyword || keyword.length > 50 || seen.has(key)) continue;
    seen.add(key);
    keywords.push(keyword);
    if (keywords.length === 7) break;
  }
  return {
    title: book.title, description: book.description || book.summary, language, keywords,
    primaryAuthor: { firstName: names.shift() || "", lastName: names.join(" ") },
  };
}

function printSettings(aiDisclosure) {
  return { ...aiDisclosure, trimWidthIn: 6, trimHeightIn: 9, inkAndPaper: "BW_WHITE",
    interiorHasBleed: false, coverFinish: "matte", hasPublisherBarcode: false };
}

function shortError(error) {
  return String(error?.message || error || "Unknown KDP print production failure.").slice(0, 900);
}

async function recordRun(data) {
  const day = new Date().toISOString().slice(0,10);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const key = STORAGE_ROOT + day + "/" + timestamp + ".json";
  await putPrivateJson("kdp", key, data);
  return { bucket: "kdp", key };
}

// Treat an observed KDP platform ceiling as a circuit breaker. A blocked
// format is left uncertain for signed-in reconciliation, not blindly retried.
export function isPlatformQuotaRejection(error) {
  const messages = Array.isArray(error) ? error : [error];
  return messages.some(item => {
    const raw = item instanceof Error ? item.message : typeof item === "string" ? item : JSON.stringify(item || "");
    return /(?:weekly|per week|this week).{0,80}(?:limit|quota|maximum|too many)|(?:limit|quota|maximum).{0,80}(?:weekly|per week|this week)|too many (?:new )?(?:titles|submissions)/i.test(raw);
  });
}

// Advisory capacity check only; atomic D1 reservations remain mandatory.
export function printCapacityAvailable(usage, format, job, limit) {
  const counts = usage?.perFormat?.[format];
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2 ||
      !Number.isSafeInteger(counts?.create) || counts.create < 0 ||
      !Number.isSafeInteger(counts?.submit) || counts.submit < 0) {
    throw new Error("Invalid durable print quota usage.");
  }
  return counts.submit < limit && (Boolean(job?.titleId) || counts.create < limit);
}

async function produceOne(book, format, shelf, options) {
  let job = await getPrintJob(book.ebookId, format);
  if (!canAttemptPrintJob(job, options.now())) {
    return { ebookId: book.ebookId, format, status: "already_in_progress_or_submitted", state: job?.state };
  }
  if (!printWindowAllowsAction(options.now(), { start: true })) {
    return { ebookId: book.ebookId, format, status: "print_window_closed" };
  }
  let assets;
  let action = null;
  const week = utcPrintWeek(options.now());
  try {
    const matches = existingPrintMatches(shelf, book, format);
    if (matches.length && (!job?.titleId || matches.length !== 1 || matches[0].titleId !== job.titleId)) {
      await savePrintJob(book.ebookId, format, { state: "uncertain", errorCode: "existing_kdp_print_title_unreconciled" });
      return { ebookId: book.ebookId, format, status: "existing_kdp_print_title_unreconciled" };
    }
    // Avoid browser/asset work if the relevant independent quota is exhausted.
    if (!printCapacityAvailable(await getPrintQuotaUsage(week), format, job, options.weeklyLimit)) {
      return { ebookId: book.ebookId, format, status: "quota_deferred" };
    }
    // Reuse the existing verified Amazon Kindle questionnaire. Do not
    // fabricate AI declarations or create print drafts before identity checks.
    const sourceRefs = shelf.refs.filter(ref => ref.format === "kindle" &&
      String(ref.asin || "").toUpperCase() === String(book.asin || "").toUpperCase());
    if (sourceRefs.length !== 1) throw new Error("Existing Kindle KDP title identity could not be uniquely verified.");
    const kindle = await options.readKindle(sourceRefs[0].titleId, "kindle");
    if (cleanTitle(kindle?.title) !== cleanTitle(book.title) ||
      String(kindle.asin || "").toUpperCase() !== String(book.asin || "").toUpperCase()) {
      throw new Error("Signed-in Kindle source title or ASIN does not match the private catalogue.");
    }
    const details = buildPrintDetails(book, kindle);
    const categories = categorySpecsFromKindle(kindle.categories, book, kindle.homeMarketplace);
    const aiDisclosure = await options.aiDisclosure(sourceRefs[0].titleId);
    assets = await options.prepare(book, format);
    const manifest = assets.manifest;
    const manifestKey = "print/assets/" + book.ebookId + "/" + format + "/manifest.json";
    const plan = planPrintPrices(format, manifest.finalPageCount);
    const isNewTitle = !job?.titleId;
    await savePrintJob(book.ebookId, format,
      { state: isNewTitle ? "assets_ready" : "draft", manifestKey });
    await writePrintEditionState(book.ebookId, format, isNewTitle ? "qa_passed" : "draft");
    if (!printWindowAllowsAction(options.now(), { start: true })) {
      return { ebookId: book.ebookId, format, status: "assets_ready_window_closed" };
    }
    if (isNewTitle) {
      const reservedCreate = await reservePrintQuota(book.ebookId, format, "create",
        { week, limit: options.weeklyLimit });
      if (!reservedCreate.reserved) {
        return { ebookId: book.ebookId, format, status: reservedCreate.reason };
      }
    }
    const reservedSubmit = await reservePrintQuota(book.ebookId, format, "submit",
      { week, limit: options.weeklyLimit });
    if (!reservedSubmit.reserved) {
      return { ebookId: book.ebookId, format, status: reservedSubmit.reason };
    }
    action = isNewTitle ? "create_and_submit" : "submit";
    // A single existing AIMS browser transaction handles Create -> Details ->
    // actual title-ID resolution -> Cover/Interior -> Preview -> Price -> Submit.
    // Both independent weekly quotas were durably reserved BEFORE any click.
    await savePrintJob(book.ebookId, format, {
      state: isNewTitle ? "creating" : "submitting", titleId: job?.titleId || null,
      manifestKey,
    });
    const request = {
      format, ...(isNewTitle ? { create: true } : { create: false, titleId: job.titleId }),
      dryRun: false, publish: true,
      details, categories,
      content: { interiorPath: assets.interiorPath, coverPath: assets.coverPath,
        forceReplaceFiles: true, printSettings: printSettings(aiDisclosure) },
      pricing: plan.pricing,
    };
    const result = await options.publish(request);
    const titleId = /^[A-Z0-9]{10,14}$/i.test(String(result?.titleId || ""))
      ? result.titleId : job?.titleId || null;
    if (isNewTitle && titleId) {
      await markPrintQuota(book.ebookId, format, "create", "done", week);
    }
    const isbn = result?.steps?.find(step => step.step === "content")?.detail?.isbn || null;
    if (!titleId || !result?.published || result.errors?.length || !isbn) {
      await markPrintQuota(book.ebookId, format, "submit", "uncertain", week);
      if (isNewTitle && !titleId) {
        await markPrintQuota(book.ebookId, format, "create", "uncertain", week);
      }
      await savePrintJob(book.ebookId, format, {
        state: "uncertain", titleId, isbn, manifestKey,
        errorCode: "kdp_submission_title_or_isbn_unverified",
      });
      await writePrintEditionState(book.ebookId, format, "uncertain", isbn);
      return { ebookId: book.ebookId, format,
        status: isPlatformQuotaRejection(result?.errors) ? "kdp_platform_limit_detected" : "submission_unverified",
        titleId, errors: result?.errors || [] };
    }
    await markPrintQuota(book.ebookId, format, "submit", "done", week);
    await savePrintJob(book.ebookId, format, { state: "submitted", titleId, isbn, manifestKey });
    await writePrintEditionState(book.ebookId, format, "submitted", isbn);
    return { ebookId: book.ebookId, format, status: "submitted_to_kdp_review",
      titleId, isbn, pages: manifest.finalPageCount,
      ukPrintPrice: plan.uk.price, usPrintPrice: plan.us.price };
  } catch (error) {
    const errorText = shortError(error);
    // A failure in source/cover production is safe to retry. A failure once
    // Create/Publish has been attempted must stay uncertain until reconciled.
    const uncertain = Boolean(action);
    if (uncertain) {
      const reservedActions = action === "create_and_submit" ? ["create","submit"] : [action];
      for (const reserved of reservedActions) {
        await markPrintQuota(book.ebookId, format, reserved, "uncertain", week).catch(() => {});
      }
    }
    const state = uncertain ? "uncertain" : job?.titleId ? "draft" : "blocked";
    try {
      await savePrintJob(book.ebookId, format, { state, titleId: job?.titleId || undefined, errorCode: errorText });
      await writePrintEditionState(book.ebookId, format, uncertain ? "uncertain" : "blocked");
    } catch { /* Keep the original error; any state write failure is also a terminal failure. */ }
    return { ebookId: book.ebookId, format,
      status: uncertain && isPlatformQuotaRejection(error) ? "kdp_platform_limit_detected" : state,
      error: errorText };
  } finally {
    await assets?.cleanup?.().catch(() => {});
  }
}

export async function inspectPrintBookshelfWithRetry(inspect, {
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  try { return await inspect(); }
  catch (error) {
    if (error?.name !== 'TimeoutError' && error?.code !== 'TimeoutError') throw error;
    await pause(2_000);
    return inspect();
  }
}

export async function runPrintProduction({
  dryRun = false, ebookId = null, now = () => new Date(),
  listBooks = listKdpEbooks, inspectBookshelf = listBookshelf,
  prepare = createPrintAssets, publish = publishBook,
  aiDisclosure = readKindleAiDeclaration, readKindle = syncBookMetadata,
  reconcileListings = reconcileLivePrintListings,
  reconcileInterrupted = reconcileInterruptedPrintJobs,
  claimLease = claimDurableLease, releaseLease = releaseDurableLease,
  ensureTables = ensurePrintStateTables, record = recordRun,
} = {}) {
  if (dryRun) return { ok: true, dryRun: true, kdpWritesPerformed: false,
    message: "The production run is not a KDP write in dry-run mode." };
  if (!printWindowAllowsAction(now())) return { ok: false, status: "outside_print_window", kdpWritesPerformed: false };
  const lease = await claimLease({
    namespace: "kdp-print", key: "live-production", pendingTtlMs: 190 * 60_000,
  });
  if (!lease.claimed) return { ok: false, status: "already_running", kdpWritesPerformed: false };
  let report = null;
  let failureStage = "durable_state_preflight";
  let writeAttempted = false;
  try {
    if (lease.lease.backend !== "r2") throw new Error("Remote R2 lease is mandatory for live print publication.");
    failureStage = "print_quota_configuration";
    const weekLimit = parsePrintWeeklyLimit(process.env.KDP_PRINT_WEEKLY_LIMIT_PER_FORMAT);
    failureStage = "durable_state_preflight";
    await ensureTables();
    failureStage = "signed_in_bookshelf_scan";
    const shelf = await inspectPrintBookshelfWithRetry(inspectBookshelf); // Verified read-only retry.
    failureStage = "catalogue_identity_and_reconciliation";
    const books = choosePrintCandidates(await listBooks());
    verifyKindleCatalogueInventory(shelf, books);
    // Bookshelf scan gives exact setup IDs but not reliable title labels. Read
    // existing known title IDs from D1, then interrogate any foreign print
    // draft's signed-in setup before allowing another creation.
    const knownRefs = await listKnownPrintJobs();
    for (const ref of shelf.refs.filter(item => item.format !== "kindle")) {
      const known = knownRefs.find(item => item.format === ref.format && item.titleId === ref.titleId);
      if (known) {
        const match = books.find(item => item.ebookId === known.ebookId);
        if (!match) throw new Error("KDP print draft references an unknown catalogue title.");
        ref.title = match.title;
      } else {
        const meta = await syncBookMetadata(ref.titleId, ref.format);
        if (!meta?.title || meta.title === "(untitled)") {
          throw new Error("Existing KDP print listing identity could not be reconciled.");
        }
        ref.title = meta.title;
      }
    }
    const interruptedReconciliation = await reconcileInterrupted(books, shelf, { now });
    // A foreign print title has no durable creation/submission history. Do not
    // infer its quota week from a title ID or publishing status. Recovered
    // interrupted jobs are checked again before classifying it as foreign.
    failureStage = "account_print_quota_reconciliation";
    const reconciledRefs = await listKnownPrintJobs();
    if (shelf.refs.some(ref => ref.format !== "kindle" &&
      !reconciledRefs.some(known => known.format === ref.format && known.titleId === ref.titleId))) {
      throw new Error("Untracked account print title: weekly quota consumption cannot be verified.");
    }
    const capacity = getPrintRolloutCapacity({ observedAt: now().toISOString(), weeklyLimit: weekLimit });
    failureStage = "quota_and_listing_reconciliation";
    const quotaUsageBefore = await getPrintQuotaUsage(utcPrintWeek(now()));
    const listingsReconciled = await reconcileListings(books, { limit: 12 });
    const eligible = ebookId == null ? books : books.filter(book => book.ebookId === Number(ebookId));
    if (!eligible.length) throw new Error("No matching existing KDP ebook found.");
    const outcomes = [];
    let booksTried = 0;
    // Inspect every candidate when capacity is exhausted; quota-only deferral
    // must not hide blocked or uncertain work, or pretend publication occurred.
    let quotaDeferred = 0;
    let platformLimitDetected = false;
    failureStage = "per_edition_qa_and_submission";
    for (const book of eligible) {
      if (platformLimitDetected || booksTried >= MAX_BOOKS || !printWindowAllowsAction(now(), { start: true })) break;
      // Completed, submitted and uncertain titles cannot consume every future
      // scheduling slot. Skip them so the 40-book queue actually advances.
      const actionable = [];
      for (const format of ["paperback","hardcover"]) {
          const job = await getPrintJob(book.ebookId, format);
          const allowed = canAttemptPrintJob(job, now());
          if (!allowed) continue;
          // Unknown existing print identities still need reconciliation, not a
          // quota deferral, even when there is no remaining capacity.
          const matches = existingPrintMatches(shelf, book, format);
          const conflict = matches.length && (!job?.titleId || matches.length !== 1 || matches[0].titleId !== job.titleId);
          if (!conflict && !printCapacityAvailable(await getPrintQuotaUsage(utcPrintWeek(now())), format, job, weekLimit)) {
            quotaDeferred++;
            outcomes.push({ ebookId: book.ebookId, format, status: "quota_deferred" });
            continue;
          }
          actionable.push({ format, allowed: true });
      }
      if (!actionable.some(row => row.allowed)) continue;
      booksTried++;
      for (const { format, allowed } of actionable) {
        if (!printWindowAllowsAction(now(), { start: true })) break;
        if (!allowed) continue;
        const item = await produceOne(book, format, shelf, {
          now, prepare, aiDisclosure, readKindle,
          publish: async request => { writeAttempted = true; return publish(request); },
          weeklyLimit: weekLimit,
        });
        outcomes.push(item);
        if (item.status === "quota_deferred") quotaDeferred++;
        if (item.status === "kdp_platform_limit_detected") {
          platformLimitDetected = true;
          break;
        }
      }
    }
    const quotaUsageAfter = await getPrintQuotaUsage(utcPrintWeek(now()));
    const expectedEditions = eligible.length * 2;
    const eligibleIds = new Set(eligible.map(book => book.ebookId));
    const submittedBefore = reconciledRefs.filter(ref => eligibleIds.has(ref.ebookId) &&
      ["submitted", "live_verified"].includes(ref.state)).length;
    const submittedNow = outcomes.filter(x => x.status === "submitted_to_kdp_review").length;
    const deferredOnly = !writeAttempted && quotaDeferred > 0 &&
      quotaDeferred === expectedEditions - submittedBefore &&
      outcomes.every(item => item.status === "quota_deferred") &&
      interruptedReconciliation.pending === 0;
    report = {
      ok: interruptedReconciliation.pending === 0 &&
        (deferredOnly || successfulPrintRun(outcomes, submittedBefore, expectedEditions)),
      status: deferredOnly ? "quota_deferred" : outcomes.length ? "attempted" : submittedBefore === expectedEditions
        ? "catalogue_already_submitted" : "zero_editions_processed_with_backlog",
      expectedEditions, submittedBefore,
      remainingToSubmit: Math.max(0, expectedEditions - submittedBefore - submittedNow),
      schemaVersion: 1, checkedAt: now().toISOString(), weekUtc: utcPrintWeek(now()),
      kdpWritesPerformed: writeAttempted, maxBooksPerRun: MAX_BOOKS, capacity,
      quotaUsageBefore, quotaUsageAfter, externalWeeklyLimitDetected: platformLimitDetected,
      booksConsidered: booksTried, quotaDeferred, results: outcomes, listingsReconciled, interruptedReconciliation,
      submitted: outcomes.filter(x => x.status === "submitted_to_kdp_review").length,
      blocked: outcomes.filter(x => ["blocked","uncertain","submission_unverified","kdp_platform_limit_detected"].includes(x.status)).length,
      publicPurchaseAvailabilityVerified: listingsReconciled.some(x => x.status === "live_verified"),
    };
    failureStage = "persist_production_report";
    report.reportRef = await record(report);
    return report;
  } catch (error) {
    // Earlier failures (notably a timed-out signed-in Bookshelf scan) used to
    // escape before producing *any* R2 evidence. Keep these diagnostic runs
    // visible and red while preserving the distinction between read-only and
    // uncertain remote KDP outcomes. Nothing here retries a Publish click.
    const failed = {
      ok: false, schemaVersion: 1, status: writeAttempted ? "failed_after_kdp_write_attempt" : "preflight_failed",
      checkedAt: now().toISOString(), failureStage,
      errorName: String(error?.name || "Error").slice(0,80),
      errorMessage: shortError(error),
      kdpWritesPerformed: writeAttempted, safeToRetryWithoutKdpReconciliation: !writeAttempted,
      maxBooksPerRun: MAX_BOOKS,
    };
    try { failed.reportRef = await record(failed); }
    catch (reportError) { failed.reportPersistError = shortError(reportError); }
    return failed;
  } finally {
    await releaseLease(lease.lease, { reportRef: report?.reportRef || null });
  }
}

// The scheduler must never treat a successful KDP Publish click as an Amazon
// retail page. Independent listing verification is handled separately.
export async function signedInPrintStatus(titleId, format) {
  const book = await syncBookMetadata(titleId, format);
  return { titleId, format, title: book.title, isbn: book.isbn,
    printAsin: book.asin || null, publishingStatus: book.publishingStatus,
    manuscriptStatus: book.manuscriptStatus, coverStatus: book.coverStatus };
}
