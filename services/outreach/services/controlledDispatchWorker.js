import { log } from "../../../logger.js";
import { stableId } from "../../comms-hub/domain/ids.js";
import { safeErrorLog } from "../../comms-hub/domain/redaction.js";
import { scheduledLondonOccurrence } from "../bookFeature/core.js";
import { BookFeatureDispatchWorker } from "../bookFeature/dispatchWorker.js";
import { BookFeatureRepository } from "../bookFeature/repository.js";
import { isAuthorisedOutreachSession } from "../utils/schedule.js";
import { ControlledGuestOutbox } from "./controlledGuestOutbox.js";
import { isSingleInboxDispatchApproved } from "./controlledDispatchPolicy.js";

export const CONTROLLED_DISPATCH_INTERVAL_MS = 60_000;

// This does not discover prospects or create outbox entries. MAST still owns
// assessment schedules; D1 remains the authority for queue leases and send caps.
export class ControlledOutreachDispatchWorker {
  constructor({ context, now = () => new Date(),
    repository = new BookFeatureRepository(context.d1, { now }),
    book = new BookFeatureDispatchWorker({ repository, context, now }),
    guest = new ControlledGuestOutbox(context.d1, { now }),
  }) {
    Object.assign(this, { context, now, repository, book, guest });
    this.timer = null;
    this.inFlight = null;
    this.stopping = false;
  }

  get enabled() {
    return this.context.config.emailEnabled === true && typeof this.context.emailService?.send === "function";
  }

  start() {
    if (!this.enabled || this.timer || this.stopping) return false;
    const tick = () => void this.runOnce().then((result) => {
      if (result.processed) log.info("outreach.controlledDispatch.progress", {
        campaign: result.campaign, status: result.status, reconciliationRequired: result.reconciliationRequired === true,
      });
    }).catch((error) => log.warn("outreach.controlledDispatch.failed", { error: safeErrorLog(error) }));
    this.timer = setInterval(tick, CONTROLLED_DISPATCH_INTERVAL_MS);
    this.timer.unref?.();
    tick();
    return true;
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = null;
    await this.inFlight?.catch(() => {});
  }

  async runOnce() {
    if (!this.enabled || this.stopping || this.inFlight) return { skipped: true, reason: "not_running" };
    const current = this.tick();
    this.inFlight = current;
    try { return await current; }
    finally { this.inFlight = null; }
  }

  async tick() {
    const date = this.now();
    const campaign = isAuthorisedOutreachSession(date) ? "guest_article"
      : scheduledLondonOccurrence(date) ? "book_feature" : null;
    if (!campaign) return { processed: false, reason: "outside_authorised_session" };
    const mode = await this.repository.mode();
    if (this.stopping || !isSingleInboxDispatchApproved(mode)) {
      return { processed: false, campaign, reason: "single_inbox_dispatch_not_authorised" };
    }
    // Both downstream workers apply their own time, mode, lease, suppression,
    // QA and atomic D1 admission gates again before touching the transport.
    const result = await (campaign === "guest_article"
      ? this.guest.runOnce(this.context, { singleInboxVersion: mode.version })
      : this.book.runOnce({ singleInboxVersion: mode.version }));
    if (result.processed === true && this.context.config?.outreachIntelligenceLedgerEnabled === true) {
      const outboxId = String(result.outboxId || "");
      if (outboxId) {
        try {
          await this.context.operationsRepository?.recordIntelligenceDecision?.({
            serviceKey: "outreach", sourceRef: stableId("src", "outreach-dispatch", campaign, outboxId), channel: "email",
            intentCode: "outreach_pitch", actionClass: "outreach_send", decisionCode: result.status || "unknown", controlledTest: true,
            at: this.now().toISOString(),
          });
        } catch (error) {
          log.warn("outreach.intelligence_ledger_capture_failed", { code: String(error?.code || "capture_failed").slice(0,80) });
        }
      }
    }
    return { ...result, campaign };
  }
}
