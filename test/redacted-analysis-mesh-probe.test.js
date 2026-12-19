import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, request as sendHttp } from "node:http";
import test from "node:test";
import request from "supertest";
import {
  REDACTED_MESH_PROBE_PATH as PATH, REDACTED_MESH_PROBE_PORT as PORT, startRedactedMeshProbe,
} from "../services/redacted-analysis/meshProbe.js";

const BIND = "10.23.51.6";
const PEER = "10.23.51.17";
const HOST = "aims.zeroth-kara.internal";
const TOKEN = "synthetic-mesh-probe-fixture-only-never-a-live-secret";
const SUITE = "synthetic-separate-suite-fixture-only-never-a-live-secret";
const SERVICE = "00010000-1234-1234-1234-123456789012";
const ORG = "00020000-1234-1234-1234-123456789012";
const SHA = "a".repeat(40);
const ENV = {
  NODE_ENV: "production",
  KOYEB_SERVICE_PRIVATE_DOMAIN: HOST,
  KOYEB_REGION: "fra",
  KOYEB_SERVICE_ID: SERVICE,
  KOYEB_ORGANIZATION_ID: ORG,
  KOYEB_GIT_SHA: SHA,
  KOYEB_PORT_18768_PROTOCOL: "tcp",
  AIMS_API_KEY: SUITE,
  AIMS_REDACTED_MESH_PROBE_ENABLED: "true",
  AIMS_REDACTED_MESH_PROBE_REGION: "fra",
  AIMS_REDACTED_MESH_PROBE_SERVICE_ID: SERVICE,
  AIMS_REDACTED_MESH_PROBE_ORGANIZATION_ID: ORG,
  AIMS_REDACTED_MESH_PROBE_GIT_SHA: SHA,
  AIMS_REDACTED_MESH_PROBE_BIND_IPV4: BIND,
  AIMS_REDACTED_MESH_PROBE_HIVE_IPV4: PEER,
  AIMS_REDACTED_MESH_PROBE_TOKEN: TOKEN,
};
const snapshot = () => ({ mesh: [{ family: "IPv4", address: BIND, internal: false }] });

function fixture({ env = ENV, publicPort = 3000, interfaceSnapshot = snapshot, listenError = false } = {}) {
  class ServerFixture extends EventEmitter {
    listen(options) {
      this.listenOptions = options;
      process.nextTick(() => {
        if (listenError) this.emit("error", new Error("untrusted diagnostic never logged"));
        else this.emit("listening");
      });
    }
    setTimeout(timeout) { this.socketTimeout = timeout; }
    close(callback) {
      this.closed = true;
      this.emit("close");
      callback();
    }
    closeAllConnections() { this.socketsClosed = true; }
  }
  const events = [];
  const server = new ServerFixture();
  const probe = startRedactedMeshProbe({
    env, publicPort, interfaceSnapshot,
    report: (outcome) => events.push(outcome),
    serverFactory(options, handler) {
      server.options = options;
      server.on("request", handler);
      return server;
    },
  });
  return { probe, events, server };
}

function check(server, {
  authorization = ["Bearer " + TOKEN], host = [HOST + ":" + PORT], method = "GET", url = PATH,
  localAddress = BIND, remoteAddress = PEER, headers = {}, event = "request",
} = {}) {
  let result;
  server.emit(event, {
    method, url, socket: { localAddress, remoteAddress },
    headers: { host: host[0], authorization: authorization[0], ...headers },
    headersDistinct: {
      host, authorization,
      ...Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, [value]])),
    },
    on() { throw new Error("request data must never be read"); },
  }, {
    writeHead(status, responseHeaders) { result = { status, headers: responseHeaders }; },
    end(body) { assert.equal(body, undefined); },
  });
  return result;
}

test("default-off does not inspect network interfaces or start a server", () => {
  const result = fixture({ env: {}, interfaceSnapshot() { throw new Error("no network"); } });
  assert.equal(result.probe, null);
  assert.equal(result.server.options, undefined);
  assert.deepEqual(result.events, []);
});

