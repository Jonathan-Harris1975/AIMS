import { randomUUID } from "node:crypto";
import { AffiliateError, canonicalUdemyCourse, selectUdemyProgramme, checkCourseAvailability } from "./impact.js";

import { discoverAffiliateCatalogue } from "./discovery.js";

const LEASE_MS = 12 * 60 * 1000;
const LINK_BATCH = 12;
const CHECK_BATCH = 8;
const CHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const BOOK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const COOLDOWN_MS = 15 * 60 * 1000;

function iso(ms) { return new Date(ms).toISOString(); }
function rows(result) { return Array.isArray(result?.results) ? result.results : []; }
function validBook(book) {
  if (!Number.isSafeInteger(book.ebookId) || book.ebookId < 1 || typeof book.title !== "string" || !book.title.trim()) return false;
  try {
    const url = new URL(book.bookUrl);
    return url.origin === "https://jonathan-harris.online" && !url.search && !url.hash &&
      /^\/ebooks\/[a-z0-9-]+\/$/.test(url.pathname);
  } catch { return false; }
}

async function state(db, key) {
  const result = await db.query("SELECT state_value FROM affiliate_sync_state WHERE state_key = ?", [key]);
  return rows(result)[0]?.state_value || "";
}

async function saveState(db, key, value) {
  await db.query(`INSERT INTO affiliate_sync_state (state_key,state_value) VALUES (?,?)
    ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP`, [key, value]);
}

async function reconcileBooks(db, listBooks, now) {
  const lastSync = await state(db, "books_last_checked");
  if (Date.parse(lastSync) > now - BOOK_INTERVAL_MS) return 0;
  const books = await listBooks();
  if (!Array.isArray(books) || !books.length || books.length > 5000 || books.some((book) => !validBook(book))) {
    throw new AffiliateError("kdp_catalogue_invalid");
  }
  const existing = new Map(rows(await db.query("SELECT ebook_id,title,book_url FROM affiliate_ebooks"))
    .map((book) => [book.ebook_id, book]));
  let added = 0;
  for (const book of books) {
    const before = existing.get(book.ebookId);
    if (before?.title === book.title && before?.book_url === book.bookUrl) continue;
    await db.query(`INSERT INTO affiliate_ebooks (ebook_id,title,book_url,coverage,discovery_status,remaining_gap)
      VALUES (?,?,?,'research_required','pending','Find independently authored, relevant courses.')
      ON CONFLICT(ebook_id) DO UPDATE SET title=excluded.title,book_url=excluded.book_url,
      discovery_status='pending',updated_at=CURRENT_TIMESTAMP`, [book.ebookId, book.title, book.bookUrl]);
    if (!before) added += 1;
  }
  // Missing rows are not deleted or retired from an incomplete KDP read.
  await saveState(db, "books_last_checked", iso(now));
  return added;
}

async function refreshAvailability(db, now, fetchImpl) {
  const due = rows(await db.query(`SELECT course_id,canonical_url FROM affiliate_courses
    WHERE provider='udemy' AND creator_status!='excluded' AND
    (availability_checked_at IS NULL OR availability_checked_at < ?)
    ORDER BY COALESCE(availability_checked_at,''),course_id LIMIT ?`, [iso(now - CHECK_INTERVAL_MS), CHECK_BATCH]));
  for (const course of due) {
    let availability = "transient";
    try { availability = await checkCourseAvailability(course.canonical_url, fetchImpl); } catch { /* Invalid data stays held. */ }
    await db.query(`UPDATE affiliate_courses SET availability_status=?,availability_checked_at=?,updated_at=CURRENT_TIMESTAMP
      WHERE course_id=?`, [availability, iso(now), course.course_id]);
  }
}

async function claimCourse(db, id, runId, now) {
  return rows(await db.query(`UPDATE affiliate_courses SET link_status='generating',claim_token=?,claim_expires_at=?,
    updated_at=CURRENT_TIMESTAMP WHERE course_id=? AND link_status='pending' AND affiliate_url IS NULL
    AND creator_status!='excluded' AND quality_status!='rejected' AND availability_status!='unavailable'
    RETURNING course_id,canonical_url`, [runId, iso(now + LEASE_MS), id]))[0];
}

