import { businessHoursPolicy } from "./domain/businessHours.js";
import { randomUUID } from "node:crypto";
import { log } from "../../logger.js";
import { safeErrorLog } from "./domain/redaction.js";
import { CONTROLLED_DISPATCH_INTERVAL_MS } from "../outreach/services/controlledDispatchWorker.js";
import { buildWorkerHeartbeatHealth, workerRunAdvanced } from "./workerHeartbeatState.js";

const INSTRUMENTED = Symbol("commsHubWorkerHeartbeatInstrumented");
// Coalesce each routine event independently; keep freshness within the polling cadence.
const ROUTINE_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;

export class CommsHubWorkerHeartbeatService {
  constructor({ context, instanceId = randomUUID() }) {
    this.context = context;
    this.instanceId = String(instanceId).slice(0, 200);
    this.lastRoutineHeartbeat = new Map();
  }

  criticalDescriptors() {
    const config = this.context.config;
    const descriptors = [
      { category: "newsletter_delivery", key: "default", enabled: config.newsletterDeliveryMonitorEnabled === true,
        pollIntervalMs: config.newsletterDeliveryMonitorPollMs },
      { category: "social_poll", key: "default", enabled: config.socialPollWorkerEnabled === true, pollIntervalMs: config.socialPollMs },
      { category: "follow_up", key: "default", enabled: config.followUpWorkerEnabled === true, pollIntervalMs: config.followUpPollMs },
      { category: "provider_monitor", key: "default", enabled: config.providerHealthWorkerEnabled === true, pollIntervalMs: config.providerHealthPollMs },
      { category: "delayed_actions", key: "default", enabled: config.delayedActionWorkerEnabled === true, pollIntervalMs: config.delayedActionPollMs },
      { category: "controlled_outreach_dispatch", key: "default", enabled: this.context.controlledOutreachDispatchWorker?.enabled === true,
        pollIntervalMs: CONTROLLED_DISPATCH_INTERVAL_MS },
      { category: "archive", key: "default", enabled: config.archiveWorkerEnabled === true, pollIntervalMs: config.archivePollMs },
      {
        category: "webhook_reconcile",
        key: "default",
        enabled: config.zernioWebhookReconcileEnabled === true && Object.values(config.zernioFamilies || {}).some((family) => family.enabled),
        pollIntervalMs: config.zernioWebhookReconcileIntervalMs,
      },
      { category: "backup", key: "default", enabled: config.backupEnabled === true && config.backupAutomaticEnabled === true, pollIntervalMs: config.backupIntervalMs },
      { category: "retention", key: "default", enabled: config.retentionWorkerEnabled === true, pollIntervalMs: config.retentionPollMs },
      { category: "month_end_archive", key: "default", enabled: config.monthEndArchiveEnabled === true, pollIntervalMs: config.monthEndArchivePollMs },
      { category: "housekeeping", key: "default", enabled: config.housekeepingEnabled === true && config.housekeepingWorkerEnabled === true, pollIntervalMs: config.housekeepingPollMs },
    ];
    for (const [accountKey, account] of Object.entries(config.emailAccounts || {})) {
      descriptors.push({
        category: "inbound_email",
        key: accountKey,
        enabled: config.emailPollWorkerEnabled === true && account.enabled === true,
        pollIntervalMs: config.emailPollMs,
        businessHoursPolicy: businessHoursPolicy(config),
      });
    }
    return descriptors;
  }

  async safeRecord(event, descriptor, error = null) {
    const routine = event === "attempt" || event === "success";
    const key = `${descriptor.category}:${descriptor.key}:${event}`;
    const intervalMs = Math.min(ROUTINE_HEARTBEAT_INTERVAL_MS,
      Math.max(30_000, Number(descriptor.pollIntervalMs) || 30_000));
    const now = Date.now();
    if (routine && now - (this.lastRoutineHeartbeat.get(key) || 0) < intervalMs) return true;
    try {
      await this.context.operationsRepository.recordWorkerHeartbeat({
        category: descriptor.category,
        key: descriptor.key,
        instanceId: this.instanceId,
        enabled: descriptor.enabled === true,
        pollIntervalMs: descriptor.pollIntervalMs,
        event,
        errorCode: error?.code || error?.name || null,
      });
      if (routine) this.lastRoutineHeartbeat.set(key, now);
      return true;
    } catch (recordError) {
      log.warn("commsHub.workerHeartbeat.persistFailed", {
        category: descriptor.category,
        key: descriptor.key,
        event,
        error: safeErrorLog(recordError),
      });
      return false;
    }
  }

  async registerCriticalWorkers() {
    const retentionCutoff = new Date(Date.now() - 30 * 86400000).toISOString();
    try {
      await this.context.operationsRepository.pruneWorkerHeartbeats({ before: retentionCutoff });
    } catch (error) {
      log.warn("commsHub.workerHeartbeat.pruneFailed", { error: safeErrorLog(error) });
    }
    await Promise.all(this.criticalDescriptors().map((descriptor) => this.safeRecord("registered", descriptor)));
  }

  instrument(worker, descriptor) {
    if (!worker || !descriptor || typeof worker.runOnce !== "function" || worker[INSTRUMENTED]) return worker;
    const original = worker.runOnce.bind(worker);
    const service = this;
    Object.defineProperty(worker, INSTRUMENTED, { value: true });
    worker.runOnce = async function instrumentedRunOnce(...args) {
      await service.safeRecord("attempt", descriptor);
      try {
        const result = await original(...args);
        if (workerRunAdvanced(result)) await service.safeRecord("success", descriptor);
        return result;
      } catch (error) {
        await service.safeRecord("failure", descriptor, error);
        throw error;
      }
    };
    return worker;
  }

  instrumentCriticalWorkers() {
    const byIdentity = new Map(this.criticalDescriptors().map((descriptor) => [`${descriptor.category}:${descriptor.key}`, descriptor]));
    const bind = (worker, category, key = "default") => this.instrument(worker, byIdentity.get(`${category}:${key}`));
    bind(this.context.socialPollWorker, "social_poll");
    bind(this.context.followUpWorker, "follow_up");
    bind(this.context.providerHealthWorker, "provider_monitor");
    bind(this.context.delayedActionWorker, "delayed_actions");
    bind(this.context.controlledOutreachDispatchWorker, "controlled_outreach_dispatch");
    bind(this.context.archiveWorker, "archive");
    bind(this.context.webhookReconcileWorker, "webhook_reconcile");
    bind(this.context.backupWorker, "backup");
    bind(this.context.retentionWorker, "retention");
    bind(this.context.monthEndConversationArchiveWorker, "month_end_archive");
    bind(this.context.newsletterDeliveryWorker, "newsletter_delivery");
    bind(this.context.housekeepingWorker, "housekeeping");
    for (const [accountKey, worker] of Object.entries(this.context.emailPollWorkers || {})) bind(worker, "inbound_email", accountKey);
  }

  async getHealth({ now = new Date() } = {}) {
    const rows = await this.context.operationsRepository.listWorkerHeartbeats();
    return buildWorkerHeartbeatHealth({ descriptors: this.criticalDescriptors(), rows, now });
  }
}

export default CommsHubWorkerHeartbeatService;
