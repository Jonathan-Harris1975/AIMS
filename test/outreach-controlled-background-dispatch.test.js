import test from "node:test";
import assert from "node:assert/strict";
import { ControlledOutreachDispatchWorker } from "../services/outreach/services/controlledDispatchWorker.js";
import { BookFeatureDispatchWorker } from "../services/outreach/bookFeature/dispatchWorker.js";
import { ControlledGuestOutbox } from "../services/outreach/services/controlledGuestOutbox.js";

const approved = Object.freeze({ effective: "controlled_test", version: 4, killSwitch: false, approvalActor: "operator",
  perRunCap: 1, dailyCap: 1, testRecipients: ["approved@example.test"] });
const sent = { processed: true, status: "accepted" };
const fixture = ({ at = "2026-12-07T09:05:00Z", getMode = async () => approved, guest, book } = {}) => {
  const calls = [];
  const context = { config: { emailEnabled: true }, emailService: { send() {} } };
  const worker = new ControlledOutreachDispatchWorker({
    context, now: () => new Date(at), repository: { async mode() { calls.push("mode"); return getMode(); } },
    guest: guest || { async runOnce(c, o) { assert.equal(c, context); calls.push(["guest", o]); return sent; } },
    book: book || { async runOnce(o) { calls.push(["book", o]); return sent; } },
  });
  return { worker, calls };
};

test("background dispatch invokes only the authorised campaign in its London window", async () => {
  for (const [at, campaign, key] of [
    ["2026-12-07T09:00:00Z", "guest_article", "guest"],
    ["2026-12-08T09:00:00Z", "book_feature", "book"],
    ["2026-07-06T08:00:00Z", "guest_article", "guest"],
    ["2026-07-09T08:00:00Z", "book_feature", "book"],
  ]) {
    const { worker, calls } = fixture({ at });
    assert.deepEqual(await worker.runOnce(), { ...sent, campaign });
    assert.deepEqual(calls, ["mode", [key, { singleInboxVersion: 4 }]]);
  }
});

test("Outreach ledger capture records only processed dispatch outcomes behind its own disabled-by-default flag", async () => {
  const calls = [];
  const context = {
    config: { emailEnabled: true, outreachIntelligenceLedgerEnabled: true },
    emailService: { send() {} },
    operationsRepository: { async recordIntelligenceDecision(event) { calls.push(event); } },
  };
  const worker = new ControlledOutreachDispatchWorker({
    context, now: () => new Date("2026-12-07T09:05:00Z"),
    repository: { async mode() { return approved; } },
    guest: { async runOnce() { return { processed: true, status: "accepted", outboxId: "outbox-person@example.com" }; } },
    book: {},
  });
  await worker.runOnce();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].serviceKey, "outreach");
  assert.equal(calls[0].decisionCode, "accepted");
  assert.equal(calls[0].controlledTest, true);
  assert.match(calls[0].sourceRef, /^src_[0-9a-hjkmnp-tv-z]{26}$/);
  assert.doesNotMatch(calls[0].sourceRef, /person@example.com/);
});

test("ledger failure cannot turn a completed Outreach dispatch into a failed or repeated hand-off", async () => {
  const context = {
    config: { emailEnabled: true, outreachIntelligenceLedgerEnabled: true },
    emailService: { send() {} },
    operationsRepository: { async recordIntelligenceDecision() { throw Object.assign(new Error("offline"), { code: "D1_BUSY" }); } },
  };
  const worker = new ControlledOutreachDispatchWorker({
    context, now: () => new Date("2026-12-07T09:05:00Z"),
    repository: { async mode() { return approved; } },
    guest: { async runOnce() { return { processed: true, status: "accepted", outboxId: "outbox-opaque" }; } },
    book: {},
  });
  assert.deepEqual(await worker.runOnce(), { processed: true, status: "accepted", outboxId: "outbox-opaque", campaign: "guest_article" });
});

test("outside either window the worker does not claim, read or send anything", async () => {
  for (const at of ["2026-12-06T09:00:00Z", "2026-12-07T08:59:59Z", "2026-12-07T11:00:00Z", "2026-07-07T10:01:00Z"]) {
    const { worker, calls } = fixture({ at });
    assert.deepEqual(await worker.runOnce(), { processed: false, reason: "outside_authorised_session" });
    assert.deepEqual(calls, []);
  }
});

test("only persisted specific single-inbox approval with one-per-run/day caps can dispatch", async () => {
  for (const delta of [
    { effective: "pilot" }, { effective: "assessment" }, { effective: "disabled" }, { effective: "suspended" },
    { killSwitch: true }, { approvalActor: null }, { testRecipients: [] },
    { testRecipients: ["approved@example.test", "unapproved@example.test"] },
    { perRunCap: 2 }, { dailyCap: 2 }, { version: undefined },
  ]) {
    const { worker, calls } = fixture({ getMode: async () => ({ ...approved, ...delta }) });
    assert.equal((await worker.runOnce()).reason, "single_inbox_dispatch_not_authorised");
    assert.deepEqual(calls, ["mode"]);
  }
});

test("overlapping local ticks cannot dispatch twice and stop waits for the in-flight run", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { worker } = fixture({ guest: { runOnce: () => pending } });
  const active = worker.runOnce();
  assert.deepEqual(await worker.runOnce(), { skipped: true, reason: "not_running" });
  let closed = false;
  const stopping = worker.stop().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  release(sent);
  await active;
  await stopping;
  assert.equal(closed, true);
  assert.equal((await worker.runOnce()).skipped, true);
});

test("the durable campaign adapters cannot claim an item against an obsolete approval version", async () => {
  const repository = { mode: async () => ({ ...approved, version: 5 }), claimOutbox() { assert.fail("must not claim"); } };
  const book = new BookFeatureDispatchWorker({ context: { d1: {} }, repository, now: () => new Date("2026-12-08T09:00:00Z") });
  assert.equal((await book.runOnce({ singleInboxVersion: 4 })).processed, false);
  const d1 = { async query(sql) { assert.match(sql, /lease_expired/); return { results: [] }; } };
  const guest = new ControlledGuestOutbox(d1, { now: () => new Date("2026-12-07T09:00:00Z") });
  guest.controls = repository;
  assert.equal((await guest.runOnce({}, { singleInboxVersion: 4 })).processed, false);
});

test("controlled acceptance does no new research for unapproved or already-recorded test items", async () => {
  const { controlledAssessmentAdmission } = await import("../services/outreach/services/controlledDispatchPolicy.js");
  let examined = 0;
  for (const campaign of ["guest_article", "book_feature"]) {
    for (const [mode, results, reason] of [
      [{ ...approved, effective: "pilot" }, [], "controlled_test_not_authorised"],
      [approved, [{ existing: 1 }], "controlled_item_already_recorded"],
      [approved, [], undefined],
    ]) {
      const repository = { mode: async () => mode, d1: { async query(sql, params) {
        examined += 1;
        assert.match(sql, campaign === "guest_article" ? /FROM guest_article_controlled_outbox/ : /FROM book_feature_outbox/);
        assert.match(sql, /'accepted','delivered','unknown','bounced','quarantined'/);
        assert.deepEqual(params, [4]);
        return { results };
      } } };
      const result = await controlledAssessmentAdmission(repository, campaign);
      assert.equal(result.reason, reason);
      assert.equal(result.allowed, !reason);
      if (!reason) assert.equal(result.version, 4);
    }
  }
  assert.equal(examined, 4);
});
