import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readWeeklyManifest, recoverExistingWeeklyPublication } from "../services/blog/weekly/existingPublication.js";

const week = "2026-W52";
const slug = "2026-w52-practical-ai";
const url = "https://example.com/blog/posts/" + slug + "/";
const row = { id: week, week, slug, url, canonical_url: url, title: "Practical AI",
  published_at: "2026-12-28T04:00:00Z" };
function fixture(overrides = {}) {
  const events = [];
  const deps = {
    manifest: { items: [row] }, week, prefix: "blog", expectedUrl: () => url,
    rssKey: "feed.xml", feedUrl: "https://example.com/feed.xml",
    readObject: async (bucket, key) => {
      events.push([bucket, key]);
      if (key.endsWith("post.json")) return JSON.stringify({ ...row, ok: true });
      if (key.endsWith("index.html")) return `<link href="${url}" rel="canonical"/>`;
      return "<rss><channel></channel></rss>";
    },
    verifyFeed: async () => ({ ok: true }),
    publishFeed: async () => { events.push("rss"); return { feedUrl: "https://example.com/feed.xml" }; },
    verifyPage: async () => ({ ok: true, status: 200 }),
    verifyBriefs: async () => ({ ok: true }),
    rebuild: async () => { events.push("rebuild"); return { ok: true }; },
    ...overrides,
  };
  return { deps, events };
}

test("existing exact article and verified public handoffs require no new writes", async () => {
  const { deps, events } = fixture();
  const result = await recoverExistingWeeklyPublication(deps);
  assert.equal(result.ok, true);
  assert.equal(result.existing.url, url);
  assert.equal(result.skipped, true);
  assert.deepEqual(events, [["blog", "blog/posts/" + slug + "/post.json"], ["blog", "blog/posts/" + slug + "/index.html"]]);
});
test("recovery repairs definitively missing feed and 404 article only", async () => {
  let checks = 0;
  let pageChecks = 0;
  const { deps, events } = fixture({
    verifyFeed: async () => ({ ok: ++checks > 1 }),
    verifyPage: async () => ++pageChecks === 1 ? { ok: false, status: 404 } : { ok: true, status: 200 },
  });
  const result = await recoverExistingWeeklyPublication(deps);
  assert.equal(result.ok, true);
  assert.equal(events.filter(e => e === "rss").length, 1);
  assert.equal(events.filter(e => e === "rebuild").length, 1);
});
test("origin present but publicly stale: no write and no regeneration", async () => {
  const { deps, events } = fixture({ verifyFeed: async () => ({ ok: false }) });
  const original = deps.readObject;
  deps.readObject = (bucket, key) => bucket === "blogRss" ? Promise.resolve("<rss>" + url + "</rss>") : original(bucket, key);
  const result = await recoverExistingWeeklyPublication(deps);
  assert.equal(result.reason, "weekly-rss-public-unverified");
  assert.equal(result.partialFailure, true);
  assert.equal(result.ok, false);
  assert.ok(!events.includes("rss") && !events.includes("rebuild"));
});
test("uncertain identity and page fetch failure must not create another article or rebuild", async () => {
  const dup = fixture({ manifest: { items: [row, { ...row, slug: "other" }] } });
  assert.equal((await recoverExistingWeeklyPublication(dup.deps)).reason, "weekly-existing-identity-unverified");
  assert.deepEqual(dup.events, []);
  const uncertain = fixture({ verifyPage: async () => ({ ok: false, status: 503 }) });
  assert.equal((await recoverExistingWeeklyPublication(uncertain.deps)).reason, "weekly-website-public-unverified");
  assert.ok(!uncertain.events.includes("rebuild"));
});
test("existing confirmed article keeps an outstanding editorial brief unresolved", async () => {
  const { deps } = fixture({ verifyBriefs: async () => ({ ok: false, reconciliationRequired: true }) });
  const result = await recoverExistingWeeklyPublication(deps);
  assert.equal(result.ok, false);
  assert.equal(result.partialFailure, true);
  assert.equal(result.reason, "weekly-brief-reconciliation-required");
});
test("missing manifest permitted; unreadable or malformed manifest fails closed", async () => {
  assert.deepEqual((await readWeeklyManifest(async () => { throw Object.assign(new Error("missing"), { name: "NoSuchKey" }); }, "posts")).items, []);
  await assert.rejects(readWeeklyManifest(async () => { throw Error("temporary outage"); }, "posts"), /temporary outage/);
  await assert.rejects(readWeeklyManifest(async () => "{}", "posts"), /Invalid weekly manifest/);
});
test("weekly builder checks persisted publication before claim and paid generation", () => {
  const source = readFileSync(new URL("../services/blog/weekly/buildWeeklyBlogPost.js", import.meta.url), "utf8");
  const builder = source.slice(source.indexOf("async function buildWeeklyBlogPostImpl"));
  assert.ok(builder.indexOf("await recoverExistingWeeklyPublication") < builder.indexOf("await claimPendingEditorialBriefs"));
  assert.ok(builder.indexOf("if (existing) return existing") < builder.indexOf("await generateStructuredWeeklyPackage"));
  assert.match(builder, /partialFailure: !feedVerification.ok \|\| !rebuild.ok/);
});
