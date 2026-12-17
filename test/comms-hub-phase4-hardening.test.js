import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getCommsHubReadiness } from "../services/comms-hub/config.js";
import { CommsAiRepository } from "../services/comms-hub/repositories/commsAiRepository.js";
import { CommsHubBackupService } from "../services/comms-hub/backupService.js";
import { CommsHubProviderHealthService } from "../services/comms-hub/providerHealthService.js";
import { CloudflareBackupClient } from "../services/comms-hub/clients/cloudflareBackupClient.js";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";

const REQUIRED_TABLES = [
  "comms_hub_conversations",
  "comms_hub_messages",
  "comms_hub_ai_runs",
  "comms_hub_reply_drafts",
  "comms_hub_approvals",
  "comms_hub_backup_runs",
  "comms_hub_decision_records",
  "comms_hub_outcome_events",
  "comms_hub_attribution_status_events",
  "comms_hub_attribution_projection",
  "comms_hub_operator_corrections",
  "comms_hub_decision_subject_links",
  "comms_hub_intelligence_subject_tombstones",
];

class SqliteD1 {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    for (const name of ["0001_comms_hub.sql", "0002_zernio_social.sql", "0003_ai_workflows.sql", "0004_hardening.sql"]) {
      this.db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${name}`, import.meta.url), "utf8"));
    }
  }
  async query(sql, params = []) { return { success: true, results: this.db.prepare(sql).all(...params) }; }
  async batch(statements) {
    this.db.exec("BEGIN");
    try {
      const results = statements.map(({ sql, params = [] }) => ({ success: true, results: this.db.prepare(sql).all(...params) }));
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

function baseEnv() {
  return {
    COMMS_HUB_ENABLED: "true",
    D1_UUID: "11111111-1111-1111-1111-111111111111",
    D1_API_KEY: "d1-token",
    JOTFORM_API_KEY: "jotform-token",
    R2_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    R2_ACCESS_KEY_ID: "r2-key",
    R2_SECRET_ACCESS_KEY: "r2-secret",
    R2_BUCKET_COMMS_HUB: "comms-hub",
    R2_PUBLIC_BASE_URL_COMMS_HUB: "https://receipts.example.com",
  };
}

class MemoryPrivateR2 {
  constructor(initial = {}) {
    this.objects = new Map(Object.entries(initial).map(([key, value]) => [key, Buffer.from(value)]));
  }
  async putBuffer(key, value) {
    const buffer = Buffer.from(value);
    this.objects.set(key, buffer);
    return { key, size: buffer.length };
  }
  async putText(key, value) { return this.putBuffer(key, Buffer.from(value, "utf8")); }
  async getBuffer(key) {
    if (!this.objects.has(key)) throw new Error(`Object not found: ${key}`);
    return Buffer.from(this.objects.get(key));
  }
  async list(prefix = "") {
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, size: value.length, etag: createHash("md5").update(value).digest("hex") }));
  }
}

function backupContext({ restoredCountDelta = 0, sourceObjects, restoreExistingTables = [], tombstones = [], restoredLinks = [] } = {}) {
  const d1 = new SqliteD1();
  const sourceR2 = new MemoryPrivateR2(sourceObjects || {
    "attachments/source.pdf": "private attachment bytes",
    "conversation-assets/diagram.png": "private image bytes",
  });
  const backupR2 = new MemoryPrivateR2();
  const restoreR2 = new MemoryPrivateR2();
  const imported = [];
  const tombstoneDeletes = [];
  const restoredSubjectLinks = [...restoredLinks];
  const counts = Object.fromEntries(REQUIRED_TABLES.map((name, index) => [name, index + 1]));
  const sourceDatabaseId = "11111111-1111-1111-1111-111111111111";
  const restoreDatabaseId = "22222222-2222-2222-2222-222222222222";
  const context = {
    config: {
      backupEnabled: true,
      d1DatabaseId: sourceDatabaseId,
      restoreDatabaseId,
      backupObjectPrefixes: ["attachments/", "conversation-assets/"],
      backupMaxLinkedObjects: 100,
      r2BucketName: "comms-hub",
      r2PrivateBucketName: "comms-hub-private",
      r2RestoreBucketName: "comms-hub-restore",
    },
    aiRepository: new CommsAiRepository(d1),
    sourceR2,
    backupR2,
    restoreR2,
    backupClient: {
      async ensureRestoreDatabase() {
        return { id: restoreDatabaseId, name: "COMMS_HUB_RESTORE_DATABASE", created: false, source: "test" };
      },
      async exportDatabase() {
        return { sql: Buffer.from("CREATE TABLE restored_marker(id TEXT);"), bookmark: "bookmark-1", filename: "comms-hub.sql" };
      },
      async importDatabase(sql, target) {
        imported.push({ sql: Buffer.from(sql), target });
        return { result: { num_queries: 42 } };
      },
      async queryDatabase(databaseId, sql, params = []) {
        if (/NOT GLOB/i.test(sql) && databaseId === restoreDatabaseId) {
          return (imported.length ? REQUIRED_TABLES : restoreExistingTables).map((name) => ({ name }));
        }
        if (/sqlite_schema/i.test(sql)) return REQUIRED_TABLES.map((name) => ({ name }));
        if (databaseId === sourceDatabaseId && /SELECT subject_type, subject_ref FROM comms_hub_intelligence_subject_tombstones/.test(sql)) return tombstones;
        if (databaseId === restoreDatabaseId && /^DELETE FROM comms_hub_decision_subject_links/.test(sql)) {
          tombstoneDeletes.push({ sql, params });
          for (let i = 0; i < params.length; i += 2) {
            const [subjectType, subjectRef] = params.slice(i, i + 2);
            const index = restoredSubjectLinks.findIndex((link) => link.subject_type === subjectType && link.subject_ref === subjectRef);
            if (index >= 0) restoredSubjectLinks.splice(index, 1);
          }
          return [];
        }
        if (databaseId === restoreDatabaseId && /SELECT COUNT\(\*\) AS count FROM comms_hub_decision_subject_links WHERE/.test(sql)) {
          let count = 0;
          for (let i = 0; i < params.length; i += 2) {
            if (restoredSubjectLinks.some((link) => link.subject_type === params[i] && link.subject_ref === params[i + 1])) count += 1;
          }
          return [{ count }];
        }
        const match = sql.match(/FROM\s+"([^"]+)"/i);
        if (!match) throw new Error(`Unexpected query: ${sql}`);
        const delta = databaseId === restoreDatabaseId && match[1] === REQUIRED_TABLES[0] ? restoredCountDelta : 0;
        return [{ count: counts[match[1]] + delta }];
      },
    },
  };
  return { d1, sourceR2, backupR2, restoreR2, imported, tombstoneDeletes, restoredSubjectLinks, counts, context };
}

test("Phase 4 backup readiness is opt-in and requires private R2 storage", () => {
  const disabled = getCommsHubReadiness(baseEnv());
  assert.equal(disabled.ready, true);
  const missing = getCommsHubReadiness({ ...baseEnv(), COMMS_HUB_BACKUP_ENABLED: "true" });
  assert.equal(missing.ready, false);
  assert.deepEqual(missing.missing, [
    "R2_BUCKET_COMMS_HUB_PRIVATE",
    "R2_BUCKET_COMMS_HUB_RESTORE",
  ]);
  const enabled = getCommsHubReadiness({
    ...baseEnv(),
    COMMS_HUB_BACKUP_ENABLED: "true",
    R2_BUCKET_COMMS_HUB_PRIVATE: "comms-hub-private",
    R2_BUCKET_COMMS_HUB_RESTORE: "comms-hub-restore",
    COMMS_HUB_RESTORE_DATABASE_ID: "22222222-2222-2222-2222-222222222222",
  });
  assert.equal(enabled.ready, true);
});

test("Automatic backups and Cloudflare account routing fail closed when their prerequisites are missing", () => {
  const automatic = getCommsHubReadiness({
    ...baseEnv(),
    COMMS_HUB_BACKUP_AUTOMATIC_ENABLED: "true",
  });
  assert.equal(automatic.ready, false);
  assert.deepEqual(automatic.missing, ["COMMS_HUB_BACKUP_ENABLED"]);

  const missingAccount = getCommsHubReadiness({
    ...baseEnv(),
    R2_ENDPOINT: "https://r2.example.invalid",
    COMMS_HUB_BACKUP_ENABLED: "true",
    R2_BUCKET_COMMS_HUB_PRIVATE: "comms-hub-private",
    R2_BUCKET_COMMS_HUB_RESTORE: "comms-hub-restore",
    COMMS_HUB_RESTORE_DATABASE_ID: "22222222-2222-2222-2222-222222222222",
  });
  assert.equal(missingAccount.ready, false);
  assert.deepEqual(missingAccount.missing, ["CLOUDFLARE_ACCOUNT_ID"]);
});

test("Provider health records rate limiting, outages and unknown configuration without inventing liveness", async () => {
  const d1 = new SqliteD1();
  const now = new Date().toISOString();
  const context = {
    config: {
      providerHealthStaleMs: 900_000,
      providerHealthFailureThreshold: 3,
      aiEnabled: false,
      zernioFamilies: { meta: { enabled: true }, video: { enabled: false } },
    },
    aiRepository: new CommsAiRepository(d1),
  };
  const service = new CommsHubProviderHealthService({
    context,
    snapshotProvider: () => ({
      releaseId: "release-test",
      providers: {
        rate: { routeKey: "comms-hub:zernio-meta-live", provider: "zernio-meta", calls: 10, successes: 7, failures: 3, failureRate: 0.3, lastStatus: "429", lastAt: now },
        down: { routeKey: "comms-hub:ai-live", provider: "openrouter", calls: 5, successes: 0, failures: 5, failureRate: 1, lastStatus: "500", lastAt: now },
      },
    }),
  });
  const captured = await service.capture();
  assert.equal(captured.find((item) => item.adapter === "comms-hub:zernio-meta-live")?.status, "rate_limited");
  assert.equal(captured.find((item) => item.adapter === "comms-hub:ai-live")?.status, "unavailable");
  assert.equal(captured.find((item) => item.adapter === "comms-hub:storage")?.status, "unknown");
  const status = await service.status();
  assert.equal(status.overall, "unavailable");
});

test("Future-dated provider observations cannot establish current health", async () => {
  const context = {
    config: {
      providerHealthStaleMs: 900_000,
      providerHealthFailureThreshold: 3,
      aiEnabled: false,
      zernioFamilies: {},
    },
  };
  const service = new CommsHubProviderHealthService({
    context,
    snapshotProvider: () => ({
      providers: {
        future: {
          routeKey: "comms-hub:future-probe",
          provider: "test-provider",
          calls: 1,
          successes: 1,
          failures: 0,
          failureRate: 0,
          lastStatus: "success",
          lastOk: true,
          lastAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      },
    }),
  });
  const status = await service.status();
  assert.equal(status.providers.find((entry) => entry.adapter === "comms-hub:future-probe")?.status, "unknown");
  assert.equal(status.overall, "unknown");
});

test("Provider health prefers real observations over readiness placeholders for the same provider route", async () => {
  const d1 = new SqliteD1();
  const now = new Date().toISOString();
  const context = {
    config: {
      providerHealthStaleMs: 900_000,
      providerHealthFailureThreshold: 3,
      aiEnabled: false,
      zernioFamilies: { meta: { enabled: true }, video: { enabled: false } },
    },
    aiRepository: new CommsAiRepository(d1),
  };
  const service = new CommsHubProviderHealthService({
    context,
    snapshotProvider: () => ({
      providers: {
        live: {
          routeKey: "comms-hub:zernio-meta",
          provider: "zernio-meta",
          calls: 4,
          successes: 4,
          failures: 0,
          failureRate: 0,
          lastStatus: "success",
          lastAt: now,
        },
      },
    }),
  });
  const captured = await service.capture();
  const matching = captured.filter((item) => item.provider === "zernio-meta" && item.adapter === "comms-hub:zernio-meta");
  assert.equal(matching.length, 1);
  assert.equal(matching[0].status, "healthy");
  assert.equal(matching[0].successCount, 4);
});

test("D1 and private R2 backup archives independent copies with checksums and validates from the archive", async () => {
  const { d1, sourceR2, backupR2, restoreR2, imported, counts, context } = backupContext();
  const service = new CommsHubBackupService({ context });
  const backup = await service.runBackup({ actor: "test-suite" });
  assert.equal(backup.status, "complete");
  assert.equal(backup.linkedObjectCount, 2);

  const rows = d1.db.prepare("SELECT * FROM comms_hub_backup_objects WHERE backup_run_id = ? ORDER BY object_key").all(backup.id);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.match(row.archive_object_key, new RegExp(`^backups/.+/${backup.id}/objects/`));
    assert.equal(backupR2.objects.has(row.archive_object_key), true);
    assert.equal(row.bucket_name, "comms-hub");
    assert.notEqual(row.archive_object_key, row.object_key);
  }

  const manifest = JSON.parse((await backupR2.getBuffer(backup.manifestKey)).toString("utf8"));
  assert.equal(manifest.backupRunId, backup.id);
  assert.equal(manifest.linkedObjects.length, 2);
  assert.equal(manifest.recordCounts.comms_hub_decision_records, counts.comms_hub_decision_records);
  assert.equal(manifest.recordCounts.comms_hub_decision_subject_links, counts.comms_hub_decision_subject_links);
  assert.ok(manifest.linkedObjects.every((object) => object.sourceKey && object.archiveKey && object.sha256));

  sourceR2.objects.delete("attachments/source.pdf");
  sourceR2.objects.delete("conversation-assets/diagram.png");
  const validated = await service.validateRestore(backup.id, { actor: "restore-test" });
  assert.equal(validated.status, "validated");
  assert.equal(validated.details.linkedObjectsVerified, 2);
  assert.deepEqual(validated.details.recordCounts, counts);
  assert.equal(validated.details.restoreBucket, "comms-hub-restore");
  assert.equal(restoreR2.objects.size, 2);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].target, context.config.restoreDatabaseId);
  const verifiedObjects = d1.db.prepare("SELECT status FROM comms_hub_backup_objects WHERE backup_run_id = ? ORDER BY object_key").all(backup.id);
  assert.deepEqual(verifiedObjects.map((row) => row.status), ["verified", "verified"]);
});

test("Restore validation reapplies privacy tombstones to historical intelligence links", async () => {
  const tombstones = [
    { subject_type: "comms_conversation", subject_ref: "deleted-conversation" },
    { subject_type: "source_action", subject_ref: "deleted-action" },
  ];
  const { context, tombstoneDeletes, restoredSubjectLinks } = backupContext({
    tombstones,
    restoredLinks: [
      { subject_type: "comms_conversation", subject_ref: "deleted-conversation" },
      { subject_type: "source_action", subject_ref: "deleted-action" },
      { subject_type: "comms_contact", subject_ref: "retained-contact" },
    ],
  });
  const service = new CommsHubBackupService({ context });
  const backup = await service.runBackup();
  const restored = await service.validateRestore(backup.id);
  assert.equal(restored.status, "validated");
  assert.equal(restored.details.privacyTombstonesConsidered, 2);
  assert.equal(tombstoneDeletes.length, 1);
  assert.match(tombstoneDeletes[0].sql, /WHERE \(subject_type = \? AND subject_ref = \?\)/);
  assert.deepEqual(tombstoneDeletes[0].params, ["comms_conversation", "deleted-conversation", "source_action", "deleted-action"]);
  assert.deepEqual(restoredSubjectLinks, [{ subject_type: "comms_contact", subject_ref: "retained-contact" }]);
});

test("Restore validation refuses a non-empty target before importing any data", async () => {
  const { context, imported } = backupContext({ restoreExistingTables: ["old_restore"] });
  const service = new CommsHubBackupService({ context });
  const backup = await service.runBackup();
  await assert.rejects(() => service.validateRestore(backup.id), (error) => error?.code === "restore_target_not_empty");
  assert.equal(imported.length, 0);
  const run = await context.aiRepository.getBackupRun(backup.id);
  assert.equal(run.validation_status, "failed");
});

test("Restore validation fails closed when the archived manifest is altered", async () => {
  const { backupR2, context } = backupContext();
  const service = new CommsHubBackupService({ context });
  const backup = await service.runBackup();
  backupR2.objects.set(backup.manifestKey, Buffer.from("{\"tampered\":true}"));
  await assert.rejects(() => service.validateRestore(backup.id), (error) => error?.code === "backup_manifest_checksum_mismatch");
  const run = await context.aiRepository.getBackupRun(backup.id);
  assert.equal(run.status, "failed");
  assert.equal(run.validation_status, "failed");
});

test("Restore validation fails closed when restored record counts differ", async () => {
  const { context } = backupContext({ restoredCountDelta: 1 });
  const service = new CommsHubBackupService({ context });
  const backup = await service.runBackup();
  await assert.rejects(() => service.validateRestore(backup.id), (error) => error?.code === "restore_record_count_mismatch");
  const run = await context.aiRepository.getBackupRun(backup.id);
  assert.equal(run.validation_status, "failed");
});

test("Backup refuses to silently truncate linked R2 objects", async () => {
  const { context } = backupContext();
  context.config.backupMaxLinkedObjects = 1;
  const service = new CommsHubBackupService({ context });
  await assert.rejects(() => service.runBackup(), (error) => error?.code === "backup_object_limit_exceeded");
  const latest = await context.aiRepository.getLatestBackupStatus();
  assert.equal(latest.runs[0].status, "quarantined");
});

test("AIMS discovers or creates COMMS_HUB_RESTORE_DATABASE without requiring a pre-provisioned UUID", async () => {
  const calls = [];
  const config = {
    cloudflareApiBaseUrl: "https://api.cloudflare.com/client/v4",
    cloudflareAccountId: "account-1",
    d1DatabaseId: "production-db",
    d1ApiToken: "token",
    restoreDatabaseName: "COMMS_HUB_RESTORE_DATABASE",
    restoreDatabaseId: "",
    backupRequestTimeoutMs: 10_000,
  };
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body });
    if (options.method === "GET") {
      return { ok: true, status: 200, json: async () => ({ success: true, result: [] }) };
    }
    if (options.method === "POST" && url.endsWith("/d1/database")) {
      assert.deepEqual(JSON.parse(options.body), { name: "COMMS_HUB_RESTORE_DATABASE" });
      return { ok: true, status: 200, json: async () => ({ success: true, result: { uuid: "restore-db", name: "COMMS_HUB_RESTORE_DATABASE" } }) };
    }
    throw new Error(`Unexpected request: ${options.method} ${url}`);
  };
  const client = new CloudflareBackupClient(config, { fetchImpl });
  const created = await client.ensureRestoreDatabase();
  assert.deepEqual(created, { id: "restore-db", name: "COMMS_HUB_RESTORE_DATABASE", created: true, source: "created" });
  const cached = await client.ensureRestoreDatabase();
  assert.equal(cached.id, "restore-db");
  assert.equal(cached.source, "runtime_cache");
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\?name=COMMS_HUB_RESTORE_DATABASE&page=1&per_page=100$/);
});

test("AIMS reuses an existing COMMS_HUB_RESTORE_DATABASE by exact name", async () => {
  const config = {
    cloudflareApiBaseUrl: "https://api.cloudflare.com/client/v4",
    cloudflareAccountId: "account-1",
    d1DatabaseId: "production-db",
    d1ApiToken: "token",
    restoreDatabaseName: "COMMS_HUB_RESTORE_DATABASE",
    restoreDatabaseId: "",
    backupRequestTimeoutMs: 10_000,
  };
  const fetchImpl = async (_url, options) => {
    assert.equal(options.method, "GET");
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ uuid: "existing-restore-db", name: "COMMS_HUB_RESTORE_DATABASE" }] }) };
  };
  const result = await new CloudflareBackupClient(config, { fetchImpl }).ensureRestoreDatabase();
  assert.deepEqual(result, { id: "existing-restore-db", name: "COMMS_HUB_RESTORE_DATABASE", created: false, source: "discovered_by_name" });
});

test("monthly restore validation can safely recreate only the isolated restore database", async () => {
  const calls = [];
  const config = {
    cloudflareApiBaseUrl: "https://api.cloudflare.com/client/v4",
    cloudflareAccountId: "account-1",
    d1DatabaseId: "production-db",
    d1ApiToken: "token",
    restoreDatabaseName: "COMMS_HUB_RESTORE_DATABASE",
    restoreDatabaseId: "",
    backupRequestTimeoutMs: 10_000,
  };
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body });
    if (options.method === "GET") {
      return { ok: true, status: 200, json: async () => ({ success: true, result: [{ uuid: "old-restore-db", name: "COMMS_HUB_RESTORE_DATABASE" }] }) };
    }
    if (options.method === "DELETE" && url.endsWith("/d1/database/old-restore-db")) {
      return { ok: true, status: 200, json: async () => ({ success: true, result: null }) };
    }
    if (options.method === "POST" && url.endsWith("/d1/database")) {
      return { ok: true, status: 200, json: async () => ({ success: true, result: { uuid: "new-restore-db", name: "COMMS_HUB_RESTORE_DATABASE" } }) };
    }
    throw new Error(`Unexpected request: ${options.method} ${url}`);
  };
  const result = await new CloudflareBackupClient(config, { fetchImpl }).recreateRestoreDatabase();
  assert.deepEqual(result, {
    id: "new-restore-db",
    name: "COMMS_HUB_RESTORE_DATABASE",
    created: true,
    replacedId: "old-restore-db",
    source: "recreated",
  });
  assert.deepEqual(calls.map((call) => call.method), ["GET", "DELETE", "POST"]);
  assert.equal(calls.some((call) => call.url.includes("production-db")), false);
});

test("Cloudflare D1 import uses init, checksum upload and ingest, and refuses the production target", async () => {
  const sql = Buffer.from("CREATE TABLE x(id INTEGER);");
  const expectedEtag = createHash("md5").update(sql).digest("hex");
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body });
    if (url === "https://upload.example.com/d1.sql") {
      return { ok: true, status: 200, headers: new Headers({ etag: expectedEtag }) };
    }
    const body = JSON.parse(options.body);
    if (body.action === "init") {
      return { ok: true, status: 200, json: async () => ({ success: true, result: { upload_url: "https://upload.example.com/d1.sql", filename: "d1.sql" } }) };
    }
    if (body.action === "ingest") {
      return { ok: true, status: 200, json: async () => ({ success: true, result: { status: "complete", result: { num_queries: 1 } } }) };
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const config = {
    cloudflareApiBaseUrl: "https://api.cloudflare.com/client/v4",
    cloudflareAccountId: "account-1",
    d1DatabaseId: "production-db",
    d1ApiToken: "token",
    backupRequestTimeoutMs: 10_000,
    backupPollAttempts: 2,
    backupPollMs: 1,
  };
  const client = new CloudflareBackupClient(config, { fetchImpl, sleepImpl: async () => {} });
  await assert.rejects(() => client.importDatabase(sql, "production-db"), (error) => error?.code === "restore_target_unsafe");
  const result = await client.importDatabase(sql, "restore-db");
  assert.equal(result.status, "complete");
  assert.equal(calls.length, 3);
  assert.deepEqual(JSON.parse(calls[0].body), { action: "init", etag: expectedEtag });
  assert.equal(calls[1].method, "PUT");
  assert.deepEqual(JSON.parse(calls[2].body), { action: "ingest", etag: expectedEtag, filename: "d1.sql" });
});


test("Provider health includes only Comms Hub route telemetry", async () => {
  const d1 = new SqliteD1();
  const now = new Date().toISOString();
  const context = {
    config: {
      providerHealthStaleMs: 900_000,
      providerHealthFailureThreshold: 3,
      aiEnabled: false,
      zernioFamilies: {},
    },
    aiRepository: new CommsAiRepository(d1),
  };
  const service = new CommsHubProviderHealthService({
    context,
    routeModels: { commsHubTriage: ["anthropic46"] },
    snapshotProvider: () => ({
      providers: {
        commsHub: {
          routeKey: "commsHubTriage",
          provider: "anthropic46",
          calls: 2,
          successes: 2,
          failures: 0,
          failureRate: 0,
          lastStatus: "success",
          lastAt: now,
        },
        audit: {
          routeKey: "auditForensic",
          provider: "anthropic46",
          calls: 8,
          successes: 2,
          failures: 6,
          failureRate: 0.75,
          lastStatus: "429",
          lastAt: now,
        },
        outreach: {
          routeKey: "commsHubOutreachPitch",
          provider: "outreachWriter",
          calls: 3,
          successes: 0,
          failures: 3,
          failureRate: 1,
          lastStatus: "429",
          lastAt: now,
        },
        newsletter: {
          routeKey: "newsletter:signup",
          provider: "accepted_pending",
          calls: 1,
          successes: 1,
          failures: 0,
          failureRate: 0,
          lastStatus: "accepted_pending",
          lastAt: now,
        },
      },
    }),
  });

  const captured = await service.capture();
  assert.equal(captured.some((item) => item.adapter === "commsHubTriage" && item.provider === "anthropic46"), true);
  assert.equal(captured.some((item) => item.adapter === "auditForensic"), false);
  assert.equal(captured.some((item) => item.adapter === "commsHubOutreachPitch"), false);
  assert.equal(captured.some((item) => item.provider === "accepted_pending"), false);
});

test("Provider health marks stale rate limits unknown instead of keeping them active", async () => {
  const d1 = new SqliteD1();
  const staleAt = new Date(Date.now() - 3_600_000).toISOString();
  const context = {
    config: {
      providerHealthStaleMs: 900_000,
      providerHealthFailureThreshold: 3,
      aiEnabled: false,
      zernioFamilies: {},
    },
    aiRepository: new CommsAiRepository(d1),
  };
  const service = new CommsHubProviderHealthService({
    context,
    routeModels: { commsHubTriage: ["anthropic46"] },
    snapshotProvider: () => ({
      providers: {
        commsHub: {
          routeKey: "commsHubTriage",
          provider: "anthropic46",
          calls: 1,
          successes: 0,
          failures: 1,
          failureRate: 1,
          lastStatus: "429",
          lastAt: staleAt,
        },
      },
    }),
  });

  const captured = await service.capture();
  const route = captured.find((item) => item.adapter === "commsHubTriage");
  assert.equal(route.status, "unknown");
  assert.equal((await service.status()).overall, "unknown");
});


test("Provider health excludes retired model IDs from active Comms Hub routes", async () => {
  const d1 = new SqliteD1();
  const now = new Date().toISOString();
  const context = {
    config: {
      providerHealthStaleMs: 900_000,
      providerHealthFailureThreshold: 3,
      aiEnabled: false,
      zernioFamilies: {},
    },
    aiRepository: new CommsAiRepository(d1),
  };
  const service = new CommsHubProviderHealthService({
    context,
    routeModels: { commsHubDraftContact: [] },
    snapshotProvider: () => ({
      providers: {
        retired: {
          routeKey: "commsHubDraftContact",
          provider: "commsFreePrimaryRoute",
          calls: 8,
          successes: 0,
          failures: 8,
          failureRate: 1,
          lastStatus: "429",
          lastAt: now,
        },
      },
    }),
  });

  const captured = await service.capture();
  assert.equal(captured.some((item) => item.adapter === "commsHubDraftContact"), false);
  const status = await service.status();
  assert.equal(status.providers.some((item) => item.provider === "commsFreePrimaryRoute"), false);
  assert.equal(status.overall, "unknown");
});


test("Provider health status hides previously stored telemetry from other AIMS routes", async () => {
  const d1 = new SqliteD1();
  const now = new Date().toISOString();
  const context = {
    config: {
      providerHealthStaleMs: 900_000,
      providerHealthFailureThreshold: 3,
      aiEnabled: false,
      zernioFamilies: {},
    },
    aiRepository: new CommsAiRepository(d1),
  };
  await context.aiRepository.recordProviderHealthBatch([{
    id: "legacy-audit-row",
    provider: "anthropic46",
    adapter: "auditForensic",
    status: "rate_limited",
    successCount: 0,
    failureCount: 1,
    consecutiveFailures: 1,
    lastStatusCode: "429",
    lastSuccessAt: null,
    lastFailureAt: now,
    observedAt: now,
    evidence: {},
  }]);
  const service = new CommsHubProviderHealthService({
    context,
    snapshotProvider: () => ({ providers: {} }),
  });

  const status = await service.status();
  assert.equal(status.providers.some((item) => item.adapter === "auditForensic"), false);
  assert.equal(status.overall, "unknown");
});


test("Provider health reads fresh runtime evidence instead of historical D1 captures", async () => {
  const d1 = new SqliteD1();
  const staleAt = new Date(Date.now() - 3_600_000).toISOString();
  const context = {
    config: {
      providerHealthStaleMs: 900_000,
      providerHealthFailureThreshold: 3,
      aiEnabled: false,
      zernioFamilies: {},
    },
    aiRepository: new CommsAiRepository(d1),
  };
  // A recent D1 capture must not make an old provider failure fresh.
  await context.aiRepository.recordProviderHealthBatch([{
    id: "historical-zernio-failure",
    provider: "zernio-meta",
    adapter: "comms-hub:zernio-meta-intake",
    status: "unavailable",
    successCount: 0,
    failureCount: 5,
    consecutiveFailures: 5,
    lastStatusCode: "500",
    lastSuccessAt: null,
    lastFailureAt: staleAt,
    observedAt: new Date().toISOString(),
    evidence: { calls: 5, failureRate: 1 },
  }]);
  let current = {
    routeKey: "comms-hub:zernio-meta-intake", provider: "zernio-meta",
    calls: 1, successes: 0, failures: 1, failureRate: 1,
    lastStatus: "429", lastAt: staleAt,
  };
  const service = new CommsHubProviderHealthService({
    context,
    snapshotProvider: () => ({ providers: { route: current } }),
  });

  const unverified = await service.status();
  const old = unverified.providers.find((item) => item.adapter === current.routeKey);
  assert.equal(old.status, "unknown");
  assert.equal(old.lastObservedAt, staleAt);
  assert.equal(unverified.source, "current_runtime_outcomes");
  assert.equal(unverified.passiveMonitoring, true);
  assert.ok(unverified.checkedAt);
  assert.equal(unverified.overall, "unknown");

  // A new real runtime event changes status immediately, without waiting
  // for another periodic snapshot or writing anything to D1.
  current = { ...current, calls: 2, successes: 1, failures: 1, failureRate: 0.5, lastStatus: "success", lastAt: new Date().toISOString() };
  const updated = await service.status();
  const fresh = updated.providers.find((item) => item.adapter === current.routeKey);
  assert.equal(fresh.lastObservedAt, current.lastAt);
  assert.notEqual(fresh.status, "unknown");
  assert.equal(fresh.status, "degraded");
  assert.equal(updated.checkedAt >= unverified.checkedAt, true);
});

test("Provider health restores real, recent provider outcomes across process restarts", async () => {
  const d1 = new SqliteD1();
  const at = new Date().toISOString();
  const repository = new CommsAiRepository(d1);
  await repository.recordProviderHealthBatch([{
    id: "persisted-success",
    provider: "one.com-imap",
    adapter: "comms-hub:email-imap",
    status: "healthy",
    successCount: 1,
    failureCount: 0,
    consecutiveFailures: 0,
    lastStatusCode: "success",
    lastSuccessAt: at,
    lastFailureAt: null,
    observedAt: at,
    evidence: { calls: 1, failureRate: 0, lastObservedAt: at },
  }]);
  const context = {
    config: {
      providerHealthStaleMs: 900_000,
      providerHealthFailureThreshold: 3,
      emailEnabled: true,
      oneComEmailAddress: "info@example.org",
      oneComEmailUsername: "user",
      oneComEmailPassword: "secret",
      oneComImapHost: "imap.example.org",
      oneComSmtpHost: "smtp.example.org",
      aiEnabled: false,
      zernioFamilies: {},
    },
    aiRepository: repository,
  };
  const service = new CommsHubProviderHealthService({
    context,
    snapshotProvider: () => ({ providers: {} }),
  });
  const result = await service.status();
  const imap = result.providers.find((item) => item.adapter === "comms-hub:email-imap");
  assert.equal(imap.status, "healthy");
  assert.equal(imap.evidenceSource, "persisted_outcome");
  assert.equal(imap.lastObservedAt, at);
  assert.equal(result.evidenceStoreAvailable, true);
  const smtp = result.providers.find((item) => item.adapter === "comms-hub:email-smtp");
  assert.equal(smtp.readiness, "configured");
  assert.equal(smtp.status, "unknown");
});

test("Provider health falls back to current runtime events if evidence storage fails", async () => {
  const at = new Date().toISOString();
  const service = new CommsHubProviderHealthService({
    context: {
      config: { providerHealthStaleMs: 900_000, providerHealthFailureThreshold: 3, zernioFamilies: {}, aiEnabled: false },
      aiRepository: { async listLatestProviderHealth() { throw new Error("D1 unavailable"); } },
    },
    snapshotProvider: () => ({
      providers: {
        live: { routeKey: "comms-hub:intake", provider: "jotform", calls: 1,
          successes: 1, failures: 0, failureRate: 0, lastStatus: "success", lastAt: at },
      },
    }),
  });
  const result = await service.status();
  assert.equal(result.evidenceStoreAvailable, false);
  assert.equal(result.providers.find((p) => p.adapter === "comms-hub:intake").status, "healthy");
});

test("Provider health persists the actual outcome for nonstandard status labels", async () => {
  const d1 = new SqliteD1();
  const repository = new CommsAiRepository(d1);
  const at = new Date().toISOString();
  const context = { config: { providerHealthStaleMs: 900_000, providerHealthFailureThreshold: 3, aiEnabled: false, zernioFamilies: {} }, aiRepository: repository };
  const live = new CommsHubProviderHealthService({ context, snapshotProvider: () => ({ providers: {
    accepted: { routeKey: "comms-hub:jotform-intake", provider: "jotform", calls: 1, successes: 1, failures: 0, failureRate: 0, lastStatus: "accepted", lastOk: true, lastAt: at },
    failed: { routeKey: "comms-hub:email-smtp", provider: "one.com-smtp", calls: 1, successes: 0, failures: 1, failureRate: 1, lastStatus: "DATA", lastOk: false, lastAt: at },
  } }) });
  await live.capture();
  const restarted = new CommsHubProviderHealthService({ context, snapshotProvider: () => ({ providers: {} }) });
  const result = await restarted.status();
  const accepted = result.providers.find((item) => item.adapter === "comms-hub:jotform-intake");
  const failed = result.providers.find((item) => item.adapter === "comms-hub:email-smtp");
  assert.equal(accepted.lastSuccessAt, at);
  assert.equal(accepted.lastFailureAt, null);
  assert.equal(failed.lastFailureAt, at);
  assert.equal(failed.lastSuccessAt, null);
});


async function isolatedPrivacyRestore(t, fault = null) {
  const { context, d1, restoreR2 } = backupContext({ sourceObjects: {} });
  const source = new DatabaseSync(":memory:");
  const target = new DatabaseSync(":memory:");
  t.after(() => { source.close(); target.close(); d1.db.close(); });
  const schema = COMMS_HUB_REQUIRED_MIGRATIONS.map((name) =>
    readFileSync(new URL(`../services/comms-hub/migrations/${name}.sql`, import.meta.url), "utf8")).join("\n");
  const snapshot = `${schema}
    INSERT INTO comms_hub_contacts (id,primary_email,display_name,created_at,updated_at)
    VALUES ('synthetic-contact','fixture@example.com','Fixture','2026-12-01','2026-12-01');
    INSERT INTO comms_hub_conversations
      (id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
    VALUES ('deleted-conversation','email','onecom','outreach_guest_article','open','synthetic-contact','fixture','source-deleted','2026-12-01','2026-12-01','2026-12-01','{}'),
           ('retained-conversation','email','onecom','outreach_guest_article','open','synthetic-contact','control','source-retained','2026-12-01','2026-12-01','2026-12-01','{}');
    INSERT INTO comms_hub_messages
      (id,conversation_id,direction,sender,recipients_json,subject,body_text,provider_message_id,received_at,created_at,metadata_json)
    VALUES ('sample-message','deleted-conversation','inbound','fixture@example.com','[]','fixture','synthetic','sample-provider','2026-12-01','2026-12-01','{}');
    INSERT INTO outreach_reply_shadow_observations
      (message_id,baseline_category,model_category,raw_confidence,status,comparison,observed_at)
    VALUES ('sample-message','other','wants_guidelines',0.9,'observed','disagreement','2026-12-01');
    INSERT INTO comms_hub_decision_records
      (decision_id,service_key,channel,intent_code,action_class,decision_code,risk_band,confidence_band,occurred_at)
    VALUES ('deleted-decision','comms_hub','email','general_enquiry','autonomous','auto_sent','low','high','2026-12-01'),
           ('retained-decision','comms_hub','email','general_enquiry','autonomous','auto_sent','low','high','2026-12-01');
    INSERT INTO comms_hub_decision_subject_links
    VALUES ('deleted-decision','comms_conversation','deleted-conversation','2026-12-01'),
           ('retained-decision','comms_conversation','retained-conversation','2026-12-01');`;
  source.exec(snapshot);
  const primaryId = context.config.d1DatabaseId;
  const targetId = context.config.restoreDatabaseId;
  const client = new CloudflareBackupClient({
    ...context.config, cloudflareApiBaseUrl: "https://unused.invalid/client/v4", cloudflareAccountId: "test",
  }, { fetchImpl: () => assert.fail("no network request is authorised") });
  let archived = false;
  client.requestJson = async (path, { sql, params }) => {
    const useSource = path.includes(`/${primaryId}/query`);
    assert.ok(useSource || path.includes(`/${targetId}/query`));
    if (archived && useSource) assert.match(sql, /^SELECT /);
    if (archived && useSource && sql.includes("SELECT subject_type, subject_ref FROM comms_hub_intelligence_subject_tombstones")) {
      if (fault === "missing-results") return [{ success: true }];
      if (fault === "transport") throw new Error("isolated primary read unavailable");
    }
    if (!useSource && fault === "missing-count" && sql.includes("comms_hub_decision_subject_links WHERE") && sql.startsWith("SELECT COUNT")) {
      return [{ success: true, results: [] }];
    }
    const db = useSource ? source : target;
    return [{ success: true, results: db.prepare(sql).all(...params) }];
  };
  client.exportDatabase = async () => ({ sql: Buffer.from(snapshot) });
  client.importDatabase = async (sql, id) => {
    assert.equal(id, targetId);
    target.exec(sql.toString("utf8"));
    return {};
  };
  context.backupClient = client;
  const service = new CommsHubBackupService({ context });
  const run = await service.runBackup();
  archived = true;
  // The post-snapshot deletion uses the real 0034 tombstone trigger.
  source.exec("DELETE FROM comms_hub_decision_subject_links WHERE subject_ref='deleted-conversation'");
  assert.equal(source.prepare("SELECT COUNT(*) AS n FROM comms_hub_intelligence_subject_tombstones").get().n, 1);
  return { service, run, source, target, context, restoreR2 };
}

test("Isolated acceptance imports real 0038, removes post-snapshot subject links and clears historical shadow rows", async (t) => {
  const { service, run, source, target } = await isolatedPrivacyRestore(t);
  const restored = await service.validateRestore(run.id);
  assert.equal(restored.status, "validated");
  assert.equal(restored.details.privacyTombstonesConsidered, 1);
  assert.equal(restored.details.outreachShadowObservationsCleared, 1);
  assert.equal(restored.details.recordCounts.outreach_reply_shadow_observations, 1);
  assert.deepEqual(target.prepare("SELECT subject_ref FROM comms_hub_decision_subject_links ORDER BY subject_ref").all()
    .map((row) => row.subject_ref), ["retained-conversation"]);
  assert.equal(target.prepare("SELECT COUNT(*) AS n FROM outreach_reply_shadow_observations").get().n, 0);
  assert.equal(source.prepare("SELECT COUNT(*) AS n FROM outreach_reply_shadow_observations").get().n, 1);
});

for (const [fault, code] of [
  ["missing-results", "restore_validation_query_failed"], ["transport", "restore_validation_failed"],
  ["missing-count", "restore_privacy_tombstone_failed"],
]) {
  test(`Isolated acceptance must not validate restore on ${fault}`, async (t) => {
    const { service, run, context, restoreR2 } = await isolatedPrivacyRestore(t, fault);
    await assert.rejects(() => service.validateRestore(run.id), { code });
    const receipt = await context.aiRepository.getBackupRun(run.id);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.validation_status, "failed");
    assert.equal(restoreR2.objects.size, 0);
  });
}