test("actual release and private socket conditions are individually required", () => {
  for (const env of [
    { NODE_ENV: "test" }, { KOYEB_SERVICE_PRIVATE_DOMAIN: undefined }, { KOYEB_REGION: "iad" },
    { KOYEB_SERVICE_ID: ORG }, { KOYEB_ORGANIZATION_ID: SERVICE }, { KOYEB_GIT_SHA: "b".repeat(40) },
    { KOYEB_PORT_18768_PROTOCOL: "http" }, { AIMS_REDACTED_MESH_PROBE_REGION: "" },
    { AIMS_REDACTED_MESH_PROBE_GIT_SHA: "" },
    { AIMS_REDACTED_MESH_PROBE_BIND_IPV4: "0.0.0.0" }, { AIMS_REDACTED_MESH_PROBE_BIND_IPV4: "8.8.8.8" },
    { AIMS_REDACTED_MESH_PROBE_BIND_IPV4: "127.0.0.1" }, { AIMS_REDACTED_MESH_PROBE_BIND_IPV4: "10.0.0.1" },
    { AIMS_REDACTED_MESH_PROBE_HIVE_IPV4: "127.0.0.1" }, { AIMS_REDACTED_MESH_PROBE_HIVE_IPV4: BIND },
    { AIMS_REDACTED_MESH_PROBE_HIVE_IPV4: "::ffff:10.23.51.17" },
    { AIMS_REDACTED_MESH_PROBE_TOKEN: "" }, { AIMS_REDACTED_MESH_PROBE_TOKEN: SUITE },
    { AIMS_REDACTED_MESH_PROBE_TOKEN: TOKEN + "\n" }, { AI_SUITE_API_KEY: TOKEN },
    { OPENROUTER_API_KEY: TOKEN }, { AIMS_REDACTED_ANALYSIS_SERVICE_TOKEN: TOKEN },
  ]) {
    const result = fixture({ env: { ...ENV, ...env } });
    assert.equal(result.probe, null, JSON.stringify(env));
    assert.equal(result.server.options, undefined);
    assert.deepEqual(result.events, ["configuration_rejected"]);
  }
});

test("never binds the public port or substitutes a missing/malformed interface", () => {
  for (const value of [PORT, "node-port", 0]) assert.equal(fixture({ publicPort: value }).probe, null);
  assert.equal(fixture({ interfaceSnapshot: () => ({}) }).probe, null);
  assert.equal(fixture({ interfaceSnapshot: () => ({
    ...snapshot(), other: [{ family: "IPv4", address: PEER, internal: false }],
  }) }).probe, null);
  assert.equal(fixture({ interfaceSnapshot() { throw new Error("untrusted diagnostics"); } }).probe, null);
});

test("exact mesh request gets content-free 204 and closes independently on stop", async () => {
  const { probe, server, events } = fixture();
  assert.equal(await probe.ready, true);
  assert.deepEqual(server.listenOptions, { port: PORT, host: BIND, exclusive: true });
  assert.equal(server.maxRequestsPerSocket, 1);
  assert.equal(server.maxConnections, 8);
  assert.equal(server.options.headersTimeout, 2000);
  assert.equal(server.socketTimeout, 2500);
  assert.deepEqual(check(server), {
    status: 204,
    headers: { "Cache-Control": "no-store", Connection: "close", "X-Content-Type-Options": "nosniff" },
  });
  await Promise.all([probe.stop(), probe.stop()]);
  assert.equal(server.closed, true);
  assert.equal(server.socketsClosed, true);
  assert.deepEqual(events, ["listening"]);
});

