import test from "node:test";
import assert from "node:assert/strict";
import { productionHeadroomOriginAllowed, headroomConfigurationIssue } from "../services/shared/utils/headroomOrigin.js";

test("production Headroom allows only dedicated AIMS private origins and exact paths", () => {
  for (const accepted of ["http://headroom.zeroth-kara.internal:8787", "http://headroom:8787/v1", "http://127.0.0.1:8787/v1/compress"]) assert.ok(productionHeadroomOriginAllowed(accepted));
  const rejected = [
    "https://liable-loreen-jonathanharris-57884580.koyeb.app", "http://hive.liable-loreen.internal:8787",
    "http://headroom.zeroth-kara.internal.evil.example:8787", "http://headroom.zeroth-kara.internal:8000",
    "http://user:pass@headroom:8787", "http://headroom:8787/admin",
    "http://headroom:8787/?probe=true", "https://headroom:8787",
  ];
  for (const base of rejected) assert.equal(productionHeadroomOriginAllowed(base), false);
});
test("production Headroom rejects the AIMS API credential and legacy alias", () => {
  const env = { NODE_ENV: "production", AIMS_API_KEY: "app-test", HEADROOM_PROXY_TOKEN: "private-test" };
  const base = "http://headroom.zeroth-kara.internal:8787";
  assert.equal(headroomConfigurationIssue(env, base, "private-test"), "");
  assert.equal(headroomConfigurationIssue(env, base, "app-test"), "unsafe-compression-credential");
  assert.equal(headroomConfigurationIssue({...env, HEADROOM_PROXY_TOKEN: "app-test"}, base, "app-test"), "unsafe-compression-credential");
  assert.equal(headroomConfigurationIssue(env, "https://example.com", "private-test"), "unsafe-compression-origin");
});
test("production defaults stage compression disabled with dedicated binding and no auto mutation", async () => {
  const { readFile } = await import("node:fs/promises");
  const { parse } = await import("dotenv");
  const defaults = parse(await readFile(new URL("../config/production.defaults.env", import.meta.url)));
  const overlay = parse(await readFile(new URL("../config/koyeb.production.env.template", import.meta.url)));
  assert.equal(defaults.HEADROOM_ENABLED, "false");
  assert.equal(defaults.HEADROOM_REQUIRED, "false");
  assert.equal(defaults.HEADROOM_BASE_URL, "");
  assert.equal(overlay.HEADROOM_PROXY_TOKEN, "{{ secret.HEADROOM_PROXY_TOKEN }}");
  const workflow = await readFile(new URL("../.github/workflows/koyeb-deployment-watch.yml", import.meta.url), "utf8");
  assert.ok(!workflow.includes("restoreHeadroomProduction"));
  assert.ok(workflow.includes("verifyHeadroomProduction"));
});

test("production compression and readiness never contact stale public or HIVE-private references", async () => {
  const { compressForOpenRouter } = await import("../services/shared/utils/headroom.js");
  const { probeHeadroom } = await import("../services/shared/readiness/dependencyProbes.js");
  const env = { NODE_ENV: "production", HEADROOM_ENABLED: "true", HEADROOM_MIN_INPUT_CHARS: "1", HEADROOM_ROUTES: "metadata", HEADROOM_PROXY_TOKEN: "synthetic-token" };
  const before = Object.fromEntries([...Object.keys(env), "HEADROOM_BASE_URL"].map(k => [k, process.env[k]]));
  const previousFetch = globalThis.fetch;
  const messages = [{ role: "user", content: "Synthetic ".repeat(120) }];
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("must not fetch"); };
  try {
    for (const base of ["https://liable-loreen-jonathanharris-57884580.koyeb.app", "http://hive.liable-loreen.internal:8787"]) {
      Object.assign(process.env, env, { HEADROOM_BASE_URL: base });
      const result = await compressForOpenRouter({ routeName: "metadata", model: "synthetic", messages });
      assert.deepEqual(result.messages, messages);
      assert.equal(result.reason, "unsafe-compression-origin");
      const readiness = await probeHeadroom({ env: process.env, force: true, fetchImpl: globalThis.fetch });
      assert.equal(readiness.detail, "unsafe-compression-origin");
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = previousFetch;
    for (const [k,v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
