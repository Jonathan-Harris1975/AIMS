import test from "node:test";
import assert from "node:assert/strict";
import { fetchSpendFx } from "../services/ops/spendFx.js";
const key = "f".repeat(43);
const env = { AIMS_FX_EGRESS_MODE: "sage", AIMS_FX_EGRESS_CALLER_TOKEN: key };
const row = { base: "USD", quote: "GBP", date: "2026-10-23", rate: 0.75 };
test("selected FX is one exact SAGE request and returns existing provenance shape", async () => {
  const result = await fetchSpendFx("2026-10-25", { env, fetchImpl: async (url, options) => {
    assert.equal(url, "https://sage.jonathan-harris.online/v1/egress/aims/fx/usd-gbp?date=2026-10-25");
    assert.equal(options.redirect, "error");
    assert.deepEqual(options.headers, { authorization: "Bearer " + key, accept: "application/json" });
    return Response.json(row);
  } });
  assert.equal(result.rate, 0.75);
  assert.match(result.source, /Frankfurter/);
});
test("selected response denial, malformed, extra data, stale or ambiguous never falls back", async () => {
  const fixtures = [() => new Response("", { status: 503 }), () => new Response("", { status: 302 }),
    () => Response.json({ ...row, extra: true }), () => Response.json({ ...row, rate: 0 }),
    () => Response.json({ ...row, date: "2026-09-01" }), () => new Response("x".repeat(513), { headers: { "content-type": "application/json" } }),
    () => { throw new Error("unknown"); }];
  for (const fixture of fixtures) {
    let n = 0;
    await assert.rejects(fetchSpendFx("2026-10-25", { env, fetchImpl: async url => {
      n++; assert.match(url, /^https:\/\/sage\./); return fixture();
    } }));
    assert.equal(n, 1);
  }
});
test("invalid mode, missing/shared token and invalid date make zero calls", async () => {
  for (const selection of [{ ...env, AIMS_FX_EGRESS_MODE: "SGAE" }, { ...env, AIMS_FX_EGRESS_CALLER_TOKEN: "" },
    { ...env, OPS_EVENT_AIMS_TOKEN: key }]) {
    await assert.rejects(fetchSpendFx("2026-10-25", { env: selection, fetchImpl: () => assert.fail("network forbidden") }));
  }
  await assert.rejects(fetchSpendFx("2026-02-30", { env, fetchImpl: () => assert.fail("network forbidden") }));
});
