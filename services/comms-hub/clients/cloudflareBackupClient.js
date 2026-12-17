import { createHash } from "node:crypto";
import { CommsHubError } from "../errors.js";

async function sharedFetch(url, options) {
  const { fetchWithTimeout } = await import("../../shared/http-client.js");
  return fetchWithTimeout(url, options);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function messages(payload) {
  return [...(payload?.errors || []), ...(payload?.messages || [])]
    .map((entry) => String(entry?.message || entry || "").trim())
    .filter(Boolean)
    .join("; ")
    .slice(0, 1000);
}

export class CloudflareBackupClient {
  constructor(config, { fetchImpl = sharedFetch, sleepImpl = sleep } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
  }

  endpoint(databaseId, operation) {
    return `${this.config.cloudflareApiBaseUrl}/accounts/${this.config.cloudflareAccountId}/d1/database/${databaseId}/${operation}`;
  }

  async requestApi(method, url, body = undefined) {
    const options = {
      method,
      timeout: this.config.backupRequestTimeoutMs,
      headers: {
        authorization: `Bearer ${this.config.d1ApiToken}`,
        accept: "application/json",
        "content-type": "application/json",
      },
    };
    if (body !== undefined) options.body = JSON.stringify(body);
    const response = await this.fetchImpl(url, options);
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload || payload.success === false) {
      const operation = new URL(url).pathname.split("/").at(-1);
      const action = body?.action ? ` (${body.action})` : "";
      const detail = messages(payload) ? `: ${messages(payload)}` : ` with HTTP ${response.status}`;
      throw new CommsHubError(response.status === 429 ? 429 : 502, "cloudflare_backup_api_failed",
        `Cloudflare backup API ${method} ${operation}${action} failed${detail}.`, {
        retryable: response.status === 429 || response.status >= 500,
        failureClass: response.status === 429 || response.status >= 500 ? "temporary" : "permanent",
        publicMessage: "Cloudflare backup operation failed.",
      });
    }
    return payload.result ?? {};
  }

  async requestJson(url, body) {
    return this.requestApi("POST", url, body);
  }

  databaseCollectionEndpoint() {
    return `${this.config.cloudflareApiBaseUrl}/accounts/${this.config.cloudflareAccountId}/d1/database`;
  }

  async ensureRestoreDatabase() {
    const cachedId = String(this.configuredRestoreDatabaseId || "").trim();
    if (cachedId) {
      return { id: cachedId, name: this.config.restoreDatabaseName || "COMMS_HUB_RESTORE_DATABASE", created: false, source: "runtime_cache" };
    }
    const configuredId = String(this.config.restoreDatabaseId || "").trim();
    if (configuredId) {
      if (configuredId === this.config.d1DatabaseId) {
        throw new CommsHubError(400, "restore_target_unsafe", "Restore validation requires a separate non-production D1 database.", {
          failureClass: "permanent",
          publicMessage: "Restore target must be an isolated database.",
        });
      }
      this.configuredRestoreDatabaseId = configuredId;
      return { id: configuredId, name: this.config.restoreDatabaseName || "COMMS_HUB_RESTORE_DATABASE", created: false, source: "configured_id" };
    }

    const name = String(this.config.restoreDatabaseName || "COMMS_HUB_RESTORE_DATABASE").trim();
    if (!name) {
      throw new CommsHubError(503, "restore_database_name_unconfigured", "COMMS_HUB_RESTORE_DATABASE must contain the isolated restore database name.", {
        failureClass: "permanent",
        publicMessage: "The restore database name is not configured.",
      });
    }
    const collection = this.databaseCollectionEndpoint();
    const listUrl = `${collection}?name=${encodeURIComponent(name)}&page=1&per_page=100`;
    const listed = await this.requestApi("GET", listUrl);
    const exact = (Array.isArray(listed) ? listed : []).filter((item) => String(item?.name || "") === name && String(item?.uuid || "").trim());
    if (exact.length > 1) {
      throw new CommsHubError(409, "restore_database_name_ambiguous", `More than one D1 database matched the restore name '${name}'.`, {
        failureClass: "permanent",
        publicMessage: "The restore database name is ambiguous.",
      });
    }
    if (exact.length === 1) {
      const id = String(exact[0].uuid).trim();
      if (id === this.config.d1DatabaseId) {
        throw new CommsHubError(409, "restore_target_unsafe", "The restore database name resolves to the production D1 database.", {
          failureClass: "permanent",
          publicMessage: "Restore target must be an isolated database.",
        });
      }
      this.configuredRestoreDatabaseId = id;
      return { id, name, created: false, source: "discovered_by_name" };
    }

    const created = await this.requestApi("POST", collection, { name });
    const id = String(created?.uuid || "").trim();
    if (!id) {
      throw new CommsHubError(502, "restore_database_create_invalid", "Cloudflare created the restore database without returning a UUID.", {
        failureClass: "recoverable",
        publicMessage: "Restore database creation returned an invalid response.",
      });
    }
    if (id === this.config.d1DatabaseId) {
      throw new CommsHubError(409, "restore_target_unsafe", "Cloudflare returned the production D1 UUID for the restore database.", {
        failureClass: "permanent",
        publicMessage: "Restore target must be an isolated database.",
      });
    }
    this.configuredRestoreDatabaseId = id;
    return { id, name: String(created?.name || name), created: true, source: "created" };
  }

  async recreateRestoreDatabase() {
    const current = await this.ensureRestoreDatabase();
    const id = String(current?.id || "").trim();
    const name = String(current?.name || this.config.restoreDatabaseName || "COMMS_HUB_RESTORE_DATABASE").trim();
    if (!id || id === this.config.d1DatabaseId) {
      throw new CommsHubError(409, "restore_target_unsafe", "Restore validation may only recreate the isolated restore database.", {
        failureClass: "permanent",
        publicMessage: "Restore target must be an isolated database.",
      });
    }
    if (!name) {
      throw new CommsHubError(503, "restore_database_name_unconfigured", "The restore database name is required before it can be recreated.", {
        failureClass: "permanent",
      });
    }
    const collection = this.databaseCollectionEndpoint();
    await this.requestApi("DELETE", `${collection}/${encodeURIComponent(id)}`);
    this.configuredRestoreDatabaseId = "";
    const created = await this.requestApi("POST", collection, { name });
    const createdId = String(created?.uuid || "").trim();
    if (!createdId || createdId === this.config.d1DatabaseId) {
      throw new CommsHubError(502, "restore_database_recreate_invalid", "Cloudflare did not return a safe UUID for the recreated restore database.", {
        failureClass: "recoverable",
        publicMessage: "Restore database recreation returned an invalid response.",
      });
    }
    this.configuredRestoreDatabaseId = createdId;
    return { id: createdId, name: String(created?.name || name), created: true, replacedId: id, source: "recreated" };
  }

  async exportDatabase(databaseId = this.config.d1DatabaseId) {
    const url = this.endpoint(databaseId, "export");
    let result = await this.requestJson(url, { output_format: "polling" });
    for (let attempt = 0; attempt < this.config.backupPollAttempts; attempt += 1) {
      if (result.status === "error" || result.error) {
        throw new CommsHubError(502, "d1_export_failed", `D1 export failed: ${result.error || "unknown error"}.`, {
          failureClass: "recoverable",
          publicMessage: "D1 export failed.",
        });
      }
      const signedUrl = result?.result?.signed_url || result.signed_url;
      if (result.status === "complete" && signedUrl) {
        const response = await this.fetchImpl(signedUrl, { method: "GET", timeout: this.config.backupRequestTimeoutMs });
        if (!response.ok) throw new CommsHubError(502, "d1_export_download_failed", `D1 export download failed with HTTP ${response.status}.`);
        return {
          sql: Buffer.from(await response.arrayBuffer()),
          bookmark: result.at_bookmark || null,
          filename: result?.result?.filename || result.filename || "comms-hub-export.sql",
        };
      }
      if (!result.at_bookmark) {
        throw new CommsHubError(502, "d1_export_response_invalid", "D1 export did not return a bookmark or signed URL.");
      }
      await this.sleepImpl(this.config.backupPollMs);
      result = await this.requestJson(url, { output_format: "polling", current_bookmark: result.at_bookmark });
    }
    throw new CommsHubError(504, "d1_export_timeout", "D1 export did not complete within the configured polling window.", {
      retryable: true,
      failureClass: "temporary",
      publicMessage: "D1 export timed out.",
    });
  }

  async importDatabase(sqlBuffer, targetDatabaseId) {
    if (!targetDatabaseId || targetDatabaseId === this.config.d1DatabaseId) {
      throw new CommsHubError(400, "restore_target_unsafe", "Restore validation requires a separate non-production D1 database.", {
        failureClass: "permanent",
        publicMessage: "Restore target must be an isolated database.",
      });
    }
    const sql = Buffer.isBuffer(sqlBuffer) ? sqlBuffer : Buffer.from(sqlBuffer);
    const etag = createHash("md5").update(sql).digest("hex");
    const url = this.endpoint(targetDatabaseId, "import");
    const initial = await this.requestJson(url, { action: "init", etag });
    if (!initial.upload_url || !initial.filename) {
      throw new CommsHubError(502, "d1_import_init_invalid", "D1 import did not return an upload URL and filename.");
    }
    const upload = await this.fetchImpl(initial.upload_url, {
      method: "PUT",
      timeout: this.config.backupRequestTimeoutMs,
      body: sql,
    });
    if (!upload.ok) throw new CommsHubError(502, "d1_import_upload_failed", `D1 import upload failed with HTTP ${upload.status}.`);
    const returnedEtag = String(upload.headers.get("etag") || "").replace(/^"|"$/g, "");
    if (returnedEtag && returnedEtag !== etag) {
      throw new CommsHubError(502, "d1_import_etag_mismatch", "D1 import upload ETag did not match the SQL payload.");
    }
    let result = await this.requestJson(url, { action: "ingest", etag, filename: initial.filename });
    let bookmark = result.at_bookmark;
    for (let attempt = 0; attempt <= this.config.backupPollAttempts; attempt += 1) {
      // success only acknowledges the request: an accepted import can still be active.
      if (result.status === "error" || result.success === false || result.error) {
        throw new CommsHubError(502, "d1_import_failed", `D1 import failed: ${result.error || "unknown error"}.`);
      }
      if (result.status === "complete") return result;
      if (attempt === this.config.backupPollAttempts) break;
      if (!bookmark) throw new CommsHubError(502, "d1_import_response_invalid", "D1 import did not return a polling bookmark.");
      await this.sleepImpl(this.config.backupPollMs);
      try {
        result = await this.requestJson(url, { action: "poll", current_bookmark: bookmark });
        bookmark = result.at_bookmark || bookmark;
      } catch (error) {
        // Polls are read-only. Retry temporary API errors within the same total
        // polling budget, without repeating upload/ingest or changing the target.
        if (!error.retryable || attempt + 1 === this.config.backupPollAttempts) throw error;
      }
    }
    throw new CommsHubError(504, "d1_import_timeout", "D1 restore validation timed out.", {
      retryable: true,
      failureClass: "temporary",
    });
  }

  async queryDatabase(databaseId, sql, params = []) {
    const result = await this.requestJson(this.endpoint(databaseId, "query"), { sql, params });
    const first = Array.isArray(result) ? result[0] : result;
    if (first?.success !== true || !Array.isArray(first.results)) {
      throw new CommsHubError(502, "restore_validation_query_failed", "Restore validation query did not provide verified results.");
    }
    return first.results;
  }
}

export default CloudflareBackupClient;
