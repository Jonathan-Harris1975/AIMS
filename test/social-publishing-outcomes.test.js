import assert from "node:assert/strict";
import test from "node:test";
import { reconcilePublishingEvidence, evaluatePublishingSlots } from "../audits/utils/brandSocialPublishingEvidence.js";
import { collectPublicationReadback, publishingPeriod, readPublishingOutcomes, refreshPublishingOutcomes } from "../services/social/publishingOutcomes.js";

const period = { fromDate: "2026-12-13", toDate: "2026-12-13" };
const now = new Date("2026-12-13T20:00:00Z");
const platforms = ["facebook", "instagram"];
const targets = platforms.map(platform => ({ platform, id: `account-${platform}` }));
function configure(t) {
  const before = { ...process.env };
  process.env.BLOTATO_DEFAULT_CHANNELS = platforms.join(",");
  process.env.ZERNIO_REQUIRED_PLATFORMS = platforms.join(",");
  for (const target of targets) process.env[`BLOTATO_${target.platform.toUpperCase()}_ACCOUNT_ID`] = target.id;
  for (const day of ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"]) {
    process.env[`BLOTATO_SCHEDULE_${day}_AM`] = "09:00";
    process.env[`BLOTATO_SCHEDULE_${day}_PM`] = "17:00";
  }
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]; Object.assign(process.env, before); });
}
function memoryStore() {
  const values = new Map(); let version = 0; let writes = 0;
  return { values, get writes() { return writes; },
    async read(key) { return structuredClone(values.get(key) || null); },
    async write(key, value, etag) {
      if ((values.get(key)?.etag || null) !== (etag || null)) return false;
      values.set(key, { value: structuredClone(value), etag: `${++version}` }); writes++; return true;
    } };
}
function evidence() {
  const zernio = { scheduledDateTime: "2026-12-13 18:00", post: { content: "Retained original Sunday content" }, targeting: { targetedAccounts: targets },
    zernioResponse: { post: { id: "original-zernio", status: "scheduled", scheduledFor: "2026-12-13T18:00:00Z",
      platforms: targets.map(target => ({ platform: target.platform, accountId: target.id, status: "scheduled" })) } } };
  const blotato = slot => ({ scheduledTime: `2026-12-13T${slot === "am" ? "09" : "17"}:00:00Z`,
    defaults: { channels: platforms }, visualId: `visual-${slot}`, mediaUrl: "https://media.test/original.mp4",
    posts: targets.map(target => ({ platform: target.platform, accountId: target.id, postSubmissionId: `${slot}-${target.platform}`,
      scheduleId: `${slot}-${target.platform}-schedule`, confirmed: true, confirmationSource: "original-provider-readback", status: "scheduled" })) });
  return { period, now, mast: {}, jobs: {}, zernio: {}, operations: { receipts: [{ id: "2026-12-11:friday-am", attempt: 1, results: [
    { name: "zernio-sunday", path: "/zernio/daily/sunday", sessionId: "original-zernio-job", result: zernio },
    ...["am", "pm"].map(slot => ({ name: `blotato-sunday-${slot}`, path: `/blotato/weekend/sunday/${slot}/schedule`,
      sessionId: `original-${slot}-job`, result: blotato(slot) })),
  ] }] } };
}
function collector(overrides = {}) {
  const counts = { zernio: 0, blotato: 0, list: 0 };
  const collect = (slots, options) => collectPublicationReadback(slots, { ...options, zernioEnabled: true, blotatoEnabled: true,
    zernioGet: async (id, _key, request) => {
      counts.zernio++; assert.equal(id, "original-zernio"); assert.equal(request.maxAttempts, 1);
      return { post: { id, status: "published", platforms: targets.map(target => ({ platform: target.platform, accountId: target.id,
        status: "published", platformPostId: `native-${target.platform}`, publishedAt: "2026-12-13T18:00:00Z" })) } };
    }, blotatoGet: async id => { counts.blotato++; return { postSubmissionId: id, status: "published", publicUrl: `https://social.test/${id}` }; },
    blotatoList: async () => { counts.list++; return { items: ["am", "pm"].flatMap(slot => platforms.map(platform => ({
      id: `published-${slot}-${platform}`, platform, postUrl: `https://social.test/${slot}-${platform}`,
      createdAt: `2026-12-13T${slot === "am" ? "09" : "17"}:00:00Z`,
    }))), count: 4 }; }, ...overrides });
  return { counts, collect };
}

