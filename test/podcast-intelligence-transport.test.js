import test from "node:test";
import assert from "node:assert/strict";

test("the bounded Podcast Index mode does not follow redirects, log bodies or accept excess bytes", async t => {
  const names = ["API_KEY_PODCAST_INDEX", "API_SECRET_PODCAST_INDEX"];
  const prior = names.map(name => process.env[name]);
  const restore = () => names.forEach((name, i) => {
    if (prior[i] === undefined) delete process.env[name];
    else process.env[name] = prior[i];
  });
  process.env[names[0]] = "isolated-fixture-key";
  process.env[names[1]] = "isolated-fixture-secret";
  let rawRequest;
  try {
    ({ rawRequest } = await import("../services/shared/utils/podcastIndexClient.js?bounded-fixture"));
  } finally { restore(); }
  const replies = [
    new Response("there are too many bytes here"),
    new Response("private", { status: 200 }),
    new Response('{"status":"true"}', { status: 200 }),
  ];
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(new URL(url).origin, "https://api.podcastindex.org");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    return replies.shift();
  });
  const options = { maxResponseBytes: 18, timeoutMs: 500, redirect: "error" };
  const path = "/episodes/byitunesid";
  await assert.rejects(rawRequest(path, options), /size limit/);
  await assert.rejects(rawRequest(path, options), { message: "Podcast Index JSON parse error" });
  assert.deepEqual(await rawRequest(path, options), { status: "true" });
  assert.equal(fetchMock.mock.callCount(), 3);
});
