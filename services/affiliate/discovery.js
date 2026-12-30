import { AffiliateError, selectUdemyProgramme } from "./impact.js";

const DAY = 24 * 60 * 60 * 1000;
const BOOK_BATCH = 6;
const MAX_PROGRAMMES = 100;
const STOP = new Set(("a an and are as at be book complete comprehensive for from guide how in into is it of on or practical " +
  "the to using with your introduction modern mastering understanding artificial intelligence").split(" "));
const rows = (result) => Array.isArray(result?.results) ? result.results : [];
const iso = (now) => new Date(now).toISOString();
const identifier = (value) => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
function clean(value, limit = 200) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, limit) : "";
}
function terms(value) {
  return [...new Set(clean(value, 2000).toLowerCase().match(/[a-z0-9]{3,40}/g) || [])].filter(word => !STOP.has(word));
}
function continuation(book) {
  const words = terms(book.title);
  return words.length ? words[(book.attempts || 0) % words.length] : "";
}
async function state(db, key) {
  return rows(await db.query("SELECT state_value FROM affiliate_sync_state WHERE state_key=?", [key]))[0]?.state_value || "";
}
async function save(db, key, value) {
  await db.query(`INSERT INTO affiliate_sync_state(state_key,state_value) VALUES (?,?)
    ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP`, [key, value]);
}
// Persist a terminal discovery result alongside the result itself, so a
// cooldown path can distinguish a stuck in-flight 'running' state from a
// completed run and restore the last terminal outcome.
async function saveTerminal(db, value) {
  await save(db, "discovery_result", value);
  await save(db, "discovery_last_terminal_result", value);
}

function programmeInventory(programmes) {
  if (!Array.isArray(programmes) || programmes.length > MAX_PROGRAMMES) throw new AffiliateError("impact_discovery_programme_limit");
  const joined = new Map();
  for (const programme of programmes) {
    const campaignId = String(programme.CampaignId || "");
    const name = clean(programme.AdvertiserName);
    if (programme.ContractStatus !== "Active" || !/^\d{1,20}$/.test(campaignId) || !name || joined.has(campaignId)) {
      throw new AffiliateError("impact_discovery_invalid_programmes");
    }
    joined.set(campaignId, { name, status: "review_required" });
  }
  try {
    const verified = selectUdemyProgramme(programmes);
    joined.get(String(verified.CampaignId)).status = "udemy_deep_link_observed";
  } catch { /* Unknown/unsupported advertisers remain manual-review discoveries. */ }
  return joined;
}

function catalogueInventory(catalogues, joined) {
  if (!Array.isArray(catalogues) || catalogues.length > 200) throw new AffiliateError("impact_discovery_catalogue_limit");
  const allowed = new Map();
  for (const catalogue of catalogues) {
    const campaign = String(catalogue.CampaignId || "");
    const id = String(catalogue.Id || "");
    if (!identifier(id) || !/^\d{1,20}$/.test(campaign)) throw new AffiliateError("impact_discovery_invalid_catalogue");
    if (!joined.has(campaign)) continue;
    if (allowed.has(id) && allowed.get(id) !== campaign) throw new AffiliateError("impact_discovery_ambiguous_catalogue");
    allowed.set(id, campaign);
  }
  return allowed;
}

function candidate(item, book, allowed) {
  const campaign = String(item.CampaignId || "");
  const catalog = String(item.CatalogId || "");
  const id = String(item.Id || "");
  const title = clean(item.Name);
  if (!identifier(id) || !title || !allowed.has(catalog) || allowed.get(catalog) !== campaign) return null;
  // Only course-like metadata. Generic catalogue fields cannot establish educational
  // quality, instructor independence, a canonical landing page or a trackable link.
  const description = clean(item.Description, 2000);
  const category = clean(item.Category);
  if (!/\b(course|courses|training|tutorial|workshop|learning|curriculum|certification)\b/i.test([title, description, category].join(" "))) return null;
  const titleTerms = new Set(terms(title));
  const overlap = terms(book.title).filter(word => titleTerms.has(word));
  if (!overlap.length) return null;
  return { campaign, catalog, id, title, overlap };
}