async function finishCourse(db, courseId, runId, status, url, reason, now) {
  const updated = await db.query(`UPDATE affiliate_courses SET link_status=?,affiliate_url=?,link_error=?,generated_at=?,
    claim_token=NULL,claim_expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE course_id=? AND claim_token=?`,
  [status, url, reason, status === "generated" ? iso(now) : null, courseId, runId]);
  if (Number(updated.meta?.changes) !== 1) {
    const stored = rows(await db.query("SELECT link_status,affiliate_url,link_error FROM affiliate_courses WHERE course_id=?", [courseId]))[0];
    if (stored?.link_status !== status || stored?.affiliate_url !== url || stored?.link_error !== reason) {
      throw new AffiliateError("affiliate_link_write_not_confirmed");
    }
  }
}

export async function affiliateStatus(db) {
  const result = await db.query(`SELECT
    (SELECT COUNT(*) FROM affiliate_courses) AS courses,
    (SELECT COUNT(*) FROM affiliate_ebooks WHERE active=1) AS ebooks,
    (SELECT COUNT(*) FROM affiliate_matches) AS matches,
    (SELECT COUNT(*) FROM affiliate_ebooks WHERE discovery_status='pending') AS research_pending,
    (SELECT COUNT(*) FROM affiliate_courses WHERE link_status='pending') AS pending_links,
    (SELECT COUNT(*) FROM affiliate_courses WHERE link_status='generated') AS generated_links,
    (SELECT COUNT(*) FROM affiliate_courses WHERE link_status='uncertain') AS uncertain_links,
    (SELECT COUNT(*) FROM affiliate_courses WHERE attribution_status='verified') AS verified_attribution,
    (SELECT COUNT(*) FROM affiliate_courses WHERE creator_status='verified_independent' AND quality_status='verified') AS approved_courses`);
  const programmes = rows(await db.query(`SELECT provider,network,approval_status,deep_link_status,branded_link_status,
    website_release_enabled,checked_at,last_error FROM affiliate_programs ORDER BY provider`));
  const lastRun = rows(await db.query(`SELECT run_id,started_at,completed_at,status,generated_count,uncertain_count,rejected_count,new_books,reason
    FROM affiliate_sync_runs ORDER BY started_at DESC LIMIT 1`))[0] || null;
  return { ...rows(result)[0], programmes, lastRun, websiteReleaseEnabled: false };
}