test("production reporting invokes the real SLO with every original Friday-prepared Sunday destination and persists readback", async t => {
  configure(t);
  const base = reconcilePublishingEvidence(evidence());
  assert.equal(base.slots.length, 3);
  assert.equal(base.publishingSlo.due, 3);
  assert.equal(base.publishingSlo.missingOrUnverified, 3);
  assert.equal(base.publishingSlo.onTime, 0); // Scheduling acknowledgement alone.
  assert.ok(base.slots.every(slot => slot.preparationDate === "2026-12-11"));
  const store = memoryStore(); const provider = collector();
  const result = await refreshPublishingOutcomes(period, { now, store, load: async () => structuredClone(base), collect: provider.collect });
  assert.deepEqual(provider.counts, { zernio: 1, blotato: 4, list: 1 });
  assert.equal(result.report.providerObservation.calls, 6);
  assert.equal(result.report.publishingSlo.due, 3);
  assert.equal(result.report.publishingSlo.onTime, 3);
  assert.equal(result.report.publishingSlo.unsuccessfulRate, 0);
  assert.equal(result.report.publishingSlo.meetsObservedTarget, true);
  const writes = store.writes;
  const restarted = await readPublishingOutcomes(period, { now, store, load: async () => { throw new Error("Latest changed; original interval must be used"); } });
  assert.equal(restarted.publishingSlo.onTime, 3);
  assert.equal(store.writes, writes); // GET never mutates durable operation state.
  assert.ok(result.evidenceKey.includes("2026-12-13_2026-12-13/"));
});

test("one missing account, late, duplicate, repeated, invalid and future publication evidence remain distinct in the reporting path", t => {
  configure(t);
  const slot = reconcilePublishingEvidence(evidence()).slots.find(row => row.provider === "zernio");
  const receipts = targets.map(target => ({ destination: `${target.platform}:${target.id}`, postId: `post-${target.platform}`,
    status: "published", publishedAt: "2026-12-13T18:00:00Z" }));
  const assess = values => evaluatePublishingSlots([{ ...slot, receipts: values }], now);
  assert.equal(assess(receipts).onTime, 1);
  assert.equal(assess(receipts.slice(0, 1)).missingOrUnverified, 1);
  assert.equal(assess([{ ...receipts[0], publishedAt: "2026-12-13T18:01:00Z" }, receipts[1]]).late, 1);
  assert.equal(assess([...receipts, { ...receipts[0], postId: "second-distinct-post" }]).duplicate, 1);
  assert.equal(assess([...receipts, receipts[0]]).onTime, 1);
  for (const publishedAt of ["2026-12-13T18:00:00", "2026-12-14T18:00:00Z", "invalid"]) {
    assert.equal(assess([{ ...receipts[0], publishedAt }, receipts[1]]).missingOrUnverified, 1);
  }
  assert.equal(evaluatePublishingSlots([{ ...slot, receipts }], new Date("2026-12-13T17:00:00Z")).notDue, 1);
  assert.equal(evaluatePublishingSlots([{ ...slot, required: false }], now).notRequired, 1);
  assert.equal(evaluatePublishingSlots([], now).meetsObservedTarget, null);
  assert.equal(evaluatePublishingSlots([{ ...slot, scheduledAt: null }], now).denominatorComplete, false);
  assert.equal(evaluatePublishingSlots([{ ...slot, scheduledAt: null }], now).meetsObservedTarget, null);
});