const identity = (item) => JSON.stringify([item.campaign,item.catalog,item.id]);
function rank(a,b) {
  return b.overlap.length-a.overlap.length || identity(a).localeCompare(identity(b)) || a.title.localeCompare(b.title);
}
async function rankCandidates(db, book, items, allowed) {
  const dedup = new Map();
  for (const item of items.map(raw=>candidate(raw,book,allowed)).filter(Boolean).sort(rank)) {
    if (!dedup.has(identity(item))) dedup.set(identity(item),item);
  }
  const matches = [...dedup.values()];
  if (!matches.length) return { matches: 0, selected: [] };
  // Limit lookups to first-page IDs; full triple remains the identity.
  const ids = [...new Set(matches.map(item=>item.id))];
  const params = ids.map(()=>"?").join(",");
  const known = rows(await db.query(`SELECT campaign_id,catalog_id,item_id,review_status,last_seen_at
    FROM affiliate_discovery_candidates WHERE ebook_id=? AND item_id IN (${params})
    UNION ALL SELECT campaign_id,catalog_id,item_id,'expired',last_seen_at
    FROM affiliate_discovery_expirations WHERE ebook_id=? AND item_id IN (${params})`, [book.ebook_id,...ids,book.ebook_id,...ids]));
  const history = new Map();
  for (const row of known) {
    const key = identity({campaign:row.campaign_id,catalog:row.catalog_id,id:row.item_id});
    if (!history.has(key) || history.get(key).review_status === "expired") history.set(key,row);
  }
  const fresh = matches.filter(item=>!history.has(identity(item)));
  const pending = matches.filter(item=>history.get(identity(item))?.review_status==="pending")
    .sort((a,b)=>history.get(identity(a)).last_seen_at.localeCompare(history.get(identity(b)).last_seen_at)||rank(a,b));
  // New IDs precede refresh; rotate oldest known pending. Never resurrect recent expiry.
  const newLeads = fresh.slice(0,3);
  // Refresh selected known rows before inserting new leads; otherwise the
  // rotation trigger could evict a selected old row and immediately re-add it.
  return { matches: matches.length, selected: [...pending.slice(0,3-newLeads.length),...newLeads] };
}

export async function discoveryStatus(db) {
  const counts = rows(await db.query(`SELECT
    (SELECT COUNT(*) FROM affiliate_discovery_programmes WHERE observation_status='observed_active') AS observed_active_programmes,
    (SELECT COUNT(*) FROM affiliate_discovery_programmes WHERE destination_status='review_required' AND observation_status='observed_active') AS programme_review_pending,
    (SELECT COUNT(*) FROM affiliate_discovery_books) AS books_observed,
    (SELECT COUNT(*) FROM affiliate_discovery_candidates WHERE review_status='pending') AS research_candidates,
    (SELECT COALESCE(SUM(expired_pending_count),0) FROM affiliate_discovery_retention) AS expired_pending_candidates,
    (SELECT COUNT(*) FROM affiliate_courses WHERE link_status='uncertain') AS held_uncertain_links`))[0];
  return { ...counts, lastAttempt: await state(db, "discovery_last_attempt"),
    lastSuccess: await state(db, "discovery_last_success"), result: await state(db, "discovery_result"),
    catalogueHoldUntil: await state(db, "discovery_catalogue_hold_until"),
    lastProgrammeSnapshot: await state(db, "discovery_programmes_last_checked") };
}