export async function runAffiliateSync({
  db, impact, listBooks, fetchImpl = fetch, now = Date.now, id = randomUUID,
  discoveryEnabled = false, linkGenerationEnabled = true, discoveryAcceptance = false,
}) {
  const started = now();
  const runId = id();
  const lease = iso(started + LEASE_MS) + "|" + runId;
  const lastRun = await state(db, "last_run");
  const pendingLinks = impact && rows(await db.query(`SELECT course_id FROM affiliate_courses WHERE provider='udemy'
    AND link_status IN ('pending','generating') AND creator_status!='excluded' AND quality_status!='rejected' AND availability_status!='unavailable' LIMIT 1`)).length > 0;
  const paused = impact && Date.parse(await state(db, "impact_paused_until")) > started;
  const skipSyncCooldown = discoveryAcceptance && discoveryEnabled && !linkGenerationEnabled && !pendingLinks && !paused;
  if (!skipSyncCooldown && Date.parse(lastRun) > started - (pendingLinks && !paused ? COOLDOWN_MS : BOOK_INTERVAL_MS)) return { status: "cooldown" };
  const entered = rows(await db.query(`INSERT INTO affiliate_sync_state(state_key,state_value) VALUES ('sync_lease',?)
    ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP
    WHERE affiliate_sync_state.state_value < ? RETURNING state_value`, [lease, iso(started)]));
  if (!entered.length) return { status: "busy" };
  let result = { runId, status: "completed", generated: 0, uncertain: 0, rejected: 0, newBooks: 0, reason: null };
  try {
    // Reconcile abandoned work without replaying any ambiguous network mutation.
    await db.query(`UPDATE affiliate_courses SET link_status='uncertain', link_error='expired_claim_requires_reconciliation',
      claim_token=NULL,claim_expires_at=NULL WHERE link_status='generating' AND claim_expires_at < ?`, [iso(started)]);
    await db.query(`UPDATE affiliate_sync_runs SET status='failed',reason='abandoned_run',completed_at=?
      WHERE status='running' AND started_at < ?`, [iso(started), iso(started - LEASE_MS)]);
    await db.query("INSERT INTO affiliate_sync_runs(run_id,started_at,status) VALUES (?,?,'running')", [runId, iso(started)]);
    await saveState(db, "last_run", iso(started));
    result.newBooks = await reconcileBooks(db, listBooks, started);
    if (!impact) {
      result.status = "blocked";
      result.reason = "impact_credentials_missing";
      return result;
    }
    const pausedUntil = await state(db, "impact_paused_until");
    if (Date.parse(pausedUntil) > started) {
      result.status = "blocked";
      result.reason = "impact_cooldown";
      return result;
    }
    let programme;
    try {
      const programmes = await impact.listActiveProgrammes();
      if (discoveryEnabled && !pendingLinks) {
        // Never replay an unresolved POST, but keep independent read-only monitoring.
        if (rows(await db.query("SELECT course_id FROM affiliate_courses WHERE link_status='uncertain' LIMIT 1")).length) {
          result.linkGeneration = "held_uncertain_reconciliation";
        }
        result.discovery = await discoverAffiliateCatalogue({ db, impact, programmes, started, runId, now,
          deadline: started + LEASE_MS - 120000 });
        if (Date.parse(await state(db, "impact_paused_until")) > now()) {
          result.status = "blocked";
          result.reason = "impact_cooldown";
          return result;
        }
      }
      programme = selectUdemyProgramme(programmes);
    } catch (error) {
      result.status = "blocked";
      result.reason = error instanceof AffiliateError ? error.code : "impact_programme_check_failed";
      if ([401, 403, 429].includes(error.status)) {
        const pause = error.status === 429 ? Math.max(3600000, error.retryAfterMs || 0) : BOOK_INTERVAL_MS;
        await saveState(db, "impact_paused_until", iso(started + pause));
      }
      await db.query(`UPDATE affiliate_programs SET deep_link_status='unverified',last_error=?,checked_at=?
        WHERE provider='udemy'`, [result.reason, iso(started)]);
      return result;
    }
    await db.query(`UPDATE affiliate_programs SET approval_status='active',programme_id=?,tracking_url=?,
      deep_link_status='allowed',checked_at=?,last_error=NULL WHERE provider='udemy'`,
    [String(programme.CampaignId), programme.TrackingLink, iso(started)]);
    const pending = linkGenerationEnabled ? rows(await db.query(`SELECT course_id FROM affiliate_courses WHERE provider='udemy'
      AND link_status='pending' AND affiliate_url IS NULL AND creator_status!='excluded'
      AND quality_status!='rejected' AND availability_status!='unavailable' ORDER BY course_id LIMIT ?`, [LINK_BATCH])) : [];
    for (const row of pending) {
      if (now() >= started + LEASE_MS - 30000) break;
      const claimed = await claimCourse(db, row.course_id, runId, now());
      if (!claimed) continue;
      let url;
      try {
        canonicalUdemyCourse(claimed.canonical_url);
        url = await impact.createCourseLink(programme, claimed.canonical_url);
      } catch (error) {
        const code = error instanceof AffiliateError ? error.code : "impact_request_uncertain";
        if (error instanceof AffiliateError && [401, 403, 429].includes(error.status)) {
          await finishCourse(db, row.course_id, runId, "pending", null, code, now());
          result.status = "blocked";
          result.reason = code;
          const pause = error.status === 429 ? Math.max(3600000, error.retryAfterMs || 0) : BOOK_INTERVAL_MS;
          await saveState(db, "impact_paused_until", iso(started + pause));
          break;
        }
        const rejected = error instanceof AffiliateError && (error.status === 400 || error.status === 422 || code === "invalid_course_url");
        await finishCourse(db, row.course_id, runId, rejected ? "rejected" : "uncertain", null, code, now());
        if (rejected) result.rejected += 1;
        else result.uncertain += 1;
        continue;
      }
      // A write failure after generation intentionally leaves the claim in place.
      // It becomes uncertain on recovery, never automatically generates a duplicate.
      await finishCourse(db, row.course_id, runId, "generated", url, null, now());
      result.generated += 1;
    }
    if (now() < started + LEASE_MS - 90000) await refreshAvailability(db, started, fetchImpl);
    return result;
  } catch {
    result.status = "failed";
    result.reason = "affiliate_sync_failed";
    return result;
  } finally {
    try {
      await db.query(`UPDATE affiliate_sync_runs SET completed_at=?,status=?,generated_count=?,uncertain_count=?,
        rejected_count=?,new_books=?,reason=? WHERE run_id=?`,
      [iso(now()), result.status, result.generated, result.uncertain, result.rejected, result.newBooks, result.reason, runId]);
    } finally {
      await db.query("DELETE FROM affiliate_sync_state WHERE state_key='sync_lease' AND state_value=?", [lease]);
    }
  }
}