test("Blotato schedule evidence requires the exact original time, intended account, and distinct per-platform receipts", t => {
  configure(t);
  const make = () => evidence();
  const find = input => input.operations.receipts[0].results.find(row => row.name === "blotato-sunday-am").result;
  const report = input => reconcilePublishingEvidence(input).slots.find(row => row.slot === "blotato-sunday-am");
  const baseline = make();
  assert.equal(report(baseline).status, "scheduled");
  assert.deepEqual(report(baseline).destinations.sort(), targets.map(target => `${target.platform}:${target.id}`).sort());

  const wrongTime = make();
  find(wrongTime).scheduledTime = "2026-12-13T09:15:00Z";
  const wrongTimeSlot = report(wrongTime);
  assert.equal(wrongTimeSlot.timing, "different-from-configured-slot");
  assert.ok(wrongTimeSlot.platforms.every(row => row.scheduled === "unverified"));

  const wrongAccount = make();
  find(wrongAccount).posts[0].accountId = "unexpected-account";
  const wrongAccountSlot = report(wrongAccount);
  assert.deepEqual(wrongAccountSlot.destinations.sort(), targets.map(target => `${target.platform}:${target.id}`).sort());
  assert.ok(wrongAccountSlot.platforms.some(row => row.scheduled === "unverified"));
  assert.notEqual(wrongAccountSlot.status, "scheduled");

  const duplicateIds = make();
  find(duplicateIds).posts[1].postSubmissionId = find(duplicateIds).posts[0].postSubmissionId;
  const duplicateScheduleIds = make();
  find(duplicateScheduleIds).posts[1].scheduleId = find(duplicateScheduleIds).posts[0].scheduleId;
  const missingId = make();
  delete find(missingId).posts[0].scheduleId;
  const duplicatePlatform = make();
  find(duplicatePlatform).posts.push({ ...find(duplicatePlatform).posts[0] });
  for (const invalid of [duplicateIds, duplicateScheduleIds, missingId, duplicatePlatform]) {
    const slot = report(invalid);
    assert.ok(slot.platforms.every(row => row.scheduled === "unverified"));
    assert.notEqual(slot.status, "scheduled");
  }
});

test("Zernio scheduled acknowledgement only confirms the configured original London slot", t => {
  configure(t);
  const input = evidence();
  const result = input.operations.receipts[0].results.find(row => row.name === "zernio-sunday").result;
  result.scheduledDateTime = "2026-12-13 18:15";
  result.zernioResponse.post.scheduledFor = "2026-12-13T18:15:00Z";
  const slot = reconcilePublishingEvidence(input).slots.find(row => row.provider === "zernio");
  assert.equal(slot.timing, "different-from-configured-slot");
  assert.ok(slot.platforms.every(row => row.scheduled === "unverified"));
});

test("provider outage and wrong account, identity or timestamp never promote partial receipts", async t => {
  configure(t);
  const base = reconcilePublishingEvidence(evidence());
  const slot = base.slots.find(row => row.provider === "zernio");
  for (const response of [
    { post: { id: "unrelated", platforms: [] } },
    { post: { id: "original-zernio", status: "published", publishedAt: "2026-12-13T18:00:00Z", platforms: targets.map(target => ({
      platform: target.platform, accountId: target.id, status: "published", platformPostId: "native-id", // No per-target actual timestamp.
    })) } },
    { post: { id: "original-zernio", platforms: [{ platform: "facebook", accountId: "wrong-account", status: "published",
      platformPostId: "native-id", publishedAt: "2026-12-13T18:00:00Z" }] } },
  ]) {
    const outcome = await collector({ zernioGet: async () => response }).collect([slot], { now });
    assert.equal(outcome.observations.length, 0);
  }
  const failed = await collector({ zernioGet: async () => { throw new Error("provider unavailable"); } }).collect([slot], { now });
  assert.equal(failed.calls, 1);
  assert.equal(failed.observations.length, 0);
  assert.equal(failed.limitations.length, 1);
});

