import test from "node:test";
import assert from "node:assert/strict";
import { serpLookup } from "../services/outreach/services/outreachCore.js";

const lookUp = (data, controls = {}) => serpLookup("public topic", {
  apiKey: "test-fixture",
  client: { async get(_url, options) {
    assert.equal(options.params.num, undefined, "use the documented Google Search request");
    assert.equal(options.maxRedirects, 0);
    if (controls.error) throw controls.error;
    return { data };
  } },
});

test("Guest Article distinguishes provider-confirmed empty discovery from incomplete or failed search", async () => {
  assert.deepEqual(await lookUp({
    search_metadata: { status: "Success" },
    search_information: { organic_results_state: "Fully empty" },
    error: "No results",
  }), []);
  const results = [{ title: "example", link: "https://example.org" }];
  assert.deepEqual(await lookUp({ search_metadata: { status: "Success" }, organic_results: results }), results);
  await assert.rejects(lookUp({ search_metadata: { status: "Queued" } }), { code: "guest_article_search_unconfirmed" });
  await assert.rejects(lookUp({ search_metadata: { status: "Error" }, error: "provider detail" }), { code: "guest_article_search_failed" });
  await assert.rejects(lookUp({ malformed: true }), { code: "guest_article_search_unconfirmed" });
});

test("Guest Article discovery emits safe typed errors instead of leaking request details", async () => {
  const cause = Object.assign(new Error("private value"), { response: { status: 400 }, config: { api_key: "private value" } });
  await assert.rejects(lookUp(null, { error: cause }), (error) => {
    assert.equal(error.code, "guest_article_search_request_rejected");
    assert.equal(error.statusCode, 502);
    assert.equal(error.config, undefined);
    assert.doesNotMatch(error.message, /private value/);
    return true;
  });
  await assert.rejects(lookUp(null, { error: { response: { status: 429 } } }), { code: "guest_article_search_rate_limited" });
});
