import test from "node:test";
import assert from "node:assert/strict";
import { CommsHubBackupWorker } from "../services/comms-hub/workers/backupWorker.js";
import { CommsHubHousekeepingWorker } from "../services/comms-hub/workers/housekeepingWorker.js";

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function fixture({ failBackup = false } = {}) {
  const releaseBackup = deferred();
  const releaseHousekeeping = deferred();
  const calls = [];
  const context = {
    backupService: { async runBackup() {
      calls.push("backup:start");
      await releaseBackup.promise;
      calls.push("backup:end");
      if (failBackup) throw new Error("isolated export failure");
      return { status: "complete" };
    } },
    housekeepingService: { async run(input) {
      calls.push("housekeeping:start");
      await releaseHousekeeping.promise;
      calls.push("housekeeping:end");
      return { ok: true, now: input.now };
    } },
  };
  return { calls, releaseBackup, releaseHousekeeping,
    backup: new CommsHubBackupWorker({ context }),
    housekeeping: new CommsHubHousekeepingWorker({ context }) };
}

test("automatic housekeeping waits for the in-flight backup instead of racing D1 export", async () => {
  const f = fixture();
  const now = new Date("2026-12-27T09:06:54Z");
  const backup = f.backup.runOnce();
  const housekeeping = f.housekeeping.runOnce({ now });
  await new Promise(setImmediate);
  try {
    assert.deepEqual(f.calls, ["backup:start"]);
    assert.equal((await f.housekeeping.runOnce()).reason, "already_running");
  } finally {
    f.releaseBackup.resolve();
    f.releaseHousekeeping.resolve();
    await Promise.allSettled([backup, housekeeping]);
  }
  assert.deepEqual(f.calls, ["backup:start", "backup:end", "housekeeping:start", "housekeeping:end"]);
  assert.deepEqual(await housekeeping, { ok: true, now });
});

test("backup waits when daily housekeeping starts first", async () => {
  const f = fixture();
  const housekeeping = f.housekeeping.runOnce();
  const backup = f.backup.runOnce();
  await new Promise(setImmediate);
  try {
    assert.deepEqual(f.calls, ["housekeeping:start"]);
    assert.equal((await f.backup.runOnce()).skipped, true);
  } finally {
    f.releaseHousekeeping.resolve();
    f.releaseBackup.resolve();
    await Promise.allSettled([housekeeping, backup]);
  }
  assert.deepEqual(f.calls, ["housekeeping:start", "housekeeping:end", "backup:start", "backup:end"]);
});

test("failed export releases the turn and does not suppress ordinary housekeeping", async () => {
  const f = fixture({ failBackup: true });
  const backup = f.backup.runOnce();
  const failure = assert.rejects(backup, /isolated export failure/);
  const housekeeping = f.housekeeping.runOnce();
  await new Promise(setImmediate);
  try { assert.deepEqual(f.calls, ["backup:start"]); }
  finally {
    f.releaseBackup.resolve();
    f.releaseHousekeeping.resolve();
    await Promise.allSettled([failure, housekeeping]);
  }
  assert.equal((await housekeeping).ok, true);
  assert.deepEqual(f.calls, ["backup:start", "backup:end", "housekeeping:start", "housekeeping:end"]);
});

test("shutdown skips a queued housekeeping turn and leaves the active backup to settle", async () => {
  const f = fixture();
  const backup = f.backup.runOnce();
  const housekeeping = f.housekeeping.runOnce();
  const stopped = f.housekeeping.stop();
  f.releaseBackup.resolve();
  f.releaseHousekeeping.resolve();
  await Promise.all([backup, housekeeping, stopped]);
  assert.equal((await housekeeping).reason, "stopping");
  assert.deepEqual(f.calls, ["backup:start", "backup:end"]);
});

test("a timed-out waiter cannot release a still-active turn or leave a stale queued task", async () => {
  const { withMaintenanceTurn } = await import("../services/comms-hub/workers/maintenanceTurn.js");
  const context = {};
  const release = deferred();
  const active = withMaintenanceTurn(context, () => release.promise);
  let calls = 0;
  try {
    await assert.rejects(withMaintenanceTurn(context, () => { calls++; }, { waitTimeoutMs: 10 }),
      (error) => error.code === "maintenance_turn_wait_timeout" && error.retryable === true);
    await assert.rejects(withMaintenanceTurn(context, () => { calls++; }, { waitTimeoutMs: 10 }),
      (error) => error.code === "maintenance_turn_wait_timeout");
    assert.equal(calls, 0);
  } finally {
    release.resolve();
    await active;
  }
  await withMaintenanceTurn(context, () => { calls++; });
  assert.equal(calls, 1);
});