test("readback is bounded and concurrent/restarted refresh cannot renew its allowance or original deadlines", async t => {
  configure(t);
  const slot = reconcilePublishingEvidence(evidence()).slots.find(row => row.provider === "zernio");
  let actual = 0;
  const exhausted = await collectPublicationReadback(Array.from({ length: 100 }, (_, index) => ({ ...slot, key: `slot-${index}`,
    providerIds: [{ ...slot.providerIds[0], id: `post-${index}` }] })), { now, zernioEnabled: true, zernioGet: async () => { actual++; throw new Error("offline"); } });
  assert.equal(actual, 48); assert.equal(exhausted.calls, 48);
  const store = memoryStore(); let calls = 0;
  const load = async () => reconcilePublishingEvidence(evidence());
  const collect = async () => { calls++; return { observations: [], observedAt: now.toISOString(), limitations: [] }; };
  const results = await Promise.all([1, 2].map(() => refreshPublishingOutcomes(period, { now, store, load, collect })));
  assert.equal(results.filter(row => row.started).length, 1); assert.equal(calls, 1);
  await refreshPublishingOutcomes(period, { now, store, load, collect }); assert.equal(calls, 1);
  const later = new Date(now.getTime() + 11 * 60000);
  const changed = await refreshPublishingOutcomes(period, { now: later, store, collect, load: async () => {
    const report = await load(); report.slots.forEach(row => { row.scheduledAt = "2026-12-14T23:00:00Z"; }); return report;
  } });
  assert.equal(changed.report.publishingSlo.due, 3);
  assert.ok(changed.report.slots.every(row => row.scheduledAt.startsWith("2026-12-13")));
});

test("absent standalone jobs remain expected, non-social receipts retain semantics, and stale projection stays read-only", t => {
  configure(t);
  const operations = { receipts: [{ id: "2026-12-09:wednesday-am", status: "running", startedAt: "2026-12-09T06:00:00Z",
    updatedAt: "2026-12-09T06:00:00Z", attempt: 1, results: [] }] };
  const report = reconcilePublishingEvidence({ period: { fromDate: "2026-12-09", toDate: "2026-12-09" }, operations, now });
  assert.ok(report.slots.find(row => row.slot === "zernio-newsletter-promo-wednesday"));
  assert.equal(report.operationWindows[0].status, "failed");
  assert.equal(report.operationWindows[0].previousStatus, "running");
  assert.equal(operations.receipts[0].status, "running");
  assert.match(report.operationWindows[0].tasks.find(task => task.name === "newsletter-send").semantics, /SMTP acceptance/);
  for (const value of [{ fromDate: "2026-02-31" }, { fromDate: "2026-01-01", toDate: "2026-12-13" }, { toDate: "not-a-date" }]) {
    assert.throws(() => publishingPeriod(value, now), /valid reporting period/);
  }
});

test("retained original provider handoff resolves a missing job receipt without using latest or shrinking required destinations", async t => {
  configure(t);
  const original = evidence();
  original.operations = {};
  original.zernio = { slotClaims: [{ key: "daily:sunday|2026-12-13 18:00|default|all", scope: "daily:sunday", scheduledDateTime: "2026-12-13 18:00",
    state: "completed", result: { reconciliationRequired: true, scheduleVerification: { id: "original-zernio", accepted: false },
      expectedTargets: targets.map(target => ({ platform: target.platform, accountId: target.id })) } }] };
  const report = reconcilePublishingEvidence(original);
  const slot = report.slots.find(row => row.provider === "zernio");
  assert.equal(slot.providerIds[0].id, "original-zernio");
  assert.deepEqual(slot.destinations, ["facebook:account-facebook", "instagram:account-instagram"]);
  assert.equal(slot.status, "unverified");
  const provider = collector();
  const proof = await provider.collect(report.slots, { now });
  assert.deepEqual(provider.counts, { zernio: 1, blotato: 0, list: 0 });
  const reconciled = reconcilePublishingEvidence({ ...original, observations: proof.observations });
  assert.equal(reconciled.publishingSlo.onTime, 1);
  assert.equal(reconciled.publishingSlo.missingOrUnverified, 2);
});