// All API methods used here are GETs. Existing shared sync lease covers this
// function. Record attempts before network activity to bound retry/cost after crash.
export async function discoverAffiliateCatalogue({ db, impact, programmes, started, runId, now = Date.now, deadline }) {
  if (Date.parse(await state(db, "discovery_last_attempt")) > started - DAY) {
    // A prior run may have died after marking discovery_result='running'.
    // Restore the last terminal result so status never reports a stuck
    // in-flight run that will not restart within the cooldown window.
    const current = await state(db, "discovery_result");
    if (current === "running") {
      const terminal = await state(db, "discovery_last_terminal_result");
      await save(db, "discovery_result", terminal || "discovery_stale");
    }
    return { status: "cooldown" };
  }
  await save(db, "discovery_last_attempt", iso(started));
  await save(db, "discovery_result", "running");
  try {
    const joined = programmeInventory(programmes);
    for (const [campaign, programme] of joined) {
      if (now() >= deadline) throw new AffiliateError("impact_discovery_time_limit");
      await db.query(`INSERT INTO affiliate_discovery_programmes(campaign_id,advertiser_name,observation_status,destination_status,first_seen_at,last_seen_at,snapshot_id)
        VALUES (?,?,'observed_active',?,?,?,?)
        ON CONFLICT(campaign_id) DO UPDATE SET advertiser_name=excluded.advertiser_name,
        observation_status=excluded.observation_status,destination_status=excluded.destination_status,
        last_seen_at=excluded.last_seen_at,snapshot_id=excluded.snapshot_id`,
      [campaign, programme.name, programme.status, iso(started), iso(started), runId]);
    }
    // Only a validated complete active-programme snapshot can mark absence.
    await db.query(`UPDATE affiliate_discovery_programmes SET observation_status='not_observed_active',destination_status='review_required'
      WHERE snapshot_id!=? AND observation_status='observed_active'`, [runId]);
    await save(db, "discovery_programmes_last_checked", iso(started));
    if (Date.parse(await state(db, "discovery_catalogue_hold_until")) > now()) {
      await saveTerminal(db, "catalogue_access_hold");
      return { status: "catalogue_access_hold" };
    }
    if (now() >= deadline) throw new AffiliateError("impact_discovery_time_limit");
    const allowed = catalogueInventory(await impact.listCatalogues(), joined);
    if (!allowed.size) {
      await saveTerminal(db, "no_active_catalogues_observed");
      await save(db, "discovery_last_success", iso(started));
      return { status: "no_active_catalogues_observed" };
    }
    const books = rows(await db.query(`SELECT e.ebook_id,e.title,COALESCE(d.attempts,0) AS attempts
      FROM affiliate_ebooks e LEFT JOIN affiliate_discovery_books d ON e.ebook_id=d.ebook_id
      WHERE e.active=1 ORDER BY COALESCE(d.checked_at,''),e.ebook_id LIMIT ?`, [BOOK_BATCH]));
    let matched = 0;
    let searches = 0;
    for (const book of books) {
      if (now() >= deadline) throw new AffiliateError("impact_discovery_time_limit");
      const keyword = continuation(book);
      const items = keyword ? await impact.searchCatalogue(keyword) : [];
      if (keyword) searches++;
      const ranked = await rankCandidates(db,book,items,allowed);
      matched += ranked.matches;
      let count = 0;
      for (const item of ranked.selected) {
        if (now() >= deadline) throw new AffiliateError("impact_discovery_time_limit");
        const key = [book.ebook_id,item.campaign,item.catalog,item.id];
        // Existing pending rows may refresh; reviewed/dismissed rows never change.
        // The atomic schema trigger rotates oldest pending only on a genuinely new
        // insert when the 20-pending cap is exceeded, retaining expiry evidence.
        const changed = await db.query(`INSERT INTO affiliate_discovery_candidates(ebook_id,campaign_id,catalog_id,item_id,title,evidence_terms,first_seen_at,last_seen_at)
          VALUES (?,?,?,?,?,?,?,?)
          ON CONFLICT(ebook_id,campaign_id,catalog_id,item_id) DO UPDATE SET
          title=excluded.title,evidence_terms=excluded.evidence_terms,last_seen_at=excluded.last_seen_at
          WHERE affiliate_discovery_candidates.review_status='pending'`,
        [...key,item.title,JSON.stringify(item.overlap),iso(started),iso(started)]);
        count += Number(changed.meta?.changes) > 0 ? 1 : 0;
      }
      await db.query(`INSERT INTO affiliate_discovery_books(ebook_id,checked_at,attempts,search_term,visible_items,candidate_count,coverage)
        VALUES (?,?,1,?,?,?,?) ON CONFLICT(ebook_id) DO UPDATE SET checked_at=excluded.checked_at,
        attempts=affiliate_discovery_books.attempts+1,search_term=excluded.search_term,visible_items=excluded.visible_items,
        candidate_count=excluded.candidate_count,coverage=excluded.coverage`,
      [book.ebook_id,iso(started),keyword,items.length,count,keyword ? "bounded_first_page" : "no_search_term"]);
    }
    const status = !searches ? "bounded_observation_no_search_terms" :
      matched ? "bounded_observation_candidates" : "bounded_observation_no_matches";
    await saveTerminal(db, status);
    await save(db, "discovery_last_success", iso(started));
    return { status, matched, searches };
  } catch (error) {
    const code = error instanceof AffiliateError ? error.code : "impact_discovery_failed";
    await saveTerminal(db, code);
    // Catalogue permission failures do not disable the original link flow.
    // Account throttling still protects both.
    if ([401,403].includes(error.status)) {
      await save(db, "discovery_catalogue_hold_until", iso(started + DAY));
    } else if (error.status === 429) {
      await save(db, "impact_paused_until", iso(started + Math.max(3600000,error.retryAfterMs || 0)));
    }
    return { status: "blocked", reason: code };
  }
}
