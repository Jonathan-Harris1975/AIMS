import { readCommercialMonthly } from "../../services/commercial-intelligence/readMonthly.js";

const SCHEMA = "content-commercial-evidence/v1";
const STATES = new Set(["complete", "partial", "unavailable"]);
const SOURCES = {
  kdpEarned: "Earned KDP royalties",
  kdpPaid: "Settled KDP cash",
  affiliateActions: "Affiliate commission",
  affiliatePaid: "Settled affiliate cash",
  costs: "Period costs",
  discovery: "Audience, referral and verified link evidence",
};

function closedMonth(capturedAt) {
  const at = new Date(capturedAt);
  if (!Number.isFinite(at.getTime())) throw new Error("Invalid commercial evidence capture time");
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

const unavailable = month => ({ schemaVersion: SCHEMA, month, status: "unavailable", sourceCoverage: {} });

export function validateContentCommercialEvidence(value, capturedAt) {
  const month = closedMonth(capturedAt);
  if (value?.schemaVersion !== SCHEMA || value.month !== month || !STATES.has(value.status)) return unavailable(month);
  if (value.status === "unavailable") return unavailable(month);
  const coverage = value.sourceCoverage;
  if (!coverage || !Object.keys(SOURCES).every(key => STATES.has(coverage[key]))) return unavailable(month);
  const sourceCoverage = Object.fromEntries(Object.keys(SOURCES).map(key => [key, coverage[key]]));
  if (!Object.values(sourceCoverage).some(state => state !== "unavailable")) return unavailable(month);
  return { schemaVersion: SCHEMA, month, status: value.status, sourceCoverage };
}

export async function collectContentCommercialEvidence({ capturedAt, read = readCommercialMonthly, timeoutMs = 2000 }) {
  const month = closedMonth(capturedAt);
  let timeout;
  try {
    const report = await Promise.race([
      Promise.resolve().then(() => read({ month, now: new Date(capturedAt) })),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Retained commercial read timed out")), timeoutMs); }),
    ]);
    if (report?.month !== month) return unavailable(month);
    return validateContentCommercialEvidence({
      schemaVersion: SCHEMA, month, status: report.status,
      sourceCoverage: {
        ...report.components, costs: report.coverage?.costs, discovery: report.coverage?.discovery,
      },
    }, capturedAt);
  } catch {
    return unavailable(month);
  } finally {
    clearTimeout(timeout);
  }
}

export function renderContentCommercialEvidence(value) {
  if (!value) return ""; // Original sealed snapshots are not reconstructed with new evidence.
  const lines = Object.entries(SOURCES).flatMap(([key, label]) => {
    const state = value.sourceCoverage?.[key];
    return STATES.has(state) ? ["<li>" + label + ": " + state + ".</li>"] : [];
  });
  const month = typeof value.month === "string" && /^2[0-9]{3}-(0[1-9]|1[0-2])$/.test(value.month) ? value.month : "unavailable";
  const status = STATES.has(value.status) ? value.status : "unavailable";
  return "<section><h2>Reviewed monthly commercial evidence</h2><p>Closed UTC month: " + month + "; coverage: " + status + ".</p>"
    + (lines.length ? "<ul>" + lines.join("") + "</ul>" : "<p>No verified input available. This does not mean zero.</p>")
    + "<p>Coverage only. Financial amounts and source records remain in the separate authenticated commercial report.</p></section>";
}
