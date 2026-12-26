import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { CommsHousekeepingRepository } from "../services/comms-hub/repositories/commsHousekeepingRepository.js";
import { CommsHubHousekeepingService } from "../services/comms-hub/housekeepingService.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";

const at = "2026-12-17T07:00:00.000Z";
const yesterday = "2026-12-16T06:00:00.000Z";
const future = "2026-12-17T08:00:00.000Z";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const name of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${name}.sql`, import.meta.url), "utf8"));
  }
  const repository = new CommsHousekeepingRepository({
    query: async (sql, params = []) => ({ success: true, results: db.prepare(validateStatement({ sql, params: params }).sql).all(...params) }),
  });
  function add(id, options = {}) {
    const { delivery = "sent", receipt = "opaque-receipt", lease = yesterday, attempt = 2,
      payload = JSON.stringify({ notificationId: id }), sendTime = yesterday, requested = 1 } = options;
    db.prepare(`INSERT INTO comms_hub_notifications
      (id,actor,type,title,body_text,severity,created_at,email_requested,email_delivery_status,
       email_provider_message_id,email_sent_at,email_last_attempt_at) VALUES
      (?, 'admin','system','title','text','warning',?,?,?,?,?,?)`)
      .run(id, yesterday, requested, delivery, receipt, sendTime, yesterday);
    db.prepare(`INSERT INTO comms_hub_delayed_actions
      (id,action_type,payload_json,due_at,status,attempts,max_attempts,
       idempotency_key,lease_owner,lease_expires_at,next_attempt_at,created_by,created_at,updated_at)
      VALUES (?, 'notification_email', ?, ?, 'leased', ?, 2, ?, 'worker', ?, ?, 'worker', ?, ?)`)
      .run(id, payload, yesterday, attempt, `notification-email:${id}`, lease, yesterday, yesterday, yesterday);
  }
  return { db, repository, add };
}

test("Only exact retained receipts close exhausted expired leases; never replay ambiguous delivery", async t => {
  const { db, repository, add } = fixture(t);
  add("proved");
  add("sending", { delivery: "sending" });
  add("ambiguous", { delivery: "reconciliation_required" });
  add("retry_pending", { delivery: "retry_pending" });
  add("missing", { receipt: null });
  add("future", { lease: future });
  add("bad_lease", { lease: "invalid" });
  add("wrong-id", { payload: '{"notificationId":"proved"}' });
  add("bad-json", { payload: "{" });
  add("still-retryable", { attempt: 1 });
  add("bad-receipt-time", { sendTime: "invalid" });
  add("not-requested", { requested: 0 });

  assert.deepEqual(await repository.recoverReceiptBackedNotifications({ at, dryRun: true }),
    { candidates: 1, reconciled: 0, bound: 25 });
  assert.equal(db.prepare("SELECT COUNT(*) AS value FROM comms_hub_delayed_actions WHERE status='complete'").get().value, 0);
  assert.deepEqual(await repository.recoverReceiptBackedNotifications({ at, dryRun: false }),
    { candidates: null, reconciled: 1, bound: 25 });
  assert.equal((await repository.recoverReceiptBackedNotifications({ at, dryRun: false })).reconciled, 0);
  const completed = db.prepare("SELECT id, lease_owner, attempts FROM comms_hub_delayed_actions WHERE status='complete'").all();
  assert.deepEqual(completed.map(row => [row.id, row.lease_owner, row.attempts]), [["proved", null, 2]]);
  const counts = await repository.delayedActionOperationalCounts({ at, overdueBefore: "2026-12-16T07:00:00.000Z" });
  assert.equal(counts.aged_sending, 1);
  assert.equal(counts.aged_retries, 1);
  assert.equal(counts.ambiguous_deliveries, 1);
  assert.equal(db.prepare("SELECT email_delivery_status FROM comms_hub_notifications WHERE id='sending'").get().email_delivery_status, "sending");
});

test("Repair batch is capped and a second worker cannot close the same receipt twice", async t => {
  const { repository, add } = fixture(t);
  for (let i = 0; i < 26; i++) add(`n${i}`);
  const reconciled = await Promise.all([0, 1, 2].map(() => repository.recoverReceiptBackedNotifications({ at, dryRun: false })));
  assert.deepEqual(reconciled.map(x => x.reconciled).sort((a, b) => a - b), [0, 1, 25]);
});

test("Observed costs separate zero, missing, partial and unavailable without implying unit cost", async t => {
  const { db, repository } = fixture(t);
  const from = "2026-12-16T05:00:00.000Z";
  assert.deepEqual(await repository.observedOutreachCost({ from, to: at }),
    { state: "not_recorded", coverage: null, byCampaign: [] });
  const insert = db.prepare("INSERT INTO outreach_cost_ledger(id,campaign_type,stage,provider,measured_cost_usd,cost_status,created_at) VALUES (?,?,?,?,?,?,?)");
  insert.run("zero", "book_feature", "assessment", "configured", 0, "measured", yesterday);
  insert.run("null", "book_feature", "assessment", "configured", null, "measured", yesterday);
  insert.run("partial", "guest_article", "assessment", "configured", null, "unreported", yesterday);
  insert.run("boundary", "guest_article", "assessment", "configured", 17, "measured", at);
  const observed = await repository.observedOutreachCost({ from, to: at });
  assert.deepEqual(observed, { state: "observed", coverage: "recorded_entries_only", byCampaign: [
    { campaign: "book_feature", entries: 2, measured: 1, unknown: 1, measuredUsd: 0 },
    { campaign: "guest_article", entries: 1, measured: 0, unknown: 1, measuredUsd: null },
  ] });
});

test("Repair has an independent default-off control; dry run never requests mutation", async () => {
  assert.equal(loadCommsHubConfig({}).intelligenceReceiptRepairEnabled, false);
  const calls = [];
  const context = {
    config: {},
    housekeepingRepository: {
      recoverReceiptBackedNotifications: async x => { calls.push(x.dryRun); return {}; },
      delayedActionOperationalCounts: async () => ({ ambiguous_deliveries: 1 }),
      observedOutreachCost: async () => { throw new Error("cost unavailable"); },
    },
    providerHealthService: { status: async () => ({ providers: [{ status: "degraded", extra: "private" }], evidenceStoreAvailable: true }) },
  };
  const service = new CommsHubHousekeepingService({ context });
  assert.deepEqual(await service.intelligenceOperations({ at: new Date(at) }), { state: "disabled" });
  context.config.intelligenceLedgerEnabled = true;
  const observed = await service.intelligenceOperations({ at: new Date(at) });
  assert.equal(observed.pendingReview, true);
  assert.equal(observed.providerCounts.degraded, 1);
  assert.equal(observed.outreachCost.state, "unavailable");
  assert.doesNotMatch(JSON.stringify(observed), /private/);
  context.config.intelligenceReceiptRepairEnabled = true;
  await service.intelligenceOperations({ at: new Date(at), dryRun: true });
  await service.intelligenceOperations({ at: new Date(at), dryRun: false });
  assert.deepEqual(calls, [true, true, false]);
});