test("only the exact bodyless canonical GET, verified peer and scoped token are recognised", async () => {
  const { probe, server } = fixture();
  await probe.ready;
  for (const options of [
    { remoteAddress: "10.23.51.18", headers: { "x-forwarded-for": PEER } },
    { localAddress: "10.23.51.8" }, { host: ["public.fixture.example"] }, { host: [HOST, HOST] },
    { authorization: [] }, { authorization: ["Bearer " + SUITE] },
    { authorization: ["Bearer " + TOKEN, "Bearer " + TOKEN] }, { authorization: ["Bearer " + TOKEN + "\n"] },
    { url: PATH + "/" }, { url: PATH + "?ignored=false" }, { url: "http://" + HOST + PATH },
    { method: "HEAD" }, { method: "POST" }, { url: "/ops/redacted-analysis/readiness" },
    { method: "POST", url: "/ops/redacted-analysis/analyse" },
    { headers: { "content-length": "1" } }, { headers: { "transfer-encoding": "chunked" } },
    { headers: { "content-encoding": "gzip" } },
    { event: "checkContinue" }, { event: "checkExpectation" },
  ]) assert.equal(check(server, options).status, 404, JSON.stringify(options));
  for (const event of ["upgrade", "connect", "clientError"]) {
    let destroyed = false;
    server.emit(event, {}, { destroy() { destroyed = true; } });
    assert.equal(destroyed, true);
  }
  await probe.stop();
});

test("real Node HTTP parser and probe handler give only the expected synthetic receipt", async () => {
  let http;
  const probe = startRedactedMeshProbe({
    env: ENV, publicPort: 3000, interfaceSnapshot: snapshot,
    serverFactory(options, handler) {
      // Transport/peer addresses are simulated; HTTP framing and response are not.
      http = createServer(options, (incoming, outgoing) => handler({
        method: incoming.method, url: incoming.url, headers: incoming.headers,
        headersDistinct: incoming.headersDistinct, socket: { localAddress: BIND, remoteAddress: PEER },
      }, outgoing));
      const listen = http.listen.bind(http);
      http.listen = () => listen({ port: 0, host: "127.0.0.1" });
      return http;
    },
  });
  assert.equal(await probe.ready, true);
  const send = (headers, path = PATH) => new Promise((resolve, reject) => {
    const req = sendHttp({
      hostname: "127.0.0.1", port: http.address().port, path,
      headers: { Host: HOST + ":" + PORT, ...headers },
    }, (response) => {
      let body = "";
      response.on("data", (part) => { body += part.toString("utf8"); });
      response.on("end", () => resolve([response.statusCode, response.headers["cache-control"], body]));
    });
    req.on("error", reject);
    req.end();
  });
  try {
    const authorized = { Authorization: "Bearer " + TOKEN };
    assert.deepEqual(await send(authorized), [204, "no-store", ""]);
    assert.deepEqual(await send({}), [404, "no-store", ""]);
    assert.deepEqual(await send({ Authorization: [authorized.Authorization, authorized.Authorization] }), [404, "no-store", ""]);
    assert.deepEqual(await send(authorized, PATH + "?invalid"), [404, "no-store", ""]);
    assert.deepEqual(await send(authorized, "/ops/redacted-analysis/readiness"), [404, "no-store", ""]);
  } finally {
    await probe.stop();
  }
  assert.equal(http.listening, false);
});

test("listener error is content-free and shutdown does not throw", async () => {
  const { probe, events, server } = fixture({ listenError: true });
  assert.equal(await probe.ready, false);
  assert.deepEqual(events, ["listener_unavailable"]);
  await probe.stop();
  assert.equal(server.socketsClosed, true);
});

test("public AIMS entry point never mounts the mesh listener or inference endpoints", async () => {
  process.env.NODE_ENV = "test";
  process.env.ALLOW_EPHEMERAL_STATE = "true";
  process.env.AIMS_API_KEY = SUITE;
  const { app } = await import("../server.js");
  for (const [method, route] of [
    ["get", PATH], ["get", "/ops/redacted-analysis/readiness"], ["post", "/ops/redacted-analysis/analyse"],
  ]) {
    const response = await request(app)[method](route).set("Authorization", "Bearer " + SUITE);
    assert.equal(response.status, 404, `${method} ${route}`);
  }
});