test("later exact original targets resolve placeholders from an earlier absent-job snapshot without losing real destinations", async t => {
  configure(t);
  const store = memoryStore();
  const missing = evidence(); missing.operations = {};
  await refreshPublishingOutcomes(period, { now, store, load: async () => reconcilePublishingEvidence(missing),
    collect: async () => ({ observations: [], observedAt: now.toISOString(), limitations: [] }) });
  const initial = await readPublishingOutcomes(period, { now, store });
  assert.ok(initial.slots.filter(slot => slot.provider === "zernio")
    .every(slot => slot.destinations.some(destination => destination.endsWith(":unverified-account"))));
  assert.ok(initial.slots.filter(slot => slot.provider === "blotato")
    .every(slot => slot.destinations.length === targets.length && slot.destinations.every(destination => !destination.endsWith(":unverified-account"))));
  const provider = collector();
  const recovered = await refreshPublishingOutcomes(period, { now: new Date(now.getTime() + 11 * 60000), store,
    load: async () => reconcilePublishingEvidence(evidence()), collect: provider.collect });
  assert.equal(recovered.report.publishingSlo.onTime, 3);
  assert.equal(recovered.report.publishingSlo.missingOrUnverified, 0);
  assert.ok(recovered.report.slots.every(slot => slot.destinations.length === 2 &&
    slot.destinations.every(destination => !destination.endsWith(":unverified-account"))));
});

test("impossible calendar timestamps are invalid while real leap days and nonzero offsets remain valid", () => {
  const slot = { key: "calendar-slot", required: true, scheduledAt: "2026-03-02T00:00:00Z", destinations: ["facebook:one"], receipts: [] };
  const at = new Date("2026-03-03T00:00:00Z");
  for (const publishedAt of ["2026-02-30T00:00:00Z", "2025-02-29T12:00:00+01:00", "2026-04-31T00:00:00Z", "2026-03-01T24:00:00Z"]) {
    assert.equal(evaluatePublishingSlots([{ ...slot, receipts: [{ destination: "facebook:one", status: "published", postId: "one", publishedAt }] }], at).onTime, 0);
  }
  for (const publishedAt of ["2024-02-29T12:00:00+01:00", "2026-03-02T01:00:00+01:00"]) {
    assert.equal(evaluatePublishingSlots([{ ...slot, receipts: [{ destination: "facebook:one", status: "published", postId: "one", publishedAt }] }], at).onTime, 1);
  }
});

test("a future-dated original provider receipt never matures into success just because a retained report is read later", async t => {
  configure(t);
  const earlier = new Date("2026-12-13T16:00:00Z");
  const input = evidence(); input.now = earlier;
  const result = input.operations.receipts[0].results[0].result;
  result.zernioResponse.post.platforms = targets.map(target => ({ platform: target.platform, accountId: target.id,
    status: "published", platformPostId: `future-${target.platform}`, publishedAt: "2026-12-13T18:00:00Z" }));
  const base = reconcilePublishingEvidence(input);
  const retained = base.slots.find(slot => slot.provider === "zernio").receipts;
  assert.ok(retained.every(row => row.status === "unverified" && row.observedAt === earlier.toISOString()));
  const store = memoryStore();
  await refreshPublishingOutcomes(period, { now: earlier, store, load: async () => structuredClone(base),
    collect: async () => ({ observations: [], observedAt: earlier.toISOString(), limitations: [] }) });
  const later = await readPublishingOutcomes(period, { now, store });
  assert.equal(later.publishingSlo.onTime, 0);
  assert.equal(later.publishingSlo.missingOrUnverified, 3);
  assert.ok(later.slots.find(slot => slot.provider === "zernio").receipts.every(row => row.status === "unverified"));
  const refreshed = await refreshPublishingOutcomes(period, { now, store,
    load: async () => reconcilePublishingEvidence({ ...input, now }),
    collect: async () => ({ observations: [], observedAt: now.toISOString(), limitations: [] }) });
  assert.equal(refreshed.report.publishingSlo.onTime, 0);
  assert.ok(refreshed.report.slots.find(slot => slot.provider === "zernio").receipts.every(row => row.status === "unverified"));
  const provider = collector();
  const verified = await refreshPublishingOutcomes(period, { now: new Date(now.getTime() + 11 * 60000), store,
    load: async () => reconcilePublishingEvidence({ ...input, now }), collect: provider.collect });
  assert.equal(provider.counts.zernio, 1);
  assert.equal(verified.report.publishingSlo.onTime, 3); // A new exact provider read is separately attributable.
});
