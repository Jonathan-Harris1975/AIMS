import assert from "node:assert/strict";
import test from "node:test";
import request from "supertest";

process.env.NODE_ENV = "test";
process.env.ALLOW_EPHEMERAL_STATE = "true";
const { app } = await import("../server.js");
const path = "/ops/restricted-workspace/capability";
const fixtureBearer = "test-aims-restricted-status-bearer";

function withAuth(fn, overrides = {}) {
  const environment = {
    AIMS_API_KEY: fixtureBearer,
    AI_SUITE_API_KEY: undefined,
    AIMS_ALLOW_UNAUTHENTICATED_DEV: undefined,
    ...overrides,
  };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  const set = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  set(environment);
  return Promise.resolve().then(fn).finally(() => set(previous));
}

function authorized(method = "get", suffix = "") {
  return request(app)[method](path + suffix).set("Authorization", "Bearer " + fixtureBearer);
}

test("canonical authenticated HTTP read reports exact inactive policy with no credentials or claims", async () => {
  await withAuth(async () => {
    const rsp = await authorized().set("X-Request-Id", "external-fixture-id")
      .set("X-Comms-Hub-Actor", "unverified-owner-claim");
    assert.equal(rsp.status, 200);
    assert.equal(rsp.headers["cache-control"], "no-store");
    assert.notEqual(rsp.headers["x-request-id"], "external-fixture-id");
    assert.deepEqual(rsp.body, {
      schema: "restricted-workspace/v1",
      enabled: false,
      mode: "off",
      reason: "processor_unverified",
    });
  });
});

test("missing/incorrect authorization and other scopes cannot expose capability", async () => {
  await withAuth(async () => {
    for (const supplied of [null, "unrelated-audit-fixture", "incorrect-fixture"]) {
      const req = request(app).get(path);
      if (supplied) req.set("Authorization", "Bearer " + supplied);
      const rsp = await req;
      assert.equal(rsp.status, 401);
      assert.equal(rsp.headers["cache-control"], "no-store");
      assert.equal(rsp.headers["www-authenticate"], "Bearer");
      assert.deepEqual(rsp.body, { ok: false, error: "unauthorized" });
    }
  }, { AUDIT_CALLBACK_TOKEN: "unrelated-audit-fixture" });
});

test("ordinary unauthenticated development is not an exception for the capability endpoint", async () => {
  await withAuth(async () => {
    const rsp = await request(app).get(path);
    assert.equal(rsp.status, 401);
    assert.equal(rsp.headers["cache-control"], "no-store");
    assert.equal(rsp.body.error, "unauthorized");
  }, { AIMS_API_KEY: undefined, AIMS_ALLOW_UNAUTHENTICATED_DEV: "true" });
});

test("route rejects every attempted write and payload before generic parsing", async () => {
  await withAuth(async () => {
    for (const method of ["post", "put", "patch", "delete", "head"]) {
      const rsp = await authorized(method).set("Content-Type", "application/json").send("{malformed");
      assert.equal(rsp.status, 405);
      assert.equal(rsp.headers.allow, "GET");
      assert.equal(rsp.headers["cache-control"], "no-store");
    }
    for (const req of [authorized("get", "?owner=synthetic"), authorized().set("Content-Type", "application/json").send("{malformed")]) {
      const rsp = await req;
      assert.equal(rsp.status, 400);
      assert.deepEqual(rsp.body, { error: "invalid_capability_request" });
    }
    const issuance = await request(app).post("/ops/restricted-workspace/grant")
      .set("Authorization", "Bearer " + fixtureBearer).send({});
    assert.equal(issuance.status, 404);
  });
});
