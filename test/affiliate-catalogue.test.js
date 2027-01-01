import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { canonicalUdemyCourse, createImpactClient, selectUdemyProgramme } from "../services/affiliate/impact.js";
import { affiliateStatus, runAffiliateSync } from "../services/affiliate/catalogue.js";

const PROGRAMME = {
  AdvertiserName: "Udemy, Inc.", AdvertiserUrl: "https://www.udemy.com/", ContractStatus: "Active", CampaignId: "321",
  AllowsDeeplinking: "true", DeeplinkDomains: ["*.udemy.com"], TrackingLink: "https://trk.udemy.com/test",
};
const COURSE = "https://www.udemy.com/course/example-course/";
const BOOK = { ebookId: 1, title: "Book", bookUrl: "https://jonathan-harris.online/ebooks/book/" };
const NOW = Date.parse("2026-12-29T00:00:00Z");
const schema = readFileSync(new URL("../services/affiliate/migrations/001_catalogue.sql", import.meta.url), "utf8");

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function dbFixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;");
  sqlite.exec(schema);
  sqlite.exec("INSERT INTO affiliate_programs(provider,network,approval_status) VALUES ('udemy','impact','reported_approved')");
  sqlite.prepare("INSERT INTO affiliate_courses(course_id,provider,canonical_url,title,creator) VALUES (?,'udemy',?,'Course','Named educator')")
    .run("U01", COURSE);
  return {
    sqlite,
    async query(sql, params = []) {
      const statement = sqlite.prepare(sql);
      if (/^\s*SELECT/i.test(sql) || /\bRETURNING\b/i.test(sql)) return { results: statement.all(...params) };
      const result = statement.run(...params);
      return { results: [], meta: { changes: result.changes } };
    },
  };
}
const availability = async (url, options) => {
  assert.equal(url, COURSE);
  assert.equal(options.method, "HEAD");
  assert.equal(options.redirect, "manual");
  assert.equal(options.headers, undefined);
  return new Response(null, { status: 200 });
};

test("canonical URL and programme gates reject unsafe or unapproved destinations", () => {
  assert.equal(canonicalUdemyCourse(COURSE), COURSE);
  for (const invalid of [
    "http://www.udemy.com/course/example-course/", "https://udemy.com.evil.test/course/example-course/",
    "https://www.udemy.com/course/example-course/?coupon=abc", "https://www.udemy.com/catalogue/",
  ]) assert.throws(() => canonicalUdemyCourse(invalid), /invalid_course_url/);
  assert.equal(selectUdemyProgramme([PROGRAMME]), PROGRAMME);
  assert.throws(() => selectUdemyProgramme([{ ...PROGRAMME, ContractStatus: "Expired" }]), /not_uniquely_active/);
  assert.throws(() => selectUdemyProgramme([PROGRAMME, PROGRAMME]), /not_uniquely_active/);
  assert.throws(() => selectUdemyProgramme([{ ...PROGRAMME, AllowsDeeplinking: "false" }]), /not_confirmed/);
  assert.throws(() => selectUdemyProgramme([{ ...PROGRAMME, DeeplinkDomains: ["example.com"] }]), /not_confirmed/);
});

test("Impact creates one regular deep link using the official API without navigating tracking URLs", async () => {
  const requests = [];
  const client = createImpactClient({ sid: "test-sid", token: "test-token", fetchImpl: async (raw, init) => {
    requests.push({ raw, init });
    const url = new URL(raw);
    assert.equal(url.origin, "https://api.impact.com");
    assert.equal(init.redirect, "error");
    if (init.method === "GET") return json({ Campaigns: [PROGRAMME] });
    assert.equal(url.pathname, "/Mediapartners/test-sid/Programs/321/TrackingLinks");
    assert.equal(url.searchParams.get("Type"), "Regular");
    assert.equal(url.searchParams.get("DeepLink"), COURSE);
    return json({ TrackingURL: "https://trk.udemy.com/generated" });
  } });
  const programme = selectUdemyProgramme(await client.listActiveProgrammes());
  assert.equal(await client.createCourseLink(programme, COURSE), "https://trk.udemy.com/generated");
  assert.equal(requests.length, 2);
});

