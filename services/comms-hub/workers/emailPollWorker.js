import { randomUUID } from 'node:crypto';
import { safeErrorLog } from '../domain/redaction.js';
import { log } from '../../../logger.js';
import { CommsHubError } from '../errors.js';
import { sha256Hex, stableId } from '../domain/ids.js';
import { businessHoursPolicy, isWithinBusinessHours, nextBusinessOpening, acceptanceOfficeOpen } from '../domain/businessHours.js';

function delay(attempt) {
  return Math.min(3_600_000, 30_000 * (2 ** Math.min(attempt, 7)));
}

function providerStage(error, fallback = null) {
  return error?.providerStage || error?.cause?.providerStage || fallback;
}

function safeCause(error) {
  return error?.cause ? safeErrorLog(error.cause) : null;
}

export class CommsHubEmailPollWorker {
  constructor({ context, accountKey = 'info' }) {
    this.context = context;
    this.account = context.config.emailAccounts?.[accountKey] || {
      key: context.config.oneComEmailAccountKey,
      address: context.config.oneComEmailAddress,
      mailbox: context.config.oneComMailbox,
      enabled: context.config.emailEnabled !== false,
      mailboxRole: 'customer_facing',
      workflowEvaluationEnabled: context.config.emailWorkflowEvaluationEnabled,
    };
    this.mailClient = context.oneComMailAccounts?.[this.account.key] || context.oneComMail;
    this.timer = null;
    this.drainTimer = null;
    this.retryTimer = null;
    this.running = false;
    this.stopping = false;
    this.workerId = `email-${this.account.key}-${randomUUID()}`;
  }

