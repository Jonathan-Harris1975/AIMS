import test from "node:test";
import assert from "node:assert/strict";
import worker from "../workers/newsletter-confirm-proxy/worker.js";

const TOKEN = "a".repeat(43);
const ORIGIN = "https://aims.sage.binding.internal";
const BINDING_TOKEN = "C".repeat(43);
const SOURCE_SHA = "b".repeat(40);

test("health reports only a valid full source SHA", async () => {
  const response = await worker.fetch(
    new Request("https://confirm.jonathan-harris.online/health"),
    { SOURCE_COMMIT_SHA: SOURCE_SHA },
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: "newsletter-confirm-proxy",
    source_commit_sha: SOURCE_SHA,
  });

  const unattested = await worker.fetch(
    new Request("https://confirm.jonathan-harris.online/health"),
    {},
  );
  assert.equal(unattested.status, 503);
  assert.equal((await unattested.json()).source_commit_sha, null);
});

test("confirmation proxy forwards only the branded confirmation endpoint without logging its token", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  const calls = [];
  const logs = [];
  const binding = { async fetch(request) {
    calls.push(new Request(request));
    return new Response("upstream response", { status: 200 });
  } };
  globalThis.fetch = async () => { throw new Error("public fallback forbidden"); };
  console.info = (entry) => logs.push(entry);
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
  });

  const response = await worker.fetch(new Request(
    `https://confirm.jonathan-harris.online/newsletter/confirm/${TOKEN}?source=test`,
  ), { SOURCE_COMMIT_SHA: SOURCE_SHA, AIMS_SAGE: binding, AIMS_NEWSLETTER_SAGE_BINDING_TOKEN: BINDING_TOKEN });

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).origin, ORIGIN);
  assert.equal(new URL(calls[0].url).pathname, `/ingress/aims/newsletter/newsletter/confirm/${TOKEN}`);
  assert.equal(new URL(calls[0].url).search, "");
  assert.equal(calls[0].headers.get("x-sage-aims-newsletter-binding-token"), BINDING_TOKEN);
  assert.equal(JSON.stringify(logs).includes(TOKEN), false);
  assert.equal(JSON.stringify(logs).includes("source=test"), false);
});

test("confirmation proxy rejects unrelated paths and methods before forwarding", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  globalThis.fetch = async () => { throw new Error("unexpected upstream request"); };
  console.info = () => {};
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
  });

  const otherPath = await worker.fetch(new Request("https://confirm.jonathan-harris.online/other"));
  assert.equal(otherPath.status, 404);

  const otherMethod = await worker.fetch(new Request(
    `https://confirm.jonathan-harris.online/newsletter/confirm/${TOKEN}`,
    { method: "POST" },
  ));
  assert.equal(otherMethod.status, 405);
});


test("branded unsubscribe uses the same private role and no fallback or redirect", async () => {
  const url = `https://confirm.jonathan-harris.online/newsletter/unsubscribe/${TOKEN}`;
  assert.equal((await worker.fetch(new Request(url), {})).status, 503);
  let calls = 0;
  const env = { AIMS_NEWSLETTER_SAGE_BINDING_TOKEN: BINDING_TOKEN, AIMS_SAGE: { async fetch(req) {
    calls++;
    assert.equal(req.url, ORIGIN + `/ingress/aims/newsletter/newsletter/unsubscribe/${TOKEN}`);
    assert.equal(req.headers.has('cookie'), false);
    assert.equal(req.headers.has('authorization'), false);
    return new Response(null, { status: 302, headers: { location: 'https://unverified.example/' } });
  } } };
  const response = await worker.fetch(new Request(url, { headers: { cookie: 'private', authorization: 'Bearer fake' } }), env);
  assert.equal(response.status, 502);
  assert.equal(response.headers.has('location'), false);
  assert.equal(calls, 1);
});
