import { intelligenceWindow, PUBLICATION, readAudienceTrend, summariseDelivery, iso, canonicalMs } from "./audience.js";
import { collectBenchmarks, topicCounts } from "./benchmarks.js";
import { collectEngagement } from "./engagement.js";

export async function collectNewsletterIntelligence({ publication, now, issues, campaignPerformance, d1, fetcher, read } = {}) {
  if (publication !== PUBLICATION) return null;
  try {
    const window = intelligenceWindow(now);
    const [audience, benchmarks, engagement] = await Promise.all([
      readAudienceTrend(window, { d1 }),
      collectBenchmarks(window, fetcher),
      collectEngagement(window, issues, read),
    ]);
    const ownSubjects = new Map();
    for (const issue of issues) {
      const date = canonicalMs(issue.campaign?.sentAt);
      const id = issue.campaign?.campaignId;
      const subject = issue.metadata?.subject;
      if (typeof id === "string" && issue.campaign?.listId === PUBLICATION && date >= window.start && date < window.end &&
        typeof subject === "string" && subject.trim() && subject.length <= 300) ownSubjects.set(id, subject);
    }
    const own = { observedIssues: ownSubjects.size || null, topics: ownSubjects.size ? topicCounts([...ownSubjects.values()]) : null };
    return { schemaVersion: "aims-newsletter-intelligence/v1", mode: "read_only_advisory",
      window: { priorStart: iso(window.priorStart), start: iso(window.start), end: iso(window.end) },
      audience, delivery: summariseDelivery(issues, campaignPerformance, window), own, benchmarks, engagement };
  } catch {
    return { status: "unavailable", mode: "read_only_advisory" };
  }
}

const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n = value => Number.isFinite(value) ? String(value) : "not shown";
const row = (...values) => "<tr>" + values.map(value => "<td>" + esc(value) + "</td>").join("") + "</tr>";
const table = (heads, rows) => "<table><thead><tr>" + heads.map(value => "<th>" + esc(value) + "</th>").join("") + "</tr></thead><tbody>" + rows.join("") +
  "</tbody></table>";
const topicLine = values => Object.entries(values || {}).map(([key, count]) => key.replaceAll("_", " ") + ": " + n(count)).join("; ") || "not observed";

export function renderNewsletterIntelligence(report) {
  if (!report) return "";
  try {
    if (!report.window) return "<section><h2>AI Edge newsletter intelligence</h2><p>Unavailable.</p></section>";
    const { audience, delivery, engagement } = report;
    const audienceRows = [
      row("Current 30 days", n(audience.current?.confirmed), n(audience.current?.withdrawn), n(audience.current?.net)),
      row("Previous 30 days", n(audience.previous?.confirmed), n(audience.previous?.withdrawn), n(audience.previous?.net)),
    ];
    const deliveryRows = (delivery.windows || []).map(w => row(w.start.slice(0, 10), w.end.slice(0, 10), n(w.observed), n(w.campaignCount),
      n(w.smtpAccepted), n(w.failed), n(w.reconcile)));
    const benchmarkRows = [row("AI Edge", "own subject sample", n(report.own?.observedIssues), "—", topicLine(report.own?.topics)),
      ...report.benchmarks.map(b => row(b.name, b.status, n(b.observedIssues), b.latestIssueAt || "—", topicLine(b.topics)))];
    const clickRows = (engagement.clicks || []).map(r => row(r.section, n(r.campaigns), n(r.measuredRecipientInstances), n(r.humanUniqueClickerInstances),
      r.clickPercent === null ? "not shown" : n(r.clickPercent) + "%"));
    const signupRows = (engagement.signups || []).map(r => row(r.source, n(r.confirmed)));
    return "<section><h2>AI Edge newsletter intelligence</h2><p>Advisory only. UTC: " + esc(report.window.start) + " to " + esc(report.window.end)
      + " (end exclusive). Missing data and small private counts are not shown. Public headline samples do not measure competitor audience size, engagement or complete coverage.</p>"
      + "<h3>Consent trends</h3><p>" + esc(audience.status) + "; retained transitions, not distinct people.</p>"
      + table(["Window", "Confirmed", "Withdrawn", "Net transitions"], audienceRows)
      + "<h3>Delivery evidence</h3><p>" + esc(delivery.status) + ". SMTP acceptance is not inbox placement. Weekly buckets end at the displayed exclusive date.</p>"
      + table(["Start", "End", "Observed campaigns", "Scoped campaigns", "SMTP accepted", "Failed", "Reconcile"], deliveryRows)
      + "<h3>Editorial benchmarks</h3><p>Compare subject and headline samples, not claims of coverage gaps.</p>"
      + table(["Publication", "Evidence", "Sample", "Latest observed issue", "Topic mentions"], benchmarkRows)
      + "<h3>First-party engagement</h3><p>" + esc(engagement.status) + (engagement.status === "sample" ? ". Owner-authorised sample, "
        + esc(engagement.start) + " to " + esc(engagement.end) + "; clicks and signups are not linked to each other.</p>"
        : ". No verified authorised export for this window.</p>")
      + (clickRows.length ? table(["Section", "Campaigns", "Recipient-issue count", "Unique per issue", "Click rate"], clickRows) : "")
      + (signupRows.length ? table(["Reported source", "Confirmed sign-ups"], signupRows) : "") + "</section>";
  } catch { return "<section><h2>AI Edge newsletter intelligence</h2><p>Unavailable.</p></section>"; }
}
