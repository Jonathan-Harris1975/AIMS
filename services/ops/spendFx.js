import { shiftDate } from "./openrouterSpend.js";

// Reference conversion only. Never send provider credentials to the FX service.
const SAGE_FX = "https://sage.jonathan-harris.online/v1/egress/aims/fx/usd-gbp";
const TOKEN = /^[A-Za-z0-9_-]{43,128}$/;

async function boundedReceipt(response) {
  if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") || "") ||
      !response.body) throw new Error("SAGE FX receipt is unverified");
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((bytes += value.length) > 512) throw new Error("SAGE FX receipt exceeds limit");
      chunks.push(value);
    }
    const row = JSON.parse(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString("utf8"));
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).sort().join(",") !== "base,date,quote,rate") {
      throw new Error("SAGE FX receipt shape is unverified");
    }
    return row;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function fetchSpendFx(date, { fetchImpl = fetch, env = process.env } = {}) {
  shiftDate(date, 0);
  const url = `https://api.frankfurter.dev/v2/rate/USD/GBP?date=${date}`;
  const mode = env.AIMS_FX_EGRESS_MODE ?? "legacy";
  if (mode !== "legacy" && mode !== "sage") throw new Error("Invalid AIMS FX egress mode");
  let row;
  if (mode === "sage") {
    const key = env.AIMS_FX_EGRESS_CALLER_TOKEN;
    if (typeof key !== "string" || !TOKEN.test(key) || Object.entries(env).some(([name, value]) =>
      name !== "AIMS_FX_EGRESS_CALLER_TOKEN" && /(?:TOKEN|KEY|SECRET|PASSWORD)$/.test(name) && value === key)) {
      throw new Error("AIMS FX caller identity unavailable");
    }
    const response = await fetchImpl(`${SAGE_FX}?date=${date}`, {
      method: "GET", headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(20_000),
    });
    row = await boundedReceipt(response);
  } else {
    const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Exchange-rate service HTTP ${response.status}`);
    row = await response.json();
  }
  shiftDate(row?.date, 0);
  if (row.base !== "USD" || row.quote !== "GBP" || typeof row.rate !== "number" ||
      !Number.isFinite(row.rate) || row.rate <= 0 || row.date > date || row.date < shiftDate(date, -7)) {
    throw new Error("Invalid or stale USD/GBP reference rate");
  }
  return { rate: row.rate, date: row.date, source: `Frankfurter (${url})` };
}