  start() {
    if (!this.context.config.emailPollWorkerEnabled || !this.account.enabled || this.timer || this.stopping) return false;

    const reportUnhandledRunFailure = (event, error) => {
      log.error(event, {
        workerId: this.workerId,
        accountKey: this.account.key,
        mailbox: this.account.mailbox,
        providerStage: providerStage(error),
        error: safeErrorLog(error),
        cause: safeCause(error),
      });
    };

    this.timer = setInterval(
      () => {
        // Always enter runOnce so durable worker freshness continues to advance
        // outside business hours. runOnce applies the business-hours policy and
        // returns a safe skipped result without touching the mailbox.
        void this.runOnce().catch((error) => reportUnhandledRunFailure('commsHub.emailPoll.tickFailed', error));
      },
      this.context.config.emailPollMs
    );
    this.timer.unref?.();

    log.info('commsHub.emailPoll.started', {
      workerId: this.workerId,
      accountKey: this.account.key,
      mailbox: this.account.mailbox,
      managedAddress: this.account.address,
      pollMs: this.context.config.emailPollMs,
      leaseMs: this.context.config.emailPollLeaseMs,
      batchSize: this.context.config.emailPollBatchSize,
      historicalBackfillEnabled: this.context.config.emailHistoricalBackfillEnabled,
    });

    // Never allow the boot-time IMAP attempt to become an unhandled rejection.
    // runOnce() intentionally rethrows after recording/quarantining a failure.
    void this.runOnce().catch((error) => reportUnhandledRunFailure('commsHub.emailPoll.initialRunFailed', error));
    return true;
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (this.drainTimer) clearTimeout(this.drainTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.timer = null;
    this.drainTimer = null;
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 25));
    log.info('commsHub.emailPoll.stopped', { workerId: this.workerId });
  }

  scheduleRetry(waitMs) {
    if (!this.timer || this.stopping || this.retryTimer) return false;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.runOnce().catch((error) => log.error('commsHub.emailPoll.retryFailed', {
        workerId: this.workerId, accountKey: this.account.key, mailbox: this.account.mailbox,
        error: safeErrorLog(error),
      }));
    }, Math.max(1_000, waitMs));
    this.retryTimer.unref?.();
    return true;
  }

  async replay(sourceId) {
    const accountKey = this.account.key;
    const mailbox = this.account.mailbox;
    if (sourceId !== `${accountKey}:${mailbox}`) {
      throw new CommsHubError(409, 'email_poll_replay_target_invalid', 'Email poll replay target does not match the configured mailbox.');
    }
    const result = await this.runOnce({ force: true, lookbackUids: Number(this.context.config.emailManualRecoveryUidLookback || 100) });
    if (result.skipped) throw new CommsHubError(409, 'email_poll_replay_not_run', 'Email poll replay could not be started.');
    return result;
  }

  async quarantineUnprocessableMessage({ accountKey, mailbox, uidValidity, message, errorCode }) {
    if (!Buffer.isBuffer(message.raw) || !message.raw.length || !this.context.privateR2?.putBuffer || !this.context.quarantineService?.quarantine) {
      throw new CommsHubError(503, 'email_poll_evidence_unavailable', 'Private evidence storage is required to quarantine unreadable email.', {
        failureClass: 'temporary',
      });
    }
    const digest = sha256Hex(message.raw);
    // Content identity, not UID, deduplicates receipts when IMAP renumbers the
    // same untouched message. Nothing from the raw message enters D1 or logs.
    const sourceId = stableId('eml', accountKey, mailbox, digest);
    const payloadReference = `quarantine/email/${sourceId}.eml`;
    const stored = await this.context.privateR2.putBuffer(payloadReference, message.raw, 'application/octet-stream', { sha256: digest });
    if (stored?.key !== payloadReference) {
      throw new CommsHubError(503, 'email_poll_evidence_unconfirmed', 'Private raw evidence storage was not confirmed.', { failureClass: 'temporary' });
    }
    const prior = await this.context.operationsRepository.getQuarantineItem?.(stableId('qua', 'email_poll_message', sourceId));
    // An operator may already have resolved this exact item. Preserve the
    // original durable decision if mailbox recovery sees these bytes again.
    if (prior?.payload_reference === payloadReference && prior.metadata?.sha256 === digest) return;
    const receipt = await this.context.quarantineService.quarantine({
      sourceType: 'email_poll_message',
      sourceId,
      failureClass: 'permanent',
      payloadReference,
      errorCode,
      errorMessage: 'Email cannot be safely processed and was preserved privately.',
      attempts: 1,
      metadata: { accountKey, mailbox, uid: message.uid, uidValidity, sha256: digest },
    });
    if (!receipt?.id) {
      throw new CommsHubError(503, 'email_poll_quarantine_unconfirmed', 'The individual email quarantine was not confirmed.', { failureClass: 'temporary' });
    }
  }

  async runOnce({ limit, force = false, manual = false, lookbackUids = 0, now: nowValue = new Date() } = {}) {
    if (this.running || this.stopping) {
      const reason = this.stopping ? 'stopping' : 'already_running';
      log.info('commsHub.emailPoll.skipped', { workerId: this.workerId, reason });
      return { skipped: true, reason };
    }

    const now = nowValue instanceof Date ? nowValue : new Date(nowValue);
    const requestedLookbackUids = Number(lookbackUids || 0);
    if (!Number.isInteger(requestedLookbackUids) || requestedLookbackUids < 0 || requestedLookbackUids > 100) {
      throw new CommsHubError(400, 'email_poll_lookback_invalid', 'Email recovery lookback must be an integer between 0 and 100.');
    }
    if (requestedLookbackUids > 0 && !force) {
      throw new CommsHubError(400, 'email_poll_lookback_requires_force', 'Email recovery lookback requires an explicit forced poll.');
    }
    const mailbox = this.account.mailbox;
    const accountKey = this.account.key;
    const policy = businessHoursPolicy(this.context.config);

    if (!force && !acceptanceOfficeOpen(now) && !isWithinBusinessHours(now, policy)) {
      const nextAttemptAt = nextBusinessOpening(now, policy).toISOString();
      log.info('commsHub.emailPoll.skipped', {
        workerId: this.workerId,
        accountKey,
        mailbox,
        reason: 'outside_business_hours',
        nextAttemptAt,
        businessTimeZone: policy.timeZone,
        businessStartHour: policy.startHour,
        businessEndHour: policy.endHour,
      });
      return { skipped: true, reason: 'outside_business_hours', nextAttemptAt };
    }

    this.running = true;
    let state;
    let stage = 'claim_state';

    log.info('commsHub.emailPoll.attempt', {
      workerId: this.workerId,
      accountKey,
      mailbox,
      force,
      manual,
      requestedLimit: limit || null,
      requestedLookbackUids,
    });

    try {
      // Forced/manual polling may run before the due time, but never clears an
      // existing lease. Claim and due-time bypass happen in the same D1 write.
      stage = 'claim_state';
      state = await this.context.operationsRepository.claimEmailPollState({
        accountKey,
        mailbox,
        workerId: this.workerId,
        now: now.toISOString(),
        leaseExpiresAt: new Date(now.getTime() + this.context.config.emailPollLeaseMs).toISOString(),
        allowEarly: manual || force,
      });

      if (!state) {
        const current = typeof this.context.operationsRepository.getEmailPollState === 'function'
          ? await this.context.operationsRepository.getEmailPollState({ accountKey, mailbox }).catch(() => null)
          : null;
        log.info('commsHub.emailPoll.skipped', {
          workerId: this.workerId,
          accountKey,
          mailbox,
          reason: 'not_due',
          manual,
          nextAttemptAt: current?.next_attempt_at || null,
          leaseExpiresAt: current?.lease_expires_at || null,
          leased: Boolean(current?.lease_owner),
          attempts: Number(current?.attempts || 0),
          lastUid: Number(current?.last_uid || 0),
          uidValidity: Number(current?.uid_validity || 0) || null,
          lastSuccessAt: current?.last_success_at || null,
          failureClass: current?.failure_class || null,
        });
        return { skipped: true, reason: 'not_due' };
      }

      log.info('commsHub.emailPoll.claimed', {
        workerId: this.workerId,
        accountKey,
        mailbox,
        attempts: Number(state.attempts || 0),
        lastUid: Number(state.last_uid || 0),
        uidValidity: Number(state.uid_validity || 0) || null,
        leaseExpiresAt: state.lease_expires_at || null,
      });

      // Inspect mailbox metadata before fetching any body. Startup and reset
      // use the same bounded recent-message recovery before committing a cursor.
      stage = 'mailbox_cursor';
      log.info('commsHub.emailPoll.imapCursor.start', { workerId: this.workerId, accountKey, mailbox });
      const cursor = await this.mailClient.getMailboxCursor({ mailbox });
      log.info('commsHub.emailPoll.imapCursor.complete', {
        workerId: this.workerId,
        accountKey,
        mailbox,
        highestUid: Number(cursor.highestUid || 0),
        uidNext: Number(cursor.uidNext || 0) || null,
        cursorSource: cursor.cursorSource || null,
        uidValidity: Number(cursor.uidValidity || 0) || null,
      });

      const lastUid = Number(state.last_uid || 0);
      const highestUid = Number(cursor.highestUid);
      if (!Number.isSafeInteger(highestUid) || highestUid < 0) {
        throw new CommsHubError(503, 'email_poll_invalid_mailbox_cursor', 'Mailbox returned an invalid UID cursor.', { failureClass: 'temporary' });
      }
      const previousUidValidity = Number(state.uid_validity || 0) || null;
      const cursorUidValidity = Number(cursor.uidValidity || 0) || null;
      const uidValidityChanged = Boolean(previousUidValidity && cursorUidValidity && previousUidValidity !== cursorUidValidity);
      const mailboxReset = lastUid > highestUid;

      const startupRecovery = !lastUid && !this.context.config.emailHistoricalBackfillEnabled;
      const resetRecovery = uidValidityChanged ? 'uidvalidity_recovery' : mailboxReset ? 'mailbox_reset_recovery' : null;
      const windowRecovery = startupRecovery || Boolean(resetRecovery);
      const recoveryLookbackUids = requestedLookbackUids || (windowRecovery ? Number(this.context.config.emailStartupRecoveryUidLookback || 25) : 0);
      const fetchAfterUid = recoveryLookbackUids
        ? Math.max(0, (windowRecovery ? highestUid : lastUid) - recoveryLookbackUids)
        : lastUid;
      const startupRecoveryCutoffMs = windowRecovery
        ? now.getTime() - Number(this.context.config.emailStartupRecoveryMaxAgeDays || 14) * 86_400_000
        : null;

      stage = 'fetch_messages';
      const requestedBatchLimit = Number(limit || this.context.config.emailPollBatchSize) || 1;
      const batchLimit = Math.min(Math.max(requestedBatchLimit, recoveryLookbackUids || 1, 1), 100);
      log.info('commsHub.emailPoll.fetch.start', {
        workerId: this.workerId,
        accountKey,
        mailbox,
        afterUid: fetchAfterUid,
        lastUid,
        limit: batchLimit,
        startupRecovery,
        resetRecovery,
        recoveryLookbackUids,
        startupRecoveryMaxAgeDays: windowRecovery ? this.context.config.emailStartupRecoveryMaxAgeDays : null,
        mode: 'bounded_one_message_at_a_time',
      });

      // Keep IMAP/message memory bounded. A full RFC822 message can contain large
      // base64 attachments; retaining 25 raw messages plus parsed buffers can
      // exhaust a small Koyeb instance and starve the HTTP health endpoint.
      // Fetch and persist exactly one message at a time, then release its raw
      // buffer before moving to the next UID.
      const results = [];
      let workingUid = fetchAfterUid;
      let observedUidValidity = cursorUidValidity;
      let handledCount = 0;
      let confirmedAbsentCount = 0;
      let quarantinedCount = 0;
      for (let index = 0; index < batchLimit; index += 1) {
        stage = 'fetch_message';
        const fetched = await this.mailClient.fetchMessages({
          mailbox,
          afterUid: workingUid,
          limit: 1,
          includeRaw: true,
        });
        const fetchedUidValidity = Number(fetched.uidValidity || 0) || null;
        if (observedUidValidity && fetchedUidValidity && fetchedUidValidity !== observedUidValidity) {
          throw new CommsHubError(503, 'email_poll_generation_changed_during_fetch', 'Mailbox UID generation changed during polling.', { failureClass: 'temporary' });
        }
        observedUidValidity = fetchedUidValidity || observedUidValidity;
        if (fetched.unavailableBodyUid != null) {
          throw new CommsHubError(503, 'email_poll_message_body_unavailable',
            'Mailbox reported an email but did not return its body or confirm its absence.', { failureClass: 'temporary' });
        }
        if (fetched.confirmedAbsentUid != null) {
          if (!fetchedUidValidity || !Number.isSafeInteger(fetched.confirmedAbsentUid)
              || fetched.confirmedAbsentUid <= workingUid || fetched.messages.length) {
            throw new CommsHubError(503, 'email_poll_absent_uid_invalid',
              'Mailbox returned invalid evidence of an absent message UID.', { failureClass: 'temporary' });
          }
          workingUid = fetched.confirmedAbsentUid;
          confirmedAbsentCount += 1;
          log.info('commsHub.emailPoll.messageConfirmedAbsent', { workerId: this.workerId, accountKey, mailbox, uid: workingUid });
          continue;
        }
        if (!fetched.messages.length) break;

        const message = fetched.messages[0];
        const messageUid = Number(message.uid);
        if (!Number.isSafeInteger(messageUid) || messageUid <= workingUid) {
          throw new CommsHubError(503, 'email_poll_message_uid_invalid', 'Mailbox returned a non-advancing message UID.', { failureClass: 'temporary' });
        }
        handledCount += 1;
        log.info('commsHub.emailPoll.messageFetched', {
          workerId: this.workerId,
          accountKey,
          mailbox,
          uid: message.uid,
          index: index + 1,
          limit: batchLimit,
        });

        workingUid = messageUid;
        if (windowRecovery && startupRecoveryCutoffMs) {
          const receivedAtMs = Date.parse(message.parsed?.receivedAt || '');
          if (Number.isFinite(receivedAtMs) && receivedAtMs < startupRecoveryCutoffMs) {
            log.info('commsHub.emailPoll.startupRecoverySkippedOldMessage', {
              workerId: this.workerId,
              accountKey,
              mailbox,
              uid: workingUid,
              receivedAt: message.parsed?.receivedAt || null,
            });
            continue;
          }
        }

        stage = 'persist_message';
        let persisted;
        try {
          if (message.parseFailed === true) throw new CommsHubError(422, 'email_message_parse_failed', 'Email content could not be parsed.');
          persisted = await this.context.emailService.persistFetched({
            uid: message.uid,
            parsed: message.parsed,
            mailbox,
            accountKey,
            managedAddress: this.account.address,
            mailboxRole: this.account.mailboxRole,
            automationEnabled: this.account.workflowEvaluationEnabled === true,
          });
        } catch (error) {
          if (!['email_sender_missing', 'email_message_parse_failed'].includes(error?.code)) throw error;
          stage = 'quarantine_message';
          await this.quarantineUnprocessableMessage({ accountKey, mailbox, uidValidity: observedUidValidity, message, errorCode: error.code });
          quarantinedCount += 1;
          log.warn('commsHub.emailPoll.messageQuarantined', { workerId: this.workerId, accountKey, mailbox, uid: workingUid, errorCode: error.code });
          continue;
        }
        results.push(persisted);

        log.info('commsHub.emailPoll.messagePersisted', {
          workerId: this.workerId,
          accountKey,
          mailbox,
          uid: workingUid,
          processed: results.length,
          attachmentCount: persisted.attachments?.length || 0,
        });
      }

      const scannedCount = handledCount + confirmedAbsentCount;
      const completedUid = Math.max(windowRecovery ? highestUid : lastUid, workingUid);
      log.info('commsHub.emailPoll.fetch.complete', {
        workerId: this.workerId,
        accountKey,
        mailbox,
        afterUid: fetchAfterUid,
        fetched: handledCount,
        confirmedAbsentCount,
        quarantinedCount,
        highestUid: completedUid,
        uidValidity: Number(observedUidValidity || 0) || null,
      });

      stage = 'complete_state';
      const receipt = await this.context.operationsRepository.completeEmailPollState({
        accountKey,
        mailbox,
        workerId: this.workerId,
        lastUid: completedUid,
        uidValidity: observedUidValidity,
        // Drain another batch almost immediately when the configured batch was
        // filled; otherwise return to the normal poll cadence.
        nextAttemptAt: new Date(now.getTime() + (scannedCount >= batchLimit ? 1_000 : this.context.config.emailPollMs)).toISOString(),
      });
      if (!receipt) {
        log.warn('commsHub.emailPoll.leaseLost', { workerId: this.workerId, accountKey, mailbox });
        return { skipped: true, reason: 'lease_lost' };
      }

      // A prior mailbox-level poll incident is self-healed once a complete
      // poll has caught up. Message-level quarantines remain untouched.
      if (scannedCount < batchLimit && this.context.quarantineService?.resolve) {
        const quarantineId = stableId('qua', 'email_poll', `${accountKey}:${mailbox}`);
        try {
          const quarantine = await this.context.operationsRepository.getQuarantineItem?.(quarantineId);
          if (quarantine?.status === 'quarantined') {
            await this.context.quarantineService.resolve(quarantineId,
              { actor: 'email-poll-worker', role: 'system' },
              { disposition: 'resolved', reason: `Mailbox polling recovered and caught up through UID ${completedUid}.` });
          }
        } catch (error) {
          log.warn('commsHub.emailPoll.recoveryQuarantineResolutionFailed', {
            workerId: this.workerId,
            accountKey,
            mailbox,
            error: safeErrorLog(error),
          });
        }
      }

      const attachmentCount = results.reduce((total, item) => total + (item.attachments?.length || 0), 0);
      log.info('commsHub.emailPoll.complete', {
        workerId: this.workerId,
        accountKey,
        mailbox,
        managedAddress: this.account.address,
        processed: results.length,
        attachmentCount,
        previousUid: lastUid,
        quarantinedCount,
        highestUid: completedUid,
      });
      if (results.length) {
        log.info('commsHub.emailPoll.processed', {
          workerId: this.workerId,
          accountKey,
          mailbox,
          managedAddress: this.account.address,
          processed: results.length,
          attachmentCount,
        });
      }
      if (scannedCount >= batchLimit && this.timer && !this.stopping && !this.drainTimer) {
        this.drainTimer = setTimeout(() => {
          this.drainTimer = null;
          void this.runOnce().catch((error) => log.error('commsHub.emailPoll.drainFailed', {
            workerId: this.workerId,
            accountKey,
            mailbox,
            error: safeErrorLog(error),
          }));
        }, 1_100);
        this.drainTimer.unref?.();
      }
      return { processed: results.length, quarantinedCount, highestUid: completedUid, results, startupRecovery, resetRecovery, recoveryLookbackUids };
    } catch (error) {
      const failure = safeErrorLog(error);
      const failedStage = providerStage(error, stage);
      log.error('commsHub.emailPoll.failed', {
        workerId: this.workerId,
        accountKey,
        mailbox,
        stage: failedStage,
        attempts: Number(state?.attempts || 0),
        error: failure,
        cause: safeCause(error),
      });
      const retryDelay = delay(Number(state?.attempts || 1));
      if (state) {
        await this.context.operationsRepository.failEmailPollState({
          accountKey,
          mailbox,
          workerId: this.workerId,
          failureClass: error.failureClass || 'temporary',
          error: failure.message,
          nextAttemptAt: new Date(Date.now() + retryDelay).toISOString(),
        }).catch(() => null);
      }
      await this.context.quarantineService.quarantine({
        sourceType: 'email_poll',
        sourceId: `${accountKey}:${mailbox}`,
        failureClass: error.failureClass || 'temporary',
        errorCode: error.code || 'email_poll_failed',
        errorMessage: failure.message,
        attempts: Number(state?.attempts || 1),
        metadata: { accountKey, mailbox, stage: failedStage },
      }).catch(() => null);
      if ((error.failureClass || 'temporary') === 'temporary') this.scheduleRetry(retryDelay + 1_000);
      throw error;
    } finally {
      this.running = false;
    }
  }
}

export default CommsHubEmailPollWorker;