test("sync stores generated link, queues new book, never promotes public release or generates duplicate", async () => {
  const db = dbFixture();
  let count = 0;
  const impact = { listActiveProgrammes: async () => [PROGRAMME], createCourseLink: async () => {
    count++; return "https://trk.udemy.com/generated";
  } };
  const args = { db, impact, listBooks: async () => [BOOK], fetchImpl: availability };
  const first = await runAffiliateSync({ ...args, now: () => NOW, id: () => "run-1" });
  assert.equal(first.generated, 1);
  assert.equal(first.newBooks, 1);
  const stored = await db.query("SELECT * FROM affiliate_courses");
  assert.equal(stored.results[0].link_status, "generated");
  assert.equal(stored.results[0].creator_status, "pending");
  assert.equal(stored.results[0].attribution_status, "unverified");
  assert.equal(stored.results[0].launch_status, "hold");
  assert.equal((await affiliateStatus(db)).websiteReleaseEnabled, false);
  const second = await runAffiliateSync({ ...args, now: () => NOW + 86400000, id: () => "run-2" });
  assert.equal(second.generated, 0);
  assert.equal(count, 1);
  assert.equal((await affiliateStatus(db)).research_pending, 1);
  assert.throws(() => db.sqlite.exec("UPDATE affiliate_programs SET website_release_enabled=1"), /CHECK constraint failed/);
  db.sqlite.close();
});

test("discovery-only sync cannot create pending tracking links", async () => {
  const db = dbFixture();
  let count = 0;
  const impact = { listActiveProgrammes: async () => [PROGRAMME], createCourseLink: async () => {
    count++; return "https://trk.udemy.com/generated";
  } };
  const result = await runAffiliateSync({
    db, impact, listBooks: async () => [], fetchImpl: availability,
    now: () => NOW, id: () => "discovery-only", linkGenerationEnabled: false,
  });
  assert.equal(result.generated, 0);
  assert.equal(count, 0);
  assert.equal((await affiliateStatus(db)).pending_links, 1);
  db.sqlite.close();
});

test("missing credentials still queue new KDP books but make no affiliate request", async () => {
  const db = dbFixture();
  const result = await runAffiliateSync({ db, impact: null, listBooks: async () => [BOOK], now: () => NOW, id: () => "run-1" });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "impact_credentials_missing");
  assert.equal(result.newBooks, 1);
  assert.equal((await affiliateStatus(db)).pending_links, 1);
  db.sqlite.close();
});

test("unknown POST outcome blocks automatic replay", async () => {
  const db = dbFixture();
  let count = 0;
  const impact = { listActiveProgrammes: async () => [PROGRAMME], createCourseLink: async () => {
    count++; throw new Error("network lost");
  } };
  const args = { db, impact, listBooks: async () => [BOOK], fetchImpl: availability };
  assert.equal((await runAffiliateSync({ ...args, now: () => NOW, id: () => "run-1" })).uncertain, 1);
  assert.equal((await runAffiliateSync({ ...args, now: () => NOW + 86400000, id: () => "run-2" })).generated, 0);
  assert.equal(count, 1);
  const state = await affiliateStatus(db);
  assert.equal(state.uncertain_links, 1);
  db.sqlite.close();
});

test("D1 lease and cooldown protect concurrent workers", async () => {
  const db = dbFixture();
  await db.query("INSERT INTO affiliate_sync_state(state_key,state_value) VALUES ('sync_lease',?)",
    [new Date(NOW + 600000).toISOString() + "|other"]);
  const result = await runAffiliateSync({ db, impact: null, listBooks: async () => { throw Error("must not run"); }, now: () => NOW });
  assert.equal(result.status, "busy");
  db.sqlite.close();
});

test("expired claim is marked uncertain before any further POST", async () => {
  const db = dbFixture();
  await db.query("UPDATE affiliate_courses SET link_status='generating',claim_token='old',claim_expires_at=?",
    [new Date(NOW - 60000).toISOString()]);
  const impact = { listActiveProgrammes: async () => [PROGRAMME], createCourseLink: async () => { throw Error("must not post"); } };
  const result = await runAffiliateSync({ db, impact, listBooks: async () => [BOOK], fetchImpl: availability, now: () => NOW });
  assert.equal(result.generated, 0);
  assert.equal((await affiliateStatus(db)).uncertain_links, 1);
  db.sqlite.close();
});

test("regular tracking link must encode the requested destination when it is not opaque", async () => {
  const client = createImpactClient({ sid: "test-sid", token: "test-token", fetchImpl: async () =>
    json({ TrackingURL: "https://trk.udemy.com/c/123/234/321" }) });
  await assert.rejects(client.createCourseLink(PROGRAMME, COURSE), /impact_destination_not_confirmed/);
});
