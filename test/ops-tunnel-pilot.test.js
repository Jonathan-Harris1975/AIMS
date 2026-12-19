import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { startOpsTunnelPilot } from "../scripts/opsTunnelPilot.js";

test("disabled and missing-token pilots never start a connector", () => {
  const spawnConnector = () => assert.fail("unexpected spawn");
  assert.equal(startOpsTunnelPilot({ env: {}, spawnConnector }), null);
  const statuses = [];
  assert.equal(startOpsTunnelPilot({
    env: { AIMS_OPS_TUNNEL_ENABLED: "true" }, spawnConnector,
    onStatus: (status) => statuses.push(status),
  }), null);
  assert.deepEqual(statuses, ["missing_token"]);
});

test("loopback-only pilot exposes one fixed read-only status and isolates credentials", async (t) => {
  const signals = [];
  const spawnCalls = [];
  const child = Object.assign(new EventEmitter(), {
    unref() {},
    kill(signal) { signals.push(signal); },
  });
  let listening = true;
  const pilot = startOpsTunnelPilot({
    env: { AIMS_OPS_TUNNEL_ENABLED: "true", AIMS_OPS_TUNNEL_TOKEN: "fixture", OTHER_PRIVATE_VALUE: "not-for-connector" },
    spawnConnector: (...args) => {
      spawnCalls.push(args);
      return child;
    },
    serviceListening: () => listening,
  });
  t.after(pilot.stop);
  await once(pilot.origin, "listening");
  assert.equal(pilot.origin.address().address, "127.0.0.1");
  assert.equal(spawnCalls.length, 1);
  assert.deepEqual(spawnCalls[0][2].env, { TUNNEL_TOKEN: "fixture" });
  assert.ok(!spawnCalls[0][1].includes("fixture"));
  const base = "http://127.0.0.1:" + pilot.origin.address().port;
  const ready = await fetch(base + "/status");
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ready.json(), { status: "listening" });
  for (const path of ["/", "/status?x=1", "/ops", "/comms-hub"]) {
    assert.equal((await fetch(base + path)).status, 404);
  }
  for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
    assert.equal((await fetch(base + "/status", { method })).status, 405);
  }
  listening = false;
  assert.equal((await fetch(base + "/status")).status, 503);
  pilot.stop();
  pilot.stop();
  assert.deepEqual(signals, ["SIGTERM"]);
});
