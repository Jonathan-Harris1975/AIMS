import { MONTHLY_COMMERCIAL_MAX_BYTES, monthlyWindow, summariseMonthlyCommercial } from "./monthly.js";

async function readRetainedMonth(key, maxBytes) {
  const { getObjectAsBuffer } = await import("../shared/utils/r2-client.js");
  try {
    return await getObjectAsBuffer("metaSystem", key, { maxBytes });
  } catch (error) {
    if (error?.name === "NoSuchKey" || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

export async function readCommercialMonthly({ month, now = new Date(), read = readRetainedMonth }) {
  if (!monthlyWindow(month, now)) return { month: null, status: "invalid", reason: "invalid_or_open_month" };
  const raw = await read(`reports/commercial-intelligence/${month}.json`, MONTHLY_COMMERCIAL_MAX_BYTES);
  let payload = null;
  if (raw !== null) {
    if (!Buffer.isBuffer(raw) || raw.length > MONTHLY_COMMERCIAL_MAX_BYTES) throw new Error("Invalid retained response");
    try { payload = JSON.parse(raw.toString("utf8")); }
    catch { payload = undefined; }
    if (payload === null) payload = undefined; // Distinguish JSON null from a missing object.
  }
  return summariseMonthlyCommercial(payload, { month, now });
}

export function makeCommercialMonthlyHandler({ read = readRetainedMonth, clock = () => new Date() } = {}) {
  return async function handleCommercialMonthly(req, res) {
    res.set("Cache-Control", "private, no-store");
    if (req.aimsAuth?.strategy !== "suite-bearer") {
      return res.status(401).json({ ok: false, status: "unavailable", reason: "unauthorized" });
    }
    const now = clock();
    const { month } = req.query;
    if (Object.keys(req.query).length !== 1 || !monthlyWindow(month, now)) {
      return res.status(400).json({ ok: false, status: "invalid", reason: "invalid_or_open_month" });
    }
    try {
      const report = await readCommercialMonthly({ month, now, read });
      const statusCode = report.status === "invalid" ? 422 : 200;
      return res.status(statusCode).json({ ok: ["complete", "partial"].includes(report.status), status: report.status, report });
    } catch {
      return res.status(503).json({ ok: false, status: "unavailable", reason: "commercial_evidence_unavailable" });
    }
  };
}
