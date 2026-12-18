import { createHash } from "node:crypto";

const DAY = 86_400_000;
const BASELINE = "2027-01";
const SCHEMA = "content-actionable-evidence/v1";
const OWN_FEED = "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml";
const nonNegative = v => Number.isSafeInteger(v) && v >= 0;
const finite = v => typeof v === "number" && Number.isFinite(v);
const ms = v => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/u.test(v)) return NaN;
  const time = Date.parse(v);
  if (!Number.isFinite(time)) return NaN;
  const exact = new Date(time).toISOString();
  return (v.length === 10 ? v === exact.slice(0, 10) : v.length === 20 ? v === exact.replace(".000Z", "Z") : v === exact) ? time : NaN;
};
const isMonth = v => typeof v === "string" && /^20\d{2}-(?:0[1-9]|1[0-2])$/u.test(v);
const list = v => Array.isArray(v) ? v : [];
const escape = v => String(v ?? "").replace(/[&<>"']/g, x => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[x]);
const digest = v => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const label = (v, max = 120) => typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, max) : "";
const code = v => typeof v === "string" && /^[a-z0-9_.:-]{1,76}$/iu.test(v) ? v : null;
const sourceKey = v => typeof v === "string" && /^audits\/[a-z0-9_./:-]{3,300}\.json$/iu.test(v) && !v.split("/").includes("..") ? v : null;
const utc = n => new Date(n).toISOString();

export function priorAuditMonth(month) {
  if (!isMonth(month) || month <= BASELINE) return null;
  const d = new Date(month + "-01T00:00:00.000Z");
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
}

const exactContentKey = (month, session) => isMonth(month) && code(session) ? "audits/content-master/" + month + "/" + session + "/content-audit.json" : null;

export async function loadPriorActionableEvidence(month, read, keyFromReference) {
  const previous = priorAuditMonth(month);
  if (!previous) return null;
  try {
    const pointer = await read({ key: "audits/content-master/latest.json" });
    const key = exactContentKey(previous, pointer?.sessionId);
    if (!key || pointer.synthesisState !== "Complete" || keyFromReference(pointer.reportJsonUrl) !== key) return null;
    const report = await read({ key });
    const value = report?.actionableEvidence;
    if (report?.schemaVersion !== "content-audit-report/v2" || report.sessionId !== pointer.sessionId ||
        report.council?.synthesisState !== "Complete" || report.council?.councilVerification?.status !== "verified" ||
        report.reportSet?.json?.key !== key || value?.schemaVersion !== SCHEMA || value.month !== previous ||
        !Array.isArray(value.observations) || value.observations.length > 16 || !Array.isArray(value.nextActions) || value.nextActions.length > 3) return null;
    return validatePriorActionableEvidence({ month: previous, key, observations: value.observations, nextActions: value.nextActions, january: value.january }, month);
  } catch { return null; } // No historical result is not zero and cannot block the audit.
}

export function validatePriorActionableEvidence(value, month) {
  if (value === null) return null;
  if (!value || value.month !== priorAuditMonth(month) || !sourceKey(value.key) ||
      !value.key.startsWith("audits/content-master/" + value.month + "/") || !value.key.endsWith("/content-audit.json") ||
      !Array.isArray(value.observations) || value.observations.length > 16 || !Array.isArray(value.nextActions) || value.nextActions.length > 3) return null;
  const anchor = value.month === BASELINE ? { month: BASELINE, observations: value.observations, key: value.key } : value.january;
  const january = anchor?.month === BASELINE && sourceKey(anchor.key) && anchor.key.startsWith("audits/content-master/" + BASELINE + "/") &&
    anchor.key.endsWith("/content-audit.json") && Array.isArray(anchor.observations) && anchor.observations.length <= 16
    ? { month: BASELINE, key: anchor.key, observations: anchor.observations.map(normaliseObservation).filter(Boolean) } : null;
  return { month: value.month, key: value.key, observations: value.observations.map(normaliseObservation).filter(Boolean),
    nextActions: value.nextActions.map(normaliseAction).filter(Boolean), january };
}

function normaliseObservation(v) {
  if (!code(v?.id) || !/^[0-9a-f]{64}$/u.test(v?.scope || "") || !finite(v.value) || v.value < -500 || v.value > 1000000 ||
      !nonNegative(v.sample) || !v.sample || !Number.isFinite(ms(v.at))) return null;
  const point = v.start === null && v.end === null;
  if (!point && !(ms(v.start) < ms(v.end) && ms(v.end) <= ms(v.at))) return null;
  return { id: v.id, value: v.value, sample: v.sample, at: v.at, start: v.start, end: v.end, scope: v.scope,
    source: v.source === OWN_FEED ? OWN_FEED : sourceKey(v.source), label: label(v.label) };
}

function observation(id, value, sample, at, source, scope, name, start = null, end = null) {
  return normaliseObservation({ id, value, sample, at, source, scope: digest(scope), label: name, start, end });
}

const fresh = (time, capturedAt, age) => Number.isFinite(ms(time)) && ms(time) <= ms(capturedAt) && ms(capturedAt) - ms(time) <= age * DAY;
const evidenceRef = (refs, name, fallback) => sourceKey(list(refs).find(r => r.source === name && r.kind === "report")?.key) || fallback;

function editorialObservation(id, evidence, row, capture, evidenceAt, source, scope, metric, name, window) {
  const to = ms(window?.end);
  const from = ms(window?.start);
  const minimum = id.startsWith("social") ? 8 : 3;
  if (evidence?.status !== "measured" || evidence.sourceComplete !== true || evidence.version !== "aims-editorial-quality/v1" ||
      !code(evidence.dictionary?.replace("@", "-").replace("+", "-").replace("/", "-")) || !row ||
      !nonNegative(row.readabilityDocs) || row.readabilityDocs < minimum || row.readabilityDocs > row.analysed ||
      !nonNegative(row.eligible) || row.eligible !== row.analysed || !fresh(evidenceAt, capture, 7) ||
      !Number.isFinite(from) || !Number.isFinite(to) || !fresh(utc(to), evidenceAt, 7)) return null;
  // Flesch can legitimately be negative; store the observed mean without truncating.
  if (!finite(row[metric]) || row[metric] < -500 || row[metric] > 500) return null;
  const common = [evidence.version, evidence.dictionary, evidence.profile, minimum, metric, scope];
  return observation(id, row[metric], row.readabilityDocs, evidenceAt, source, common, name, utc(from), utc(to));
}

function reportWindow(bundle) {
  const data = bundle?.report?.window || bundle?.report?.editorialWindow;
  return { start: data?.start, end: data?.end };
}

export function measureActionableEvidence(sources = {}, podcastGrowth, capturedAt, references = [], snapshotKey = null) {
  const observations = [];
  if (!Number.isFinite(ms(capturedAt))) return observations;
  const podcast = podcastGrowth?.intelligence;
  const feed = podcast?.feedQuality;
  if (feed?.status === "observed" && feed.wholeOwnFeed === true && feed.sampleCapped === false &&
      fresh(podcast.observedAt, capturedAt, 7) && nonNegative(feed.duplicateLinkGroups) && nonNegative(feed.sampledEpisodes) &&
      feed.sampledEpisodes >= 5 && feed.duplicateLinkGroups <= Math.floor(feed.sampledEpisodes / 2)) {
    observations.push(observation("podcast.shared-links", feed.duplicateLinkGroups, feed.sampledEpisodes, podcast.observedAt,
      OWN_FEED, ["own-feed", OWN_FEED, "duplicate-canonical-episode-link-groups/v1"], "Podcast episodes: shared-link groups"));
  }
  const ns = sources.newsletter;
  const profile = list(ns?.report?.profiles).find(p => p.profileId === "ai-edge");
  const intelligence = profile?.intelligence;
  const nsRef = evidenceRef(references, "newsletter", null);
  const nsAt = ns?.report?.generatedAt;
  const nsQuality = profile?.editorialQuality;
  observations.push(editorialObservation("newsletter.reading-ease", nsQuality, nsQuality?.overall, capturedAt, nsAt,
    nsRef, "ai-edge", "readingEaseMean", "AI Edge: mean reading ease", reportWindow(ns)));
  if (intelligence?.schemaVersion === "aims-newsletter-intelligence/v1" && intelligence.delivery?.status === "observed" &&
      fresh(nsAt, capturedAt, 7) && fresh(intelligence.window?.end, nsAt, 7) &&
      nonNegative(intelligence.delivery.observedCampaigns) && intelligence.delivery.observedCampaigns >= 3 &&
      intelligence.delivery.observedCampaigns === intelligence.delivery.scopedCampaigns) {
    observations.push(observation("newsletter.receipt-coverage", intelligence.delivery.observedCampaigns, intelligence.delivery.scopedCampaigns, nsAt, nsRef,
      ["ai-edge", "aims-onecom", "observed-scoped-campaign-receipts/v1"], "AI Edge: campaigns with SMTP ledger evidence",
      intelligence.window.start, intelligence.window.end));
  }
  for (const [id, source, title] of [
    ["blog.reading-ease", "publishedContent", "Blog: mean reading ease"],
    ["transcript.reading-ease", "podcastTranscript", "Podcast transcripts: mean reading ease"],
  ]) {
    const bundle = sources[source];
    const evidence = bundle?.report?.editorialQuality;
    const window = reportWindow(bundle);
    observations.push(editorialObservation(id, evidence, evidence?.overall, capturedAt, bundle?.report?.generatedAt || capturedAt,
      evidenceRef(references, source, sourceKey(snapshotKey)), source, "readingEaseMean", title, window));
  }
  const social = sources.socialPerformance?.report;
  const sq = social?.editorialQuality;
  const windowStart = ms(social?.period?.fromDate);
  const endDate = ms(social?.period?.toDate);
  if (Number.isFinite(windowStart) && Number.isFinite(endDate) && label(sq?.comparisonScope, 600)) {
    const window = { start: utc(windowStart), end: utc(endDate + DAY) };
    const groups = list(sq.groups?.platformFormat).slice(0, 10);
    for (const row of groups) {
      const group = code(row?.key);
      if (!group) continue;
      observations.push(editorialObservation("social.reading-ease." + group.slice(0, 50), sq, row, capturedAt, social.generatedAt,
        evidenceRef(references, "socialPerformance", null), [sq.comparisonScope, group], "readingEaseMean",
        "Social reading ease: " + group.replace(":", " / "), window));
    }
  }
  return observations.filter(Boolean).slice(0, 16);
}

function comparable(a, b, baseline = false) {
  if (!a || !b || a.id !== b.id || a.scope !== b.scope || !(ms(a.at) > ms(b.at))) return false;
  if (a.start === null || b.start === null) return a.start === b.start && a.end === b.end && a.sample >= b.sample;
  const aDays = (ms(a.end) - ms(a.start)) / DAY;
  const bDays = (ms(b.end) - ms(b.start)) / DAY;
  const gap = (ms(a.start) - ms(b.end)) / DAY;
  return aDays >= 27 && aDays <= 32 && bDays >= 27 && bDays <= 32 && Math.abs(aDays - bDays) <= 3 && gap >= 0 && (baseline || gap <= 4);
}

export function compareActionableEvidence(month, rows, prior) {
  if (!isMonth(month) || month < BASELINE) return { state: "baseline_not_due", rows: [] };
  if (month === BASELINE) return { state: rows.length ? "january_baseline" : "insufficient_evidence", rows: [] };
  if (!prior || prior.month !== priorAuditMonth(month)) return { state: "prior_unavailable", rows: [] };
  const changes = rows.map(current => {
    const original = prior.observations.find(row => row.id === current.id);
    const qualified = comparable(current, original);
    return { id: current.id, label: current.label, state: qualified ? "comparable" : "not_comparable",
      previous: qualified ? original.value : null, current: current.value,
      difference: qualified ? Math.round((current.value - original.value) * 100) / 100 : null };
  });
  return { state: changes.some(row => row.state === "comparable") ? "comparable" : "insufficient_evidence", rows: changes };
}

const normaliseAction = v => {
  if (!code(v?.id) || !label(v.owner) || !label(v.action) || !label(v.pass) || !label(v.verify) ||
      !["owned_feed_check", "manual_evidence_review"].includes(v.method)) return null;
  return { id: v.id, method: v.method, owner: label(v.owner), action: label(v.action, 260), pass: label(v.pass, 220),
    verify: label(v.verify, 220), baseline: normaliseObservation(v.baseline), sourceFindingIds: list(v.sourceFindingIds).filter(code).slice(0, 6) };
};

export function nextAuditActions(council, observations) {
  if (council?.synthesisState !== "Complete" || council.councilVerification?.status !== "verified") return [];
  const chosen = [];
  const link = observations.find(x => x.id === "podcast.shared-links" && x.value > 0);
  if (link) chosen.push(normaliseAction({ id: "track-podcast-shared-links", method: "owned_feed_check", owner: "AIMS podcast / website owners",
    action: "Review episodes sharing a website link and assign a distinct canonical episode page where approved.",
    pass: "No duplicate episode-link groups in a comparable complete first-party feed.", verify: "Check the complete owned RSS feed. Confirm affected destinations separately.",
    baseline: link }));
  const ranked = list(council.topActions).filter(x => Number.isSafeInteger(x?.rank) && x.rank > 0).sort((a, b) => a.rank - b.rank);
  for (const row of ranked) {
    const action = normaliseAction({ id: "follow-" + digest([row.owner, row.exactChange]).slice(0, 12), method: "manual_evidence_review",
      owner: row.owner, action: row.exactChange, pass: row.acceptanceCriterion, verify: row.verificationMethod, sourceFindingIds: row.sourceFindingIds });
    if (action?.sourceFindingIds.length && !chosen.some(a => a.id === action.id)) chosen.push(action);
    if (chosen.length >= 3) break;
  }
  return chosen;
}

export function verifyPriorActions(prior, observations) {
  return list(prior?.nextActions).slice(0, 3).map(action => {
    const current = action.method === "owned_feed_check" ? observations.find(row => row.id === "podcast.shared-links") : null;
    const measured = action.method === "owned_feed_check" && action.baseline?.id === "podcast.shared-links" && comparable(current, action.baseline);
    return { ...action, status: measured ? (current.value === 0 ? "feed_check_pass" : "feed_check_fail") :
      action.method === "owned_feed_check" ? "insufficient_evidence" : "verification_required", current: measured ? current : null };
  });
}

export function modelEvidenceBrief(observations) {
  const essential = observations.filter(row => row && code(row.id) && finite(row.value) && nonNegative(row.sample) && Number.isFinite(ms(row.at)));
  const short = essential.slice(0, 6).map(row => [row.id, row.value, row.sample, row.at.slice(0, 10)]);
  // Source IDs map to exact retained references in the final report; provider URLs and text do not enter the prompt.
  const value = JSON.stringify(short);
  return short.length && value.length <= 650 ? value : "";
}

export function actionableReport(month, observations, prior, council) {
  const january = prior?.january || null;
  const januaryChanges = january ? observations.flatMap(row => {
    const base = january.observations.find(entry => entry.id === row.id);
    return comparable(row, base, true) ? [{ id: row.id, label: row.label, baseline: base.value, current: row.value,
      difference: Math.round((row.value - base.value) * 100) / 100 }] : [];
  }) : [];
  return { schemaVersion: SCHEMA, month, observations, priorReportKey: prior?.key || null, january, januaryChanges,
    trends: compareActionableEvidence(month, observations, prior), followUp: verifyPriorActions(prior, observations),
    nextActions: nextAuditActions(council, observations) };
}

export function renderActionableEvidence(value) {
  const table = (names, rows) => "<table><thead><tr>" + names.map(s => "<th>" + escape(s) + "</th>").join("") + "</tr></thead><tbody>" +
    rows.map(row => "<tr>" + row.map(s => "<td>" + escape(s) + "</td>").join("") + "</tr>").join("") + "</tbody></table>";
  const show = n => n ?? "not verified";
  const raw = value.observations.map(o => [o.label, show(o.value), o.sample, o.at, o.source || "See retained source appendix"]);
  const trend = value.trends.rows.map(r => [r.label, r.state, show(r.previous), show(r.current), show(r.difference)]);
  const prior = value.followUp.map(a => [a.owner, a.action, a.pass, a.status, show(a.current?.value)]);
  const next = value.nextActions.map(a => [a.owner, a.action, a.baseline ? a.baseline.value :
    a.sourceFindingIds.join(", ") || "Not verified", a.pass, a.verify]);
  return "<section><h2>Key measurements and follow-up</h2><p>January 2027 is the first baseline. These are advisory observations, not audit scores or release gates.</p>" +
    table(["Evidence", "Value", "Sample", "Observed at", "Source"], raw) +
    "<h3>Comparable movement</h3><p>" + escape(value.trends.state) + "</p>" + table(["Evidence", "Status", "Prior", "Current", "Change"], trend) +
    (value.january ? "<h3>Change from January 2027 baseline</h3><p>" + escape(value.january.key) + "</p>" +
      (value.januaryChanges.length ? table(["Evidence", "January", "Current", "Change"],
        value.januaryChanges.map(row => [row.label, row.baseline, row.current, row.difference])) : "<p>No comparable measurements.</p>") : "") +
    (value.observations.some(row => row.source === OWN_FEED) ? '<p>Podcast source: <a href="' + OWN_FEED + '">first-party RSS feed</a>.</p>' : "") +
    "<h3>Prior audit actions</h3><p>" + escape(value.priorReportKey || "No verified previous report available.") +
    " A feed pass does not verify individual destination pages.</p>" + table(["Owner", "Action", "Pass criterion", "Outcome", "Current"], prior) +
    "<h3>Carry into the next audit</h3>" + table(["Owner", "Action", "Baseline or source finding", "Pass criterion", "How to verify"], next) + "</section>";
}
