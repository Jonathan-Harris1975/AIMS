import { readOutreachQualificationShadow } from "../../outreach/intelligence/qualificationShadow.js";
import { readOutreachReplyAttribution } from "../../outreach/intelligence/replyAttribution.js";
import { readOutreachDeliveryEvidence } from "../../outreach/intelligence/deliveryEvidence.js";
import { readChatHandoffObservations } from "../intelligence/chatHandoffObservations.js";
import { readHumanTouchEvidence, recordVerifiedOwnerAction } from "../intelligence/humanTouchEvidence.js";
import { readFaqCandidates } from "../intelligence/faqCandidates.js";
import { readShadowPlaybooks, recordShadowPlaybookReview } from "../intelligence/shadowPlaybooks.js";
import { readDecisionExplanation } from "../intelligence/decisionExplanation.js";
import { readCompetenceControl, validCompetenceCell } from "../intelligence/competenceControl.js";
import express from "express";
import { BREAKER_CHANNELS } from "../intelligence/autonomyCircuitBreaker.js";
import { ADJUDICATED_OUTCOMES } from "../intelligence/operatorAdjudication.js";
import { readContentGapBrief } from "../intelligence/contentGapBrief.js";
import { log } from "../../../logger.js";
import { buildCapabilityRegistry, buildIntelligenceState, calculateCompetenceCells } from "../../shared/intelligence/selfModel.js";
import { recordProviderOutcome } from "../../shared/utils/operationalExcellence.js";
import { getProviderDiagnosticsForRoute } from "../../shared/utils/ai-service.js";
import { booleanValue, effectiveChatEnabled, getCommsHubReadiness, loadCommsHubConfig, SOCIAL_CHANNEL_CAPABILITIES } from "../config.js";
import { newCorrelationId, stableId } from "../domain/ids.js";
import { isAutomationExcludedEmailAccountKey } from "../domain/automationScope.js";
import { normalisePriorityOverride } from "../domain/ai.js";
import { attachCommsIdentity, requireCommsPermission, canReadOwnerSystemNotifications } from "../domain/rbac.js";
import { readJotformWebhookEnvelope, resolveJotformWebhook } from "../domain/webhook.js";
import { readZernioWebhookEnvelope, zernioWebhookEventsForFamily } from "../domain/zernioWebhook.js";
import { safeErrorLog } from "../domain/redaction.js";
import { CommsHubError, toCommsHubError } from "../errors.js";
import {
  getCommsHubContext,
  getCommsHubRuntimeReadiness,
  kickCommsHubArchiveDrain,
  kickCommsHubSocialPoll,
} from "../runtime.js";
import { ingestJotformAttachments, processJotformIntake } from "../intakeService.js";
import { executeSocialAction, requestSocialActionApproval } from "../socialActionsService.js";
import { decideApproval } from "../approvalService.js";
import { sendReplyDraft } from "../replyDraftService.js";
import { getFirstPartyBookCatalogueStatus } from "../smartContextService.js";
import { processZernioWebhook, reconcileEnabledZernioWebhooks, reconcileZernioWebhook, withZernioAcceptanceDeadline } from "../socialService.js";
import { processNewsletterJotformSignup } from "../../newsletter/jotformIntake.js";

function publicError(error) {
  const normalised = toCommsHubError(error, {
    statusCode: 500,
    code: "comms_hub_internal_error",
    publicMessage: "Comms Hub could not process the request.",
  });
  return {
    statusCode: normalised.statusCode >= 400 && normalised.statusCode <= 599 ? normalised.statusCode : 500,
    body: {
      ok: false,
      error: normalised.code,
      message: normalised.publicMessage || (normalised.statusCode < 500 ? normalised.message : "Comms Hub could not process the request."),
    },
    normalised,
  };
}

function validConversationId(value) {
  const candidate = String(value || "").trim();
  return /^cnv_[0-9a-hjkmnp-tv-z]{26}$/.test(candidate) ? candidate : "";
}

function authenticatedActor(req) {
  return String(
    req?.commsIdentity?.actor
      || req?.user?.email
      || req?.user?.id
      || req?.aimsAuth?.subject
      || req?.aimsAuth?.strategy
      || "authenticated-aims-user"
  ).trim().slice(0, 200);
}

function boundedId(value, prefix) {
  const candidate = String(value || "").trim();
  const pattern = new RegExp(`^${prefix}_[0-9a-hjkmnp-tv-z]{26}$`);
  return pattern.test(candidate) ? candidate : "";
}

function requireReady(runtimeReadinessProvider) {
  const runtime = runtimeReadinessProvider();
  if (!runtime.ready) {
    throw new CommsHubError(503, "comms_hub_not_ready", `Comms Hub runtime is not ready: ${runtime.status || "unknown"}.`, {
      retryable: true,
      failureClass: "temporary",
      publicMessage: "Comms Hub is not ready.",
    });
  }
  return runtime;
}

async function readIntelligenceSelfModel(active, { from, to }) {
  const enabled = active.config?.intelligenceLedgerEnabled === true;
  const competence = enabled
    ? await active.operationsRepository.intelligenceCompetenceRows({ from, to })
    : { rows: [], total: 0, truncated: false };
  const competenceCells = calculateCompetenceCells(competence.rows, { truncated: competence.truncated });
  const configuredChannels = [];
  if (active.config?.chatEnabled === true) configuredChannels.push("chat");
  if (active.config?.emailEnabled === true) configuredChannels.push("email");
  if (active.config?.formOrchestrationEnabled === true) configuredChannels.push("form");
  if (active.config?.outreachEnabled === true) configuredChannels.push("outreach");
  for (const [channel, capability] of Object.entries(SOCIAL_CHANNEL_CAPABILITIES)) {
    if (active.config?.zernioFamilies?.[capability.family]?.enabled === true) configuredChannels.push(channel);
  }
  const providerCapabilities = Object.fromEntries(Object.entries(SOCIAL_CHANNEL_CAPABILITIES)
    .map(([channel, capability]) => [channel, { family: capability.family }]));
  const capabilities = buildCapabilityRegistry({
    enabledChannels: configuredChannels,
    providerCapabilities,
  });
  let workerHealth = null;
  try { workerHealth = await active.workerHeartbeatService?.getHealth?.() || null; } catch { workerHealth = null; }
  return buildIntelligenceState({
    capabilities,
    competenceCells,
    workers: workerHealth ? { available: true, overall: workerHealth.overall, workers: workerHealth.workers } : { available: false },
    attribution: enabled ? {
      available: true, period: { from, to }, measuredRows: competence.rows.length,
      decisionsInWindow: competence.total, truncated: competence.truncated,
    } : { available: false, status: "disabled" },
    generatedAt: to,
  });
}

export function createCommsHubRouter({
  contextProvider = getCommsHubContext,
  kickArchive = kickCommsHubArchiveDrain,
  kickSocialPoll = kickCommsHubSocialPoll,
  runtimeReadinessProvider = getCommsHubRuntimeReadiness,
} = {}) {
  const router = express.Router();

  router.get("/health", (_req, res) => {
    const configuration = getCommsHubReadiness();
    const runtime = runtimeReadinessProvider();
    const ready = configuration.enabled && configuration.ready && runtime.ready;
    const aiEnabled = booleanValue(process.env.COMMS_HUB_AI_ENABLED, false);
    return res.status(ready ? 200 : 503).json({
      ok: ready,
      service: "comms-hub",
      configuration: {
        enabled: configuration.enabled,
        status: configuration.status,
        forms: configuration.forms,
        zernio: Object.fromEntries(Object.entries(configuration.zernio).map(([family, state]) => [family, {
          enabled: state.enabled,
          status: state.status,
          platforms: state.platforms,
        }])),
      },
      runtime: {
        status: runtime.status,
        ready: runtime.ready,
        stage: runtime.stage || null,
        detail: runtime.detail,
        warnings: runtime.warnings || [],
        components: runtime.components || null,
        workers: runtime.workers || null,
      },
      channels: {
        jotform: ["contact", "case_study", "podcast_enquiry"],
        zernio: {
          meta: ["facebook", "instagram"],
          video: ["youtube"],
        },
        emailHost: "one.com",
      },
      capabilities: {
        ai: configuration.enabled && aiEnabled,
        approvals: aiEnabled && booleanValue(process.env.COMMS_HUB_APPROVALS_ENFORCED, true),
        backups: booleanValue(process.env.COMMS_HUB_BACKUP_ENABLED, false),
        formAttachments: Boolean(
          process.env.R2_BUCKET_COMMS_HUB_PRIVATE
          && process.env.COMMS_HUB_ATTACHMENT_SCANNER_URL
          && process.env.COMMS_HUB_ATTACHMENT_SCANNER_TOKEN
        ),
        email: booleanValue(process.env.COMMS_HUB_EMAIL_ENABLED, false),
        emailCleanup: configuration.channels.emailCleanup,
        emailArchive: configuration.channels.emailArchive,
        chat: effectiveChatEnabled(process.env),
        smartResponse: aiEnabled && booleanValue(process.env.COMMS_HUB_SMART_RESPONSE_ENABLED, true),
        formOrchestration: booleanValue(process.env.COMMS_HUB_FORM_ORCHESTRATION_ENABLED, true),
        formSmartProcessing: aiEnabled && booleanValue(process.env.COMMS_HUB_FORM_SMART_PROCESSING_ENABLED, true),
        contentAutomation: booleanValue(process.env.COMMS_HUB_CONTENT_AUTOMATION_ENABLED, false),
        contentAutomationLanes: {
          blog: booleanValue(process.env.COMMS_HUB_CONTENT_AUTOMATION_BLOG_ENABLED, true),
          social: booleanValue(process.env.COMMS_HUB_CONTENT_AUTOMATION_SOCIAL_ENABLED, true),
          podcast: booleanValue(process.env.COMMS_HUB_CONTENT_AUTOMATION_PODCAST_ENABLED, true),
        },
        formAutoSend: aiEnabled && booleanValue(process.env.COMMS_HUB_FORM_AUTO_SEND_ENABLED, false),
        autonomousReplies: aiEnabled && booleanValue(process.env.COMMS_HUB_AUTONOMOUS_REPLIES_ENABLED, aiEnabled),
        delayedActions: booleanValue(process.env.COMMS_HUB_DELAYED_ACTION_WORKER_ENABLED, true),
        retention: booleanValue(process.env.COMMS_HUB_RETENTION_WORKER_ENABLED, false),
        housekeeping: booleanValue(process.env.COMMS_HUB_HOUSEKEEPING_ENABLED, true),
        monthEndArchive: booleanValue(process.env.COMMS_HUB_MONTH_END_ARCHIVE_ENABLED, true),
        credentialVault: booleanValue(process.env.COMMS_HUB_CREDENTIAL_VAULT_ENABLED, false),
      },
    });
  });

  router.post("/intake/jotform", async (req, res) => {
    const startedAt = Date.now();
    const correlationId = String(req.id || req.get?.("x-request-id") || newCorrelationId());
    let identifiers = null;
    try {
      const config = loadCommsHubConfig(process.env, { requireEnabled: true });
      requireReady(runtimeReadinessProvider);
      const envelope = await readJotformWebhookEnvelope(req, config.maxWebhookBytes);
      const active = contextProvider();
      identifiers = resolveJotformWebhook(envelope);
      if (identifiers.route.key === "newsletter_signup") {
        const newsletterResult = await processNewsletterJotformSignup({ identifiers, context: active });
        recordProviderOutcome({
          routeKey: "comms-hub:jotform-newsletter-intake", provider: "jotform", ok: true,
          durationMs: Date.now() - startedAt, status: newsletterResult.status,
        });
        log.info("newsletter.jotform.accepted", { correlationId, formId: identifiers.formId, duplicate: newsletterResult.duplicate, status: newsletterResult.status });
        return res.status(newsletterResult.duplicate ? 200 : 202).json({ ok: true, accepted: true, duplicate: newsletterResult.duplicate, status: newsletterResult.status, correlationId });
      }
      const processed = await processJotformIntake({ envelope, correlationId, context: active });
      identifiers = processed.identifiers;
      const intake = processed.intake;
      const result = processed.persistence;
      kickArchive();

      if (!result.duplicate) {
        queueMicrotask(() => {
          void (async () => {
            if (processed.intake.attachments.length) {
              const attachmentResult = await ingestJotformAttachments({
                intake: processed.intake,
                context: active,
                logger: log,
              });
              log.info("commsHub.formAttachments.complete", {
                correlationId,
                conversationId: processed.intake.conversationId,
                requested: attachmentResult.requested,
                stored: attachmentResult.stored,
                failed: attachmentResult.failed,
              });
            }
            if (active.config.formSmartProcessingEnabled && active.formProcessingService) {
              const formResult = await active.formProcessingService.processConversation(processed.intake.conversationId);
              log.info("commsHub.formProcessing.complete", {
                correlationId,
                conversationId: processed.intake.conversationId,
                processed: Boolean(formResult?.processed),
                sent: Boolean(formResult?.sent),
                status: formResult?.status || null,
              });
            }
          })().catch((error) => {
            log.error("commsHub.formProcessing.backgroundFailed", {
              correlationId,
              conversationId: processed.intake.conversationId,
              error: safeErrorLog(error),
            });
          });
        });
      }

      recordProviderOutcome({
        routeKey: "comms-hub:jotform-intake",
        provider: "jotform",
        ok: true,
        durationMs: Date.now() - startedAt,
        status: result.duplicate ? "duplicate" : "accepted",
      });
      log.info("commsHub.intake.accepted", {
        correlationId,
        eventId: intake.eventId,
        conversationId: intake.conversationId,
        workflow: intake.route.workflow,
        duplicate: result.duplicate,
        attachmentCount: intake.attachments.length,
        acknowledgementProvider: processed.acknowledgement.provider,
        aimsAutoresponse: processed.acknowledgement.sentByAims,
      });
      return res.status(result.duplicate ? 200 : 202).json({
        ok: true,
        accepted: true,
        duplicate: result.duplicate,
        correlationId,
      });
    } catch (error) {
      const output = publicError(error);
      recordProviderOutcome({
        routeKey: "comms-hub:jotform-intake",
        provider: "jotform",
        ok: false,
        durationMs: Date.now() - startedAt,
        status: output.normalised.code,
      });
      log[output.statusCode >= 500 ? "error" : "warn"]("commsHub.intake.rejected", {
        correlationId,
        formId: identifiers?.formId || null,
        submissionIdHashPresent: Boolean(identifiers?.submissionId),
        error: safeErrorLog(output.normalised),
      });
      return res.status(output.statusCode).json({ ...output.body, correlationId });
    }
  });

  router.post("/intake/zernio/:family", async (req, res) => {
    const startedAt = Date.now();
    const family = String(req.params.family || "").trim().toLowerCase();
    const correlationId = String(req.id || req.get?.("x-request-id") || newCorrelationId());
    try {
      const config = loadCommsHubConfig(process.env, { requireEnabled: true });
      requireReady(runtimeReadinessProvider);
      const familyConfig = config.zernioFamilies?.[family];
      if (!familyConfig?.enabled) {
        throw new CommsHubError(404, "zernio_family_disabled", "Zernio webhook family is not enabled.", {
          publicMessage: "Webhook endpoint not found.",
        });
      }
      const envelope = readZernioWebhookEnvelope(req, {
        family,
        secret: familyConfig.webhookSecret,
        maxBytes: config.maxWebhookBytes,
      });
      const result = await withZernioAcceptanceDeadline(
        processZernioWebhook({ envelope, correlationId, context: contextProvider() }),
        config.zernioAckTimeoutMs
      );
      recordProviderOutcome({
        routeKey: `comms-hub:zernio-${family}-intake`,
        provider: `zernio-${family}`,
        ok: true,
        durationMs: Date.now() - startedAt,
        status: result.test ? "test" : result.duplicate ? "duplicate" : "accepted",
      });
      log.info("commsHub.socialIntake.accepted", {
        correlationId,
        family,
        platform: envelope.platform,
        eventType: envelope.eventType,
        duplicate: result.duplicate,
        test: result.test,
      });
      return res.status(result.test || result.duplicate ? 200 : 202).json({
        ok: true,
        accepted: true,
        duplicate: result.duplicate,
        test: result.test,
        correlationId,
      });
    } catch (error) {
      const output = publicError(error);
      recordProviderOutcome({
        routeKey: `comms-hub:zernio-${family || "unknown"}-intake`,
        provider: `zernio-${family || "unknown"}`,
        ok: false,
        durationMs: Date.now() - startedAt,
        status: output.normalised.code,
      });
      log[output.statusCode >= 500 ? "error" : "warn"]("commsHub.socialIntake.rejected", {
        correlationId,
        family: family || null,
        error: safeErrorLog(output.normalised),
      });
      return res.status(output.statusCode).json({ ...output.body, correlationId });
    }
  });

  router.post("/intake/chat", async (req, res) => {
    const correlationId = String(req.id || req.get?.("x-request-id") || newCorrelationId());
    try {
      requireReady(runtimeReadinessProvider);
      const active = contextProvider();
      if (!active.config.chatEnabled) throw new CommsHubError(503, "chat_channel_disabled", "Website chat channel is disabled.", { retryable: true, failureClass: "temporary",
         publicMessage: "Website chat is temporarily unavailable." });
      const result = await active.chatService.acceptWebhook(req);
      return res.status(result.duplicate ? 200 : 202).json({ ok: true, accepted: true, duplicate: result.duplicate, messageId: result.messageId, takeoverRequested:
         result.takeoverRequested, correlationId });
    } catch (error) {
      const output = publicError(error);
      return res.status(output.statusCode).json({ ...output.body, correlationId });
    }
  });

  router.post("/intake/chat/sync", async (req, res) => {
    const correlationId = String(req.id || req.get?.("x-request-id") || newCorrelationId());
    try {
      requireReady(runtimeReadinessProvider);
      const active = contextProvider();
      if (!active.config.chatEnabled) throw new CommsHubError(503, "chat_channel_disabled", "Website chat channel is disabled.", { retryable: true, failureClass: "temporary",
         publicMessage: "Website chat is temporarily unavailable." });
      const result = await active.chatService.syncWebhook(req);
      res.set("cache-control", "no-store");
      return res.json({ ok: true, ...result, correlationId });
    } catch (error) {
      const output = publicError(error);
      return res.status(output.statusCode).json({ ...output.body, correlationId });
    }
  });

  router.use(attachCommsIdentity(() => contextProvider().config));
  router.use((req, res, next) => {
    const startedAt = Date.now();
    res.once("finish", () => {
      const path = String(req.route?.path || req.path || "").slice(0, 500);
      const conversationId = validConversationId(req.params?.conversationId) || null;
      void contextProvider().auditService.record({
        actor: req.commsIdentity.actor,
        role: req.commsIdentity.role,
        action: req.method === "GET" || req.method === "HEAD" ? "api_read" : "api_mutation",
        objectType: "api_route",
        objectId: `${req.method}:${path}`,
        conversationId,
        requestId: req.id || null,
        outcome: res.statusCode >= 400 ? "failed" : "success",
        details: { statusCode: res.statusCode, durationMs: Date.now() - startedAt },
      }).catch((error) => log.error("commsHub.audit.routeFailed", { error: safeErrorLog(error), path }));
    });
    next();
  });
  const permit = (permission) => (req, _res, next) => {
    try { requireCommsPermission(req, contextProvider().config, permission); next(); } catch (error) { next(error); }
  };

  router.get("/diagnostics", permit("read_queue"), async (_req, res, next) => {
    try {
      const active = contextProvider();
      const [schema, archive, social, activeRetentionPolicies] = await Promise.all([
        active.repository.schemaStatus(),
        active.repository.getArchiveCounts(),
        active.repository.getSocialStatus(),
        active.housekeepingRepository.activeRetentionPolicyCount(),
      ]);
      return res.status(schema.available ? 200 : 503).json({
        ok: schema.available,
        service: "comms-hub",
        schema,
        archive,
        social,
        retention: {
          activePolicies: activeRetentionPolicies,
          healthy: activeRetentionPolicies > 0,
        },
        configuration: {
          forms: 3,
          r2Bucket: active.config.r2BucketName,
          archiveWorkerEnabled: active.config.archiveWorkerEnabled,
          monthEndArchiveEnabled: active.config.monthEndArchiveEnabled,
          socialPollWorkerEnabled: active.config.socialPollWorkerEnabled,
          d1Transport: active.config.d1ProxyUrl ? "worker-data-plane" : "cloudflare-rest",
          zernio: Object.fromEntries(Object.entries(active.config.zernioFamilies).map(([family, value]) => [family, {
            enabled: value.enabled,
            platforms: value.platforms,
          }])),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/conversations/:conversationId", permit("read_conversation"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) {
        throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.", {
          publicMessage: "Conversation ID is invalid.",
        });
      }
      const conversation = await contextProvider().repository.getConversation(conversationId);
      if (!conversation) return res.status(404).json({ ok: false, error: "conversation_not_found" });
      return res.status(200).json({ ok: true, service: "comms-hub", conversation });
    } catch (error) {
      next(error);
    }
  });

  router.get("/social/conversations", permit("read_queue"), async (req, res, next) => {
    try {
      const platform = String(req.query.platform || "").trim().toLowerCase();
      if (platform && !["facebook", "instagram", "youtube"].includes(platform)) {
        throw new CommsHubError(400, "social_platform_invalid", "Social platform filter is invalid.");
      }
      const status = String(req.query.status || "").trim().toLowerCase();
      if (status && !["open", "pending", "closed", "quarantined"].includes(status)) {
        throw new CommsHubError(400, "social_status_invalid", "Conversation status filter is invalid.");
      }
      const conversations = await contextProvider().repository.listSocialConversations({
        platform,
        status,
        before: String(req.query.before || "").trim(),
        limit: Number(req.query.limit || 50),
      });
      return res.status(200).json({ ok: true, service: "comms-hub", conversations });
    } catch (error) {
      next(error);
    }
  });

  router.post("/social/conversations/:conversationId/actions/:action", permit("send_reply"), async (req, res, next) => {
    const startedAt = Date.now();
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const context = contextProvider();
      const result = await executeSocialAction({
        conversationId,
        action: req.params.action,
        body: req.body || {},
        idempotencyKey: req.get("idempotency-key"),
        context,
      });
      if (req.params.action === "reply" && result.duplicate === false) {
        await recordVerifiedOwnerAction(context, req.commsIdentity, { conversationId, action: "manual_reply" });
      }
      recordProviderOutcome({
        routeKey: `comms-hub:social-action:${req.params.action}`,
        provider: "zernio",
        ok: true,
        durationMs: Date.now() - startedAt,
        status: result.duplicate ? "duplicate" : "complete",
      });
      return res.status(200).json({ ok: true, service: "comms-hub", duplicate: result.duplicate, result: result.response });
    } catch (error) {
      recordProviderOutcome({
        routeKey: `comms-hub:social-action:${req.params.action || "unknown"}`,
        provider: "zernio",
        ok: false,
        durationMs: Date.now() - startedAt,
        status: error?.code || "failed",
      });
      next(error);
    }
  });

  router.get("/social/status", permit("read_queue"), async (_req, res, next) => {
    try {
      const active = contextProvider();
      const social = await active.repository.getSocialStatus();
      const monitoring = {
        monitorOnly: active.config.socialMonitorOnly,
        pollWorkerEnabled: active.config.socialPollWorkerEnabled,
        pollMs: active.config.socialPollMs,
        batchSize: active.config.socialPollBatchSize,
        enabledFamilies: active.socialPollWorker.enabledFamilies(),
        families: Object.fromEntries(
          Object.entries(active.config.zernioFamilies).map(([name, family]) => [name, {
            enabled: family.enabled,
            platforms: [...family.platforms],
            webhookPath: `/comms-hub/intake/zernio/${name}`,
            webhookEvents: zernioWebhookEventsForFamily(name).filter((event) => event !== "webhook.test"),
          }])
        ),
        channels: Object.fromEntries(
          Object.entries(SOCIAL_CHANNEL_CAPABILITIES).map(([platform, capabilities]) => [platform, {
            family: capabilities.family,
            enabled: active.config.zernioFamilies?.[capabilities.family]?.enabled === true,
            directMessages: capabilities.directMessages,
            comments: capabilities.comments,
            commentReplies: capabilities.commentReplies,
            privateCommentReplies: capabilities.privateCommentReplies,
            moderation: capabilities.moderation,
            liveChat: capabilities.liveChat,
            pollingResources: [...capabilities.pollingResources],
          }])
        ),
      };
      return res.status(200).json({ ok: true, service: "comms-hub", monitoring, social });
    } catch (error) {
      next(error);
    }
  });

  router.post("/social/poll/drain", permit("manage_workflows"), async (req, res, next) => {
    try {
      const requested = Number(req.body?.limit || 0);
      const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 20) : 5;
      const result = await contextProvider().socialPollWorker.runOnce({ limit });
      return res.status(200).json({ ok: true, service: "comms-hub", ...result });
    } catch (error) {
      next(error);
    }
  });

  router.post("/social/webhooks/reconcile-all", permit("manage_workflows"), async (_req, res, next) => {
    try {
      const result = await reconcileEnabledZernioWebhooks({ context: contextProvider() });
      const kicked = kickSocialPoll();
      return res.status(200).json({ ok: true, service: "comms-hub", kicked, ...result });
    } catch (error) {
      next(error);
    }
  });

  router.post("/social/webhooks/:family/reconcile", permit("manage_workflows"), async (req, res, next) => {
    try {
      const family = String(req.params.family || "").trim().toLowerCase();
      if (!["meta", "video"].includes(family)) throw new CommsHubError(404, "zernio_family_unknown", "Unknown Zernio family.");
      const result = await reconcileZernioWebhook({ family, context: contextProvider() });
      return res.status(200).json({ ok: true, service: "comms-hub", ...result });
    } catch (error) {
      next(error);
    }
  });

  router.post("/social/poll/kick", permit("manage_workflows"), (_req, res) => {
    const kicked = kickSocialPoll();
    return res.status(kicked ? 202 : 409).json({ ok: kicked, service: "comms-hub", kicked });
  });

  router.get("/archive/status", permit("read_queue"), async (_req, res, next) => {
    try {
      const counts = await contextProvider().repository.getArchiveCounts();
      return res.status(200).json({ ok: true, service: "comms-hub", counts });
    } catch (error) {
      next(error);
    }
  });

  router.post("/archive/drain", permit("manage_workflows"), async (req, res, next) => {
    try {
      const requested = Number(req.body?.limit || 0);
      const limit = Number.isInteger(requested) && requested > 0
        ? Math.min(requested, contextProvider().config.archiveBatchSize)
        : contextProvider().config.archiveBatchSize;
      const result = await contextProvider().archiveWorker.runOnce({ limit });
      return res.status(200).json({ ok: true, service: "comms-hub", ...result });
    } catch (error) {
      next(error);
    }
  });


  router.get("/forms/:conversationId/status", permit("read_conversation"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const active = contextProvider();
      const processing = await active.operationsRepository.getFormProcessing(conversationId);
      if (!processing) return res.status(404).json({ ok: false, error: "form_processing_not_found" });
      return res.status(200).json({ ok: true, service: "comms-hub", processing });
    } catch (error) { next(error); }
  });

  router.post("/forms/:conversationId/process", permit("manage_workflows"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const result = await contextProvider().formProcessingService.processConversation(conversationId, { autoSend: req.body?.autoSend === true });
      return res.status(200).json({ ok: true, service: "comms-hub", result });
    } catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/ai/analyse", permit("manage_workflows"), async (req, res, next) => {
    const startedAt = Date.now();
    try {
      requireReady(runtimeReadinessProvider);
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const result = await contextProvider().aiWorkflowService.analyseConversation(conversationId, {
        operation: String(req.body?.operation || "analyse").trim().slice(0, 100),
        scheduleFollowUp: req.body?.scheduleFollowUp !== false,
      });
      recordProviderOutcome({ routeKey: "comms-hub:ai-analyse", provider: "aims-ai-router", ok: true, durationMs: Date.now() - startedAt, status: "complete" });
      return res.status(201).json({ ok: true, service: "comms-hub", result });
    } catch (error) {
      recordProviderOutcome({ routeKey: "comms-hub:ai-analyse", provider: "aims-ai-router", ok: false, durationMs: Date.now() - startedAt, status: error?.code || "failed" });
      next(error);
    }
  });

  router.get("/conversations/:conversationId/ai", permit("read_conversation"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const state = await contextProvider().aiRepository.getConversationAiState(conversationId);
      return res.status(200).json({ ok: true, service: "comms-hub", conversationId, ...state });
    } catch (error) { next(error); }
  });

  router.get("/ai/status", permit("read_queue"), async (_req, res, next) => {
    try {
      const active = contextProvider();
      return res.status(200).json({
        ok: true,
        service: "comms-hub",
        enabled: active.config.aiEnabled,
        approvalsEnforced: active.config.approvalsEnforced,
        approvedKnowledgeInstances: active.config.aiSearchApprovedInstances,
        firstPartyBookCatalogue: getFirstPartyBookCatalogueStatus(),
        knowledgeGrounding: {
          provider: "cloudflare-ai-search",
          approvedInstances: active.config.aiSearchApprovedInstances,
          lastSearchDiagnostics: active.aiSearch.lastSearchDiagnostics || null,
          firstPartyCatalogueAuthoritativeForBooks: true,
        },
        routes: [
          "commsHubTriage", "commsHubModeration", "commsHubSummary",
          "commsHubDraftContact", "commsHubDraftContribute", "commsHubDraftPodcast", "commsHubDraftSocial",
          "commsHubFollowUp", "commsHubDraftComplex",
        ]
          .map((route) => getProviderDiagnosticsForRoute(route)),
      });
    } catch (error) { next(error); }
  });

  router.post("/approvals/:approvalId/decision", permit("decide_approval"), async (req, res, next) => {
    try {
      const approvalId = boundedId(req.params.approvalId, "apr");
      if (!approvalId) throw new CommsHubError(400, "approval_id_invalid", "Approval ID is invalid.");
      const context = contextProvider();
      const approval = await decideApproval({
        repository: context.aiRepository,
        approvalId,
        decision: req.body?.decision,
        decidedBy: authenticatedActor(req),
        reason: req.body?.reason,
      });
      await recordVerifiedOwnerAction(context, req.commsIdentity, { conversationId: approval?.conversation_id, action: "approval_decision" });
      return res.status(200).json({ ok: true, service: "comms-hub", approval });
    } catch (error) { next(error); }
  });

  router.get("/queue", permit("read_queue"), async (req, res, next) => {
    try {
      const conversations = await contextProvider().operationsService.queue({
        status: String(req.query.status || ""), channel: String(req.query.channel || ""),
        interactionType: String(req.query.interactionType || "").trim().toLowerCase(),
        emailAccountKey: String(req.query.emailAccountKey || "").trim().toLowerCase(),
        owner: String(req.query.ownerId || req.query.owner || ""), priority: String(req.query.priority || ""),
        aiStatus: String(req.query.aiStatus || ""),
        tag: String(req.query.tag || ""), overdue: String(req.query.overdue || "") === "true",
        before: String(req.query.before || ""), limit: Number(req.query.limit || 50),
      }, req);
      return res.status(200).json({ ok: true, service: "comms-hub", conversations });
    } catch (error) { next(error); }
  });

  router.get("/ui/queue-page", permit("read_queue"), async (req, res, next) => {
    try {
      const page = await contextProvider().operationsService.queue({
        paged: true, cursor: String(req.query.cursor || ""), query: String(req.query.query || "").slice(0, 200),
        status: String(req.query.status || ""), channel: String(req.query.channel || ""),
        interactionType: String(req.query.interactionType || "").trim().toLowerCase(),
        emailAccountKey: String(req.query.emailAccountKey || "").trim().toLowerCase(),
        ownerMode: String(req.query.ownerMode || ""),
        owner: String(req.query.ownerId || req.query.owner || ""), priority: String(req.query.priority || ""),
        aiStatus: String(req.query.aiStatus || ""), tag: String(req.query.tag || ""), overdue: String(req.query.overdue || "") === "true",
        limit: Number(req.query.limit || 50),
      }, req);
      return res.json({ ok: true, ...page });
    } catch (error) { next(error); }
  });

  router.get("/ui/approvals", permit("read_queue"), async (req, res, next) => {
    try {
      const context = contextProvider();
      const result = await context.operationsRepository.listOperatorApprovals({
        limit: Number(req.query.limit || 50),
        cursor: String(req.query.cursor || ""),
      });
      await context.auditService.record({
        actor: req.commsIdentity?.actor || "system",
        role: req.commsIdentity?.role || "admin",
        action: "operator_evidence_read",
        objectType: "operator_approvals",
        requestId: req.id || null,
        details: { endpoint: "/ui/approvals", count: result.approvals.length, total: result.total },
      });
      return res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  router.get("/ui/workflows", permit("read_queue"), async (req, res, next) => {
    try {
      const context = contextProvider();
      const result = await context.operationsRepository.listOperatorWorkflowEvidence();
      await context.auditService.record({
        actor: req.commsIdentity?.actor || "system",
        role: req.commsIdentity?.role || "admin",
        action: "operator_evidence_read",
        objectType: "operator_workflow_evidence",
        requestId: req.id || null,
        details: { endpoint: "/ui/workflows", count: result.workflows.length },
      });
      return res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  router.get("/archives/conversations", permit("read_queue"), async (req, res, next) => {
    try {
      const archives = await contextProvider().operationsService.listConversationArchives({
        contactId: String(req.query.contactId || "").trim(),
        channel: String(req.query.channel || "").trim().toLowerCase(),
        before: String(req.query.before || "").trim(),
        limit: Number(req.query.limit || 50),
      }, req);
      return res.status(200).json({ ok: true, service: "comms-hub", archives });
    } catch (error) { next(error); }
  });

  router.get("/archives/conversations/:conversationId", permit("read_conversation"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const archive = await contextProvider().operationsService.archivedConversation(conversationId, req);
      return res.status(200).json({ ok: true, service: "comms-hub", archive });
    } catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/priority", permit("update_status"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const override = normalisePriorityOverride(req.body || {});
      const createdAt = new Date().toISOString();
      const result = await contextProvider().aiRepository.overridePriority({
        id: stableId("pro", conversationId, override.score, override.reason, createdAt),
        conversationId,
        score: override.score,
        label: override.label,
        reason: override.reason,
        actor: authenticatedActor(req),
        createdAt,
      });
      return res.status(201).json({ ok: true, service: "comms-hub", ...result });
    } catch (error) { next(error); }
  });

  router.post("/drafts/:draftId/send", permit("send_reply"), async (req, res, next) => {
    try {
      const draftId = boundedId(req.params.draftId, "drf");
      if (!draftId) throw new CommsHubError(400, "reply_draft_id_invalid", "Reply draft ID is invalid.");
      const context = contextProvider();
      const result = await sendReplyDraft({ draftId, context });
      if (result.duplicate === false && result.draft?.status === "sent") {
        await recordVerifiedOwnerAction(context, req.commsIdentity, { conversationId: result.draft.conversation_id, action: "manual_reply" });
      }
      return res.status(200).json({ ok: true, service: "comms-hub", ...result });
    } catch (error) { next(error); }
  });

  router.post("/social/conversations/:conversationId/approvals/:action", permit("send_reply"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const approval = await requestSocialActionApproval({
        conversationId,
        action: req.params.action,
        body: req.body || {},
        idempotencyKey: req.get("idempotency-key"),
        requestedBy: authenticatedActor(req),
        context: contextProvider(),
      });
      return res.status(201).json({ ok: true, service: "comms-hub", approval });
    } catch (error) { next(error); }
  });

  router.post("/workflows/podcast/:conversationId/start", permit("manage_workflows"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const workflow = await contextProvider().podcastWorkflowService.start(conversationId);
      return res.status(201).json({ ok: true, service: "comms-hub", workflow });
    } catch (error) { next(error); }
  });

  router.post("/workflows/podcast/:conversationId/advance", permit("manage_workflows"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      const result = await contextProvider().podcastWorkflowService.advance({
        conversationId,
        action: req.body?.action,
        idempotencyKey: req.get("idempotency-key"),
        actor: authenticatedActor(req),
        data: req.body?.data || {},
      });
      return res.status(200).json({ ok: true, service: "comms-hub", ...result });
    } catch (error) { next(error); }
  });

  router.post("/follow-ups/drain", permit("manage_workflows"), async (req, res, next) => {
    try {
      const requested = Number(req.body?.limit || 0);
      const active = contextProvider();
      const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, active.config.followUpBatchSize) : active.config.followUpBatchSize;
      const result = await active.followUpWorker.runOnce({ limit });
      return res.status(200).json({ ok: true, service: "comms-hub", ...result });
    } catch (error) { next(error); }
  });

  router.get("/providers/health", permit("read_queue"), async (_req, res, next) => {
    try {
      const health = await contextProvider().providerHealthService.status();
      // This is a fresh, per-request assessment; intermediaries must not cache it.
      res.set("Cache-Control", "no-store, max-age=0");
      return res.status(health.overall === "unavailable" ? 503 : 200).json({ ok: health.overall !== "unavailable", service: "comms-hub", health });
    } catch (error) { next(error); }
  });

  router.post("/providers/health/snapshot", permit("manage_workflows"), async (_req, res, next) => {
    try {
      const captured = await contextProvider().providerHealthService.capture();
      return res.status(201).json({ ok: true, service: "comms-hub", captured: captured.length, providers: captured });
    } catch (error) { next(error); }
  });

  router.post("/backups/run", permit("run_backups"), async (req, res, next) => {
    try {
      const backup = await contextProvider().backupService.runBackup({ actor: authenticatedActor(req) });
      return res.status(201).json({ ok: true, service: "comms-hub", backup });
    } catch (error) { next(error); }
  });

  router.get("/backups/status", permit("run_backups"), async (_req, res, next) => {
    try {
      const status = await contextProvider().aiRepository.getLatestBackupStatus();
      return res.status(200).json({ ok: true, service: "comms-hub", ...status });
    } catch (error) { next(error); }
  });

  router.post("/backups/:backupRunId/validate", permit("run_backups"), async (req, res, next) => {
    try {
      const backupRunId = boundedId(req.params.backupRunId, "bkp");
      if (!backupRunId) throw new CommsHubError(400, "backup_run_id_invalid", "Backup run ID is invalid.");
      const validation = await contextProvider().backupService.validateRestore(backupRunId, { actor: authenticatedActor(req) });
      return res.status(200).json({ ok: true, service: "comms-hub", validation });
    } catch (error) { next(error); }
  });


  router.get("/workspace/:conversationId", permit("read_conversation"), async (req, res, next) => {
    try { return res.json({ ok: true, service: "comms-hub", workspace: await contextProvider().operationsService.workspace(req.params.conversationId, req) }); }
    catch (error) { next(error); }
  });

  router.patch("/conversations/:conversationId/status", permit("update_status"), async (req, res, next) => {
    try { const result = await contextProvider().operationsService.updateStatus({ conversationId: req.params.conversationId, ...req.body }, req); return res.json({ ok: true, result }); }
    catch (error) { next(error); }
  });

  router.patch("/conversations/:conversationId/assignment", permit("assign"), async (req, res, next) => {
    try { const result = await contextProvider().operationsService.assign({ conversationId: req.params.conversationId, ...req.body }, req); return res.json({ ok: true, result }); }
    catch (error) { next(error); }
  });

  router.post("/tags", permit("tag"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, tag: await contextProvider().operationsService.createTag(req.body || {}, req) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/tags", permit("tag"), async (req, res, next) => {
    try { return res.json({ ok: true, ...(await contextProvider().operationsService.applyTags({ conversationIds: req.body?.conversationIds, tagIds: req.body?.tagIds }, req)) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/notes", permit("note"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, note: await contextProvider().operationsService.addNote({ conversationId: req.params.conversationId, bodyText:
       req.body?.bodyText, mentions: req.body?.mentions }, req) }); }
    catch (error) { next(error); }
  });

  router.get("/mentions", permit("read_notifications"), async (req, res, next) => {
    try { return res.json({ ok: true, mentions: await contextProvider().operationsRepository.listMentions({ actor: req.commsIdentity.actor, status: String(req.query.status ||
       "unread"), limit: Number(req.query.limit || 100) }) }); }
    catch (error) { next(error); }
  });

  router.patch("/mentions/:id", permit("read_notifications"), async (req, res, next) => {
    try { return res.json({ ok: true, mention: await contextProvider().operationsRepository.markMention({ id: req.params.id, actor: req.commsIdentity.actor, status: req.body?.status || "read" }) }); }
    catch (error) { next(error); }
  });

  router.get("/saved-replies", permit("use_saved_reply"), async (req, res, next) => {
    try { return res.json({ ok: true, replies: await contextProvider().operationsRepository.listSavedReplies({ channel: String(req.query.channel || "") }) }); }
    catch (error) { next(error); }
  });

  router.put("/saved-replies/:key", permit("manage_saved_reply"), async (req, res, next) => {
    try { return res.json({ ok: true, reply: await contextProvider().operationsService.upsertSavedReply({ key: req.params.key, ...req.body }, req) }); }
    catch (error) { next(error); }
  });

  router.post("/saved-replies/:key/render", permit("use_saved_reply"), async (req, res, next) => {
    try { return res.json({ ok: true, result: await contextProvider().operationsService.renderSavedReply({ key: req.params.key, channel: req.body?.channel, values: req.body?.values || {} }, req) }); }
    catch (error) { next(error); }
  });

  router.post("/bulk", permit("bulk_actions"), async (req, res, next) => {
    try { return res.json({ ok: true, ...(await contextProvider().operationsService.bulk(req.body || {}, req)) }); }
    catch (error) { next(error); }
  });

  router.get("/contacts/:contactId", permit("read_conversation"), async (req, res, next) => {
    try { return res.json({ ok: true, profile: await contextProvider().operationsService.contactProfile(req.params.contactId, req) }); }
    catch (error) { next(error); }
  });

  router.patch("/contacts/:contactId", permit("manage_identity"), async (req, res, next) => {
    try {
      const contactId = boundedId(req.params.contactId, "ctc");
      if (!contactId) throw new CommsHubError(400, "contact_id_invalid", "Contact ID is invalid.");
      return res.json({ ok: true, profile: await contextProvider().operationsService.updateContact({ contactId, ...(req.body || {}) }, req) });
    } catch (error) { next(error); }
  });

  router.delete("/contacts/:contactId", permit("manage_retention"), async (req, res, next) => {
    try {
      const contactId = boundedId(req.params.contactId, "ctc");
      if (!contactId) throw new CommsHubError(400, "contact_id_invalid", "Contact ID is invalid.");
      return res.json({ ok: true, result: await contextProvider().operationsService.deleteContact(contactId, req) });
    } catch (error) { next(error); }
  });

  router.post("/identity-links", permit("manage_identity"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, link: await contextProvider().operationsService.proposeIdentityLink(req.body || {}, req) }); }
    catch (error) { next(error); }
  });

  router.post("/identity-links/:id/decision", permit("manage_identity"), async (req, res, next) => {
    try { return res.json({ ok: true, link: await contextProvider().operationsService.reviewIdentityLink({ id: req.params.id, ...req.body }, req) }); }
    catch (error) { next(error); }
  });

  router.get("/search", permit("read_conversation"), async (req, res, next) => {
    try { const results = await contextProvider().operationsService.search({ query: req.query.q, objectType: req.query.objectType, channel: req.query.channel, contactId:
       req.query.contactId, conversationId: req.query.conversationId, limit: Number(req.query.limit || 50) }, req); return res.json({ ok: true, results }); }
    catch (error) { next(error); }
  });

  router.get("/attachments/:attachmentId", permit("read_conversation"), async (req, res, next) => {
    try { const { record, buffer } = await contextProvider().attachmentService.get(req.params.attachmentId); res.setHeader("content-type", record.content_type); res.setHeader(
      "content-length", String(buffer.length)); res.setHeader("cache-control", "private, no-store"); res.setHeader("content-disposition", `attachment; filename="${String(
        record.object_key).split('/').at(-1).replace(/[\r\n"]/g, '_')}"`); return res.send(buffer); }
    catch (error) { next(error); }
  });

  router.post("/attachments/:attachmentId/scan", permit("manage_attachments"), async (req, res, next) => {
    try {
      const result = await contextProvider().attachmentService.scanQuarantined(req.params.attachmentId);
      return res.json({ ok: true, result });
    }
    catch (error) { next(error); }
  });

  router.post("/attachments/:attachmentId/ingest", permit("manage_attachments"), async (req, res, next) => {
    try {
      const buffer = Buffer.from(String(req.body?.base64 || ""), "base64");
      const active = contextProvider();
      if (req.body?.messageId) await active.operationsRepository.ensureAttachmentReference({ id: req.params.attachmentId, messageId: req.body.messageId, provider:
         req.body?.provider || "api", filename: req.body?.filename, status: "pending", metadata: req.body?.metadata || {} });
      const result = await active.attachmentService.ingest({ attachmentId: req.params.attachmentId, filename: req.body?.filename, contentType: req.body?.contentType ||
         "application/octet-stream", buffer, provider: req.body?.provider || "api", metadata: req.body?.metadata || {} });
      return res.status(201).json({ ok: true, result });
    }
    catch (error) { next(error); }
  });

  router.get("/email/status", permit("read_queue"), async (_req, res, next) => {
    try {
      const active = contextProvider();
      const accounts = await Promise.all(Object.entries(active.config.emailAccounts || {}).map(async ([key, account]) => {
        const pollState = typeof active.operationsRepository.getEmailPollState === "function"
          ? await active.operationsRepository.getEmailPollState({ accountKey: key, mailbox: account.mailbox }).catch(() => null)
          : null;
        const worker = active.emailPollWorkers?.[key];
        return [key, {
          enabled: account.enabled,
          address: account.address,
          mailbox: account.mailbox,
          workflowEvaluationEnabled: account.workflowEvaluationEnabled,
          workerStarted: Boolean(worker?.timer),
          workerRunning: Boolean(worker?.running),
          pollState: pollState ? {
            status: pollState.status || null,
            lastUid: Number(pollState.last_uid || 0),
            lastSuccessAt: pollState.last_success_at || null,
            nextAttemptAt: pollState.next_attempt_at || null,
            failureClass: pollState.failure_class || null,
          } : null,
        }];
      }));
      return res.json({
        ok: true,
        enabled: active.config.emailEnabled,
        pollWorkerEnabled: active.config.emailPollWorkerEnabled,
        pollIntervalMs: active.config.emailPollMs,
        accounts: Object.fromEntries(accounts),
      });
    } catch (error) { next(error); }
  });

  router.post("/email/poll/drain", permit("manage_workflows"), async (req, res, next) => {
    try {
      const active = contextProvider();
      const accountKey = String(req.body?.accountKey || "info").trim().toLowerCase();
      if (isAutomationExcludedEmailAccountKey(accountKey)) {
        throw new CommsHubError(409, "email_mailbox_automation_excluded", `${accountKey} is outside Comms Hub automation.`, {
          failureClass: "permanent",
          publicMessage: "This mailbox is intentionally outside AIMS Communications Hub automation.",
        });
      }
      const worker = active.emailPollWorkers?.[accountKey];
      if (!worker) throw new CommsHubError(404, "email_account_not_found", "Requested email account is not configured.");
      if (req.body?.manual === true && (!active.config.emailPollWorkerEnabled || worker.account?.enabled !== true)) {
        throw new CommsHubError(409, "email_poll_disabled", "The managed mailbox poller is disabled by configuration.", {
          failureClass: "permanent",
          publicMessage: "Email polling is disabled by configuration.",
        });
      }
      const result = await worker.runOnce({
        limit: Number(req.body?.limit || 0) || undefined,
        force: req.body?.force === true,
        manual: req.body?.manual === true,
        lookbackUids: Number(req.body?.lookbackUids || 0) || 0,
      });
      return res.json({ ok: true, ...result });
    }
    catch (error) { next(error); }
  });

  router.post("/email/maintenance/cleanup", permit("manage_retention"), async (req, res, next) => {
    const startedAt = Date.now();
    try {
      const active = contextProvider();
      const result = await active.emailMailboxCleanupService.run({
        confirmation: String(req.body?.confirmation || ""),
      });
      log[result.ok ? "info" : "warn"]("commsHub.emailCleanup.complete", {
        requestId: req.id || null,
        ok: result.ok,
        accountsTotal: result.accountsTotal,
        accountsSucceeded: result.accountsSucceeded,
        accountsFailed: result.accountsFailed,
        deletedMessages: result.deletedMessages,
        durationMs: Date.now() - startedAt,
      });
      return res.json(result);
    } catch (error) {
      log.error("commsHub.emailCleanup.failed", {
        requestId: req.id || null,
        durationMs: Date.now() - startedAt,
        error: safeErrorLog(error),
      });
      return next(error);
    }
  });

  router.get("/manual-mail/accounts", permit("read_queue"), async (_req, res, next) => {
    try {
      const active = contextProvider();
      const accounts = Object.values(active.config.manualEmailAccounts || {}).map((account) => ({
        key: account.key, address: account.address, enabled: account.enabled === true, manualOnly: true, automationExcluded: true,
      }));
      return res.json({ ok: true, accounts });
    } catch (error) { next(error); }
  });

  router.get("/manual-mail/:accountKey/folders", permit("read_queue"), async (req, res, next) => {
    try {
      const active = contextProvider();
      const key = String(req.params.accountKey || "").trim().toLowerCase();
      const account = active.config.manualEmailAccounts?.[key];
      const client = active.manualMailAccounts?.[key];
      if (!account || !client || !account.enabled) throw new CommsHubError(404, "manual_mailbox_not_configured", "Manual mailbox is not configured.");
      const folders = (await client.listMailboxes()).filter((folder) => folder.selectable).map(({ name, delimiter }) => ({ name, delimiter }));
      return res.json({ ok: true, account: { key, address: account.address }, folders });
    } catch (error) { next(error); }
  });

  router.get("/manual-mail/:accountKey/messages", permit("read_queue"), async (req, res, next) => {
    try {
      const active = contextProvider();
      const key = String(req.params.accountKey || "").trim().toLowerCase();
      const account = active.config.manualEmailAccounts?.[key];
      const client = active.manualMailAccounts?.[key];
      if (!account || !client || !account.enabled) throw new CommsHubError(404, "manual_mailbox_not_configured", "Manual mailbox is not configured.");
      const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 50);
      const mailbox = String(req.query.folder || account.mailbox || "INBOX").trim().slice(0, 500);
      const availableFolders = await client.listMailboxes();
      if (!availableFolders.some((folder) => folder.selectable && folder.name === mailbox)) throw new CommsHubError(404, "manual_mail_folder_not_found", "Mail folder was not found.");
      const cursor = await client.getMailboxCursor({ mailbox });
      const afterUid = Math.max(Number(cursor.highestUid || 0) - limit, 0);
      const result = await client.fetchMessages({ mailbox, afterUid, limit });
      const messages = result.messages.slice().reverse().map(({ uid, parsed }) => ({
        uid, messageId: parsed.messageId, inReplyTo: parsed.inReplyTo || "", references: parsed.references || [],
        from: parsed.from || null, to: parsed.to || [], cc: parsed.cc || [], subject: parsed.subject || "(No subject)",
        text: parsed.text || "", receivedAt: parsed.receivedAt || null,
        attachments: (parsed.attachments || []).map((item) => ({
          filename: item.filename, contentType: item.contentType, size: item.size,
        })),
      }));
      return res.json({ ok: true, account: { key, address: account.address }, messages });
    } catch (error) { next(error); }
  });

  router.post("/manual-mail/:accountKey/messages/:uid/move", permit("send_reply"), async (req, res, next) => {
    try {
      const active = contextProvider();
      const key = String(req.params.accountKey || "").trim().toLowerCase();
      const account = active.config.manualEmailAccounts?.[key];
      const client = active.manualMailAccounts?.[key];
      if (!account || !client || !account.enabled) throw new CommsHubError(404, "manual_mailbox_not_configured", "Manual mailbox is not configured.");
      const mailbox = String(req.body?.folder || account.mailbox || "INBOX").trim().slice(0, 500);
      const destination = String(req.body?.destination || "").trim().slice(0, 500);
      const folders = await client.listMailboxes();
      const selectable = new Set(folders.filter((folder) => folder.selectable).map((folder) => folder.name));
      if (!selectable.has(mailbox) || !selectable.has(destination) || mailbox === destination) throw new CommsHubError(422, "manual_mail_move_invalid", "Choose a valid destination folder.");
      await client.moveMessage({ mailbox, uid: req.params.uid, destination });
      return res.json({ ok: true, account: key, uid: Number(req.params.uid), folder: mailbox, destination });
    } catch (error) { next(error); }
  });

  router.delete("/manual-mail/:accountKey/messages/:uid", permit("send_reply"), async (req, res, next) => {
    try {
      const active = contextProvider();
      const key = String(req.params.accountKey || "").trim().toLowerCase();
      const account = active.config.manualEmailAccounts?.[key];
      const client = active.manualMailAccounts?.[key];
      if (!account || !client || !account.enabled) throw new CommsHubError(404, "manual_mailbox_not_configured", "Manual mailbox is not configured.");
      const mailbox = String(req.query.folder || account.mailbox || "INBOX").trim().slice(0, 500);
      const folders = await client.listMailboxes();
      if (!folders.some((folder) => folder.selectable && folder.name === mailbox)) throw new CommsHubError(404, "manual_mail_folder_not_found", "Mail folder was not found.");
      await client.deleteMessage({ mailbox, uid: req.params.uid });
      return res.json({ ok: true, account: key, uid: Number(req.params.uid), folder: mailbox });
    } catch (error) { next(error); }
  });

  router.post("/manual-mail/:accountKey/send", permit("send_reply"), async (req, res, next) => {
    try {
      const active = contextProvider();
      const key = String(req.params.accountKey || "").trim().toLowerCase();
      const account = active.config.manualEmailAccounts?.[key];
      const client = active.manualMailAccounts?.[key];
      if (!account || !client || !account.enabled) throw new CommsHubError(404, "manual_mailbox_not_configured", "Manual mailbox is not configured.");
      const to = [...new Set((Array.isArray(req.body?.to) ? req.body.to : [req.body?.to]).map((value) => String(value || "").trim().toLowerCase()).filter(Boolean))];
      const cc = [...new Set((Array.isArray(req.body?.cc) ? req.body.cc : []).map((value) => String(value || "").trim().toLowerCase()).filter(Boolean))];
      const invalidTo = to.some((value) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
      const invalidCc = cc.some((value) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
      if (!to.length || invalidTo || invalidCc) {
        throw new CommsHubError(422, "manual_mail_recipient_invalid", "A valid recipient is required.");
      }
      const bodyText = String(req.body?.bodyText || "").trim();
      const subject = String(req.body?.subject || "").trim().slice(0, 500);
      if (!bodyText) throw new CommsHubError(422, "manual_mail_body_empty", "Email body cannot be empty.");
      if (bodyText.length > active.config.emailMaxReplyChars) throw new CommsHubError(413, "manual_mail_body_too_long", "Email body exceeds the configured character limit.");
      const result = await client.sendMessage({
        to, cc, subject, bodyText,
        inReplyTo: String(req.body?.inReplyTo || ""),
        references: Array.isArray(req.body?.references) ? req.body.references.map(String).slice(0, 50) : [],
      });
      return res.json({ ok: true, account: key, providerMessageId: result.messageId });
    } catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/email", permit("send_reply"), async (req, res, next) => {
    try { const context = contextProvider(); const result = await context.emailService.send({ conversationId: req.params.conversationId, bodyText: req.body?.bodyText, bodyHtml: req.body?.bodyHtml,
       subject: req.body?.subject, recipients: req.body?.recipients || [], cc: req.body?.cc || [], attachments: [], attachmentIds: req.body?.attachmentIds || [],
          idempotencyKey: req.get("idempotency-key"), manualReply: true, outreachOperator: req.body?.outreachReplyMessageId ? {
            identity: req.commsIdentity, messageId: boundedId(req.body.outreachReplyMessageId, "msg"),
          } : null });
      if (result.duplicate === false && result.providerMessageId && !req.body?.outreachReplyMessageId) {
        await recordVerifiedOwnerAction(context, req.commsIdentity, { conversationId: req.params.conversationId, action: "manual_reply" });
      }
      return res.json({ ok: true, ...result }); }
    catch (error) { next(error); }
  });

  router.get("/chat/status", permit("read_queue"), async (_req, res, next) => {
    try {
      const active = contextProvider();
      return res.json({
        ok: true,
        enabled: active.config.chatEnabled,
        provider: "coginpal",
        transport: active.config.coginPalApiBaseUrl ? "provider_api" : "aims_first_party",
        aiWorkflowEnabled: active.config.chatAiWorkflowEnabled,
        maximumMessageCharacters: active.config.chatMaxMessageChars,
        maximumMessagesPerMinute: active.config.chatMaxMessagesPerMinute,
        historyLimit: active.config.chatHistoryLimit,
      });
    } catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/chat", permit("send_reply"), async (req, res, next) => {
    try { const context = contextProvider(); const result = await context.chatService.send({ conversationId: req.params.conversationId,
      message: req.body?.message, idempotencyKey: req.get("idempotency-key") });
      if (result.duplicate === false && result.providerMessageId) {
        await recordVerifiedOwnerAction(context, req.commsIdentity, { conversationId: req.params.conversationId, action: "manual_reply" });
      }
      return res.json({ ok: true, ...result }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/chat/takeover", permit("human_takeover"), async (req, res, next) => {
    try { const context = contextProvider(); const session = await context.chatService.takeover({
      conversationId: req.params.conversationId, mode: req.body?.mode, actor: req.commsIdentity.actor,
    });
      if (req.body?.mode === "human" && session?.mode === "human") {
        await recordVerifiedOwnerAction(context, req.commsIdentity, { conversationId: req.params.conversationId, action: "human_takeover" });
      }
      return res.json({ ok: true, session }); }
    catch (error) { next(error); }
  });

  router.post("/workflow-definitions", permit("manage_workflows"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, definition: await contextProvider().workflowEngineService.createDefinition(req.body || {}, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.post("/workflow-definitions/:key/:version/activate", permit("manage_workflows"), async (req, res, next) => {
    try { return res.json({ ok: true, definition: await contextProvider().workflowEngineService.activateDefinition({ key: req.params.key, version: req.params.version }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.get("/workflow-definitions", permit("read_conversation"), async (req, res, next) => {
    try { return res.json({ ok: true, definitions: await contextProvider().operationsRepository.listWorkflowDefinitions({ key: String(req.query.key || ""), status: String(
      req.query.status || "") }) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/workflows/:key/start", permit("manage_workflows"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, run: await contextProvider().workflowEngineService.startDefinition({ conversationId: req.params.conversationId, key:
       req.params.key, data: req.body?.data || {}, idempotencyKey: req.get("idempotency-key") || "" }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.get("/workflow-runs/:runId", permit("read_conversation"), async (req, res, next) => {
    try { const run = await contextProvider().aiRepository.getWorkflowRun(req.params.runId); if (!run) throw new CommsHubError(404, "workflow_run_not_found",
       "Workflow run was not found."); return res.json({ ok: true, run: { ...run, data: JSON.parse(run.data_json || "{}") } }); }
    catch (error) { next(error); }
  });

  router.post("/workflow-runs/:runId/transition", permit("manage_workflows"), async (req, res, next) => {
    try { return res.json({ ok: true, result: await contextProvider().workflowEngineService.transitionDefinition({ runId: req.params.runId, action: req.body?.action, data:
       req.body?.data || {}, details: req.body?.details || {}, idempotencyKey: req.get("idempotency-key") || "" }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.put("/routing-rules/:key", permit("manage_rules"), async (req, res, next) => {
    try { return res.json({ ok: true, rule: await contextProvider().workflowEngineService.upsertRule({ key: req.params.key, ...req.body }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/rules/evaluate", permit("manage_rules"), async (req, res, next) => {
    try { return res.json({ ok: true, result: await contextProvider().workflowEngineService.evaluate({ conversationId: req.params.conversationId, trigger: req.body?.trigger ||
       "manual" }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/delayed-actions", permit("manage_workflows"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, action: await contextProvider().workflowEngineService.schedule({ conversationId: req.params.conversationId, ...req.body }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.post("/delayed-actions/drain", permit("manage_workflows"), async (req, res, next) => {
    try { return res.json({ ok: true, ...(await contextProvider().delayedActionWorker.runOnce({ limit: Number(req.body?.limit || 0) || undefined })) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/escalations", permit("manage_escalations"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, escalation: await contextProvider().workflowEngineService.escalate({ conversationId: req.params.conversationId, ...req.body },
       req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.get("/escalations", permit("read_queue"), async (req, res, next) => {
    try { return res.json({ ok: true, escalations: await contextProvider().operationsRepository.listEscalations({ status: String(req.query.status || "open"), severity: String(
      req.query.severity || ""), limit: Number(req.query.limit || 100) }) }); }
    catch (error) { next(error); }
  });

  router.put("/sla-policies/:key", permit("manage_sla"), async (req, res, next) => {
    try { return res.json({ ok: true, policy: await contextProvider().workflowEngineService.upsertSlaPolicy({ key: req.params.key, ...req.body }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/sla/apply", permit("manage_sla"), async (req, res, next) => {
    try { return res.json({ ok: true, result: await contextProvider().workflowEngineService.applySla(req.params.conversationId, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.put("/autonomous-policies/:key", permit("manage_autonomy"), async (req, res, next) => {
    try { return res.json({ ok: true, policy: await contextProvider().governanceService.upsertAutonomousPolicy({ key: req.params.key, ...req.body }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/autonomous-reply", permit("manage_autonomy"), async (req, res, next) => {
    try { return res.json({ ok: true, result: await contextProvider().governanceService.attemptAutonomousReply({ conversationId: req.params.conversationId, draftId:
       req.body?.draftId }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.put("/retention-policies/:key", permit("manage_retention"), async (req, res, next) => {
    try { return res.json({ ok: true, policy: await contextProvider().governanceService.upsertRetentionPolicy({ key: req.params.key, ...req.body }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/export", permit("manage_retention"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, export: await contextProvider().governanceService.exportConversation({ conversationId: req.params.conversationId, actor:
       req.commsIdentity.actor }) }); }
    catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/anonymise", permit("manage_retention"), async (req, res, next) => {
    try { return res.json({ ok: true, result: await contextProvider().governanceService.anonymise({ conversationId: req.params.conversationId, actor: req.commsIdentity.actor }) }); }
    catch (error) { next(error); }
  });

  router.delete("/conversations/:conversationId", permit("manage_retention"), async (req, res, next) => {
    try {
      const conversationId = validConversationId(req.params.conversationId);
      if (!conversationId) throw new CommsHubError(400, "conversation_id_invalid", "Conversation ID is invalid.");
      return res.json({ ok: true, result: await contextProvider().governanceService.deleteConversation({ conversationId, actor: req.commsIdentity.actor }) });
    } catch (error) { next(error); }
  });

  router.post("/conversations/:conversationId/delete", permit("manage_retention"), async (req, res, next) => {
    try { return res.json({ ok: true, result: await contextProvider().governanceService.deleteConversation({ conversationId: req.params.conversationId, actor: req.commsIdentity.actor }) }); }
    catch (error) { next(error); }
  });

  router.post("/retention/drain", permit("manage_retention"), async (req, res, next) => {
    try { return res.json({ ok: true, ...(await contextProvider().retentionWorker.runOnce({ limit: Number(req.body?.limit || 0) || undefined })) }); }
    catch (error) { next(error); }
  });

  router.get("/maintenance/status", permit("read_metrics"), async (_req, res, next) => {
    try {
      const status = await contextProvider().housekeepingService.status();
      return res.status(status.retentionPolicyHealthy ? 200 : 503).json({
        ok: status.retentionPolicyHealthy,
        service: "comms-hub",
        status,
      });
    } catch (error) { next(error); }
  });

  router.post("/maintenance/run", permit("manage_retention"), async (req, res, next) => {
    try {
      const runType = String(req.body?.runType || "monthly");
      if (!["daily", "monthly"].includes(runType)) throw new CommsHubError(400, "housekeeping_run_type_invalid", "Housekeeping run type is invalid.");
      const result = await contextProvider().housekeepingService.run({
        runType,
        actor: authenticatedActor(req),
        dryRun: req.body?.dryRun === true,
        confirmation: String(req.body?.confirmation || ""),
      });
      return res.json(result);
    } catch (error) { next(error); }
  });

  router.post("/maintenance/quarantine-review", permit("replay_quarantine"), async (req, res, next) => {
    try {
      const result = await contextProvider().housekeepingService.run({
        runType: "quarantine_review",
        actor: authenticatedActor(req),
        dryRun: req.body?.dryRun === true,
      });
      return res.json(result);
    } catch (error) { next(error); }
  });

  router.post("/maintenance/quarantine-tidy", permit("replay_quarantine"), async (req, res, next) => {
    try { return res.json({ ok: true, result: await contextProvider().quarantineService.tidy(req.commsIdentity, { dryRun: req.body?.dryRun === true }) }); }
    catch (error) { next(error); }
  });

  router.get("/quarantine", permit("read_queue"), async (req, res, next) => {
    try { return res.json({ ok: true, items: await contextProvider().quarantineService.list({ status: String(req.query.status || "quarantined"), failureClass: String(
      req.query.failureClass || ""), limit: Number(req.query.limit || 100) }) }); }
    catch (error) { next(error); }
  });

  router.post("/quarantine/:id/replay", permit("replay_quarantine"), async (req, res, next) => {
    try { return res.json({ ok: true, result: await contextProvider().quarantineService.replay(req.params.id, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.post("/quarantine/:id/resolve", permit("replay_quarantine"), async (req, res, next) => {
    try {
      const result = await contextProvider().quarantineService.resolve(req.params.id, req.commsIdentity, {
        disposition: "resolved",
        reason: String(req.body?.reason || ""),
      });
      return res.json({ ok: true, result });
    } catch (error) { next(error); }
  });

  router.post("/quarantine/:id/dismiss", permit("replay_quarantine"), async (req, res, next) => {
    try {
      const result = await contextProvider().quarantineService.resolve(req.params.id, req.commsIdentity, {
        disposition: "dismissed",
        reason: String(req.body?.reason || ""),
      });
      return res.json({ ok: true, result });
    } catch (error) { next(error); }
  });

  router.get("/metrics", permit("read_metrics"), async (req, res, next) => {
    try {
      const to = req.query.to || new Date().toISOString();
      const from = req.query.from || new Date(Date.parse(to) - 30 * 86400000).toISOString();
      const context = contextProvider();
      const [metrics, workerHealth, intelligenceSummary] = await Promise.all([
        context.metricsService.get({ from, to }),
        context.workerHeartbeatService.getHealth(),
        context.metricsService.getIntelligence({ from, to }).then((result) => result.attributionSummary).catch(() => "Unavailable"),
      ]);
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, metrics, workerHealth, intelligenceSummary });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/content-gap-brief/latest", permit("manage_autonomy"), async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      if (Object.keys(req.query || {}).length) {
        throw new CommsHubError(400, "intelligence_content_gap_query_invalid", "The content-gap brief period is fixed.");
      }
      const context = contextProvider();
      const result = await readContentGapBrief(context);
      await context.auditService.record({
        actor: req.commsIdentity.actor, role: req.commsIdentity.role, action: "intelligence_content_gap_brief_read",
        objectType: "intelligence_content_gap_brief", objectId: "latest", requestId: req.id || null,
        details: { state: result.state },
      });
      return res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/digest", permit("read_metrics"), async (req, res, next) => {
    try {
      const to = req.query.to || new Date().toISOString();
      const parsedTo = Date.parse(to);
      const from = req.query.from || (Number.isFinite(parsedTo) ? new Date(parsedTo - 7 * 86400000).toISOString() : to);
      const active = contextProvider();
      const digest = await active.metricsService.getIntelligenceDigest({ from, to });
      const modelFrom = Number.isFinite(parsedTo) ? new Date(parsedTo - 90 * 86400000).toISOString() : to;
      const selfModel = await readIntelligenceSelfModel(active, { from: modelFrom, to });
      let reflection = null;
      try { reflection = await active.operationsRepository?.latestIntelligenceReflection?.() || null; } catch { reflection = null; }
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, digest, selfModel, reflectionReport: reflection?.report || null, shadowGovernance: await readIntelligenceShadow(active, { from: modelFrom, to }) });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/playbook-candidates", permit("manage_autonomy"), async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      if (Object.keys(req.query || {}).length) {
        throw new CommsHubError(400, "intelligence_playbook_query_invalid", "The playbook evidence period is fixed.");
      }
      const context = contextProvider();
      const result = await readShadowPlaybooks(context);
      await context.auditService.record({
        actor: req.commsIdentity.actor, role: req.commsIdentity.role, action: "intelligence_playbook_candidates_read",
        objectType: "intelligence_playbook_candidates", objectId: "current", requestId: req.id || null,
        details: { state: result.state },
      });
      return res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  router.post("/intelligence/playbook-candidates/:topic/review", permit("manage_autonomy"), async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      const review = await recordShadowPlaybookReview(contextProvider(), {
        topic: req.params.topic, input: req.body, identity: req.commsIdentity, requestId: req.id || null,
      });
      return res.json({ ok: true, review });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/faq-candidates", permit("manage_autonomy"), async (req, res, next) => {
    try {
      if (Object.keys(req.query || {}).length) {
        throw new CommsHubError(400, "intelligence_faq_query_invalid", "The FAQ candidate period is fixed.");
      }
      const context = contextProvider();
      res.set("Cache-Control", "no-store");
      const result = await readFaqCandidates(context);
      await context.auditService.record({
        actor: req.commsIdentity.actor, role: req.commsIdentity.role, action: "intelligence_faq_candidates_read",
        objectType: "intelligence_faq_candidates", objectId: "current", requestId: req.id || null,
        details: { state: result.state },
      });
      return res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/outreach-reply-shadow", permit("read_metrics"), async (req,res,next) => {
    try {
      const to = req.query.to || new Date().toISOString();
      const from = req.query.from || new Date(Date.parse(to)-30*86400000).toISOString();
      res.set("Cache-Control","no-store");
      return res.json({ok:true,observations:await contextProvider().metricsService.getOutreachReplyShadow({from,to})});
    } catch(error) { next(error); }
  });

  router.get("/intelligence/outreach-qualification-shadow", permit("manage_autonomy"), async (req, res, next) => {
    try {
      if (Object.keys(req.query || {}).length || Object.keys(req.body || {}).length) {
        throw new CommsHubError(400, "outreach_qualification_shadow_input_invalid", "The Outreach shadow corpus is fixed.");
      }
      const context = contextProvider();
      const result = readOutreachQualificationShadow(context.config);
      res.set("Cache-Control", "no-store");
      await context.auditService.record({
        actor: req.commsIdentity.actor, role: req.commsIdentity.role, action: "outreach_qualification_shadow_read",
        objectType: "outreach_qualification_shadow", objectId: "current", requestId: req.id || null,
        details: { state: result.state },
      });
      return res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/outreach-reply-attribution", permit("manage_autonomy"), async (req, res, next) => {
    try {
      if (Object.keys(req.query || {}).length) {
        throw new CommsHubError(400, "outreach_reply_attribution_query_invalid", "The Outreach reply attribution period is fixed.");
      }
      const context = contextProvider();
      const result = await readOutreachReplyAttribution(context);
      res.set("Cache-Control", "no-store");
      await context.auditService.record({
        actor: req.commsIdentity.actor, role: req.commsIdentity.role, action: "outreach_reply_attribution_read",
        objectType: "outreach_reply_attribution", objectId: "current", requestId: req.id || null, details: { state: result.state },
      });
      return res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/outreach-delivery-evidence", permit("manage_autonomy"), async (req, res, next) => {
    try {
      if (Object.keys(req.query || {}).length) {
        throw new CommsHubError(400, "outreach_delivery_evidence_query_invalid", "The Outreach delivery evidence period is fixed.");
      }
      const context = contextProvider();
      const result = await readOutreachDeliveryEvidence(context);
      res.set("Cache-Control", "no-store");
      await context.auditService.record({
        actor: req.commsIdentity.actor, role: req.commsIdentity.role, action: "outreach_delivery_evidence_read",
        objectType: "outreach_delivery_evidence", objectId: "current", requestId: req.id || null, details: { state: result.state },
      });
      return res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/metrics", permit("read_metrics"), async (req, res, next) => {
    try {
      const to = req.query.to || new Date().toISOString();
      const from = req.query.from || new Date(Date.parse(to) - 30 * 86400000).toISOString();
      return res.json({ ok: true, metrics: await contextProvider().metricsService.getIntelligence({ from, to }) });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/self-model", permit("read_metrics"), async (_req, res, next) => {
    try {
      const active = contextProvider();
      const to = new Date().toISOString();
      const from = new Date(Date.now() - 90 * 86400000).toISOString();
      const state = await readIntelligenceSelfModel(active, { from, to });
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, state });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/chat-handoff-observations", permit("manage_autonomy"), async (req, res, next) => {
    try {
      if (Object.keys(req.query || {}).length) {
        throw new CommsHubError(400, "intelligence_chat_handoff_query_invalid", "The chat handoff observation period is fixed.");
      }
      const context = contextProvider();
      const result = await readChatHandoffObservations(context);
      res.set("Cache-Control", "no-store");
      await context.auditService.record({
        actor: req.commsIdentity.actor, role: req.commsIdentity.role, action: "intelligence_chat_handoff_observations_read",
        objectType: "intelligence_chat_handoff_observations", objectId: "current", requestId: req.id || null,
        details: { state: result.state },
      });
      return res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/human-touch-evidence", permit("manage_autonomy"), async (req, res, next) => {
    try {
      if (Object.keys(req.query || {}).length) {
        throw new CommsHubError(400, "intelligence_human_touch_query_invalid", "The human-touch evidence period is fixed.");
      }
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, ...await readHumanTouchEvidence(contextProvider()) });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/self-audit/latest", permit("read_metrics"), async (_req, res, next) => {
    try {
      const active = contextProvider();
      const report = await active.operationsRepository.latestIntelligenceReflection();
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, available: Boolean(report), report: report?.report || null });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/conversations/:conversationId/decisions/:decisionId/explanation", permit("manage_autonomy"), async (req,res,next) => {
    try {
      res.set("Cache-Control","no-store");
      const conversationId=validConversationId(req.params.conversationId);
      const decisionId=boundedId(req.params.decisionId,"dec");
      if (!conversationId || !decisionId || Object.keys(req.query || {}).length) {
        throw new CommsHubError(400,"intelligence_explanation_invalid","The exact conversation and decision are required.");
      }
      const context=contextProvider();
      const result=await readDecisionExplanation(context,{conversationId,decisionId});
      await context.auditService.record({
        actor:req.commsIdentity.actor,role:req.commsIdentity.role,action:"intelligence_decision_explanation_read",
        objectType:"intelligence_decision",objectId:decisionId,requestId:req.id || null,details:{state:result.state},
      });
      return res.status(result.state==="not_found"?404:200).json({ok:result.state!=="not_found",...result});
    } catch(error) {next(error);}
  });

  router.get("/intelligence/conversations/:conversationId/decisions", permit("read_metrics"), async (req, res, next) => {
    try {
      const context = contextProvider();
      const conversationId = validConversationId(req.params?.conversationId);
      const requestedLimit = req.query.limit === undefined ? 20 : Number(req.query.limit);
      if (!conversationId || !Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 50) {
        throw new CommsHubError(400, "intelligence_decisions_invalid", "Decision lookup fields are invalid.");
      }
      if (context.config?.intelligenceLedgerEnabled !== true) {
        return res.json({ ok: true, enabled: false, decisions: [] });
      }
      const decisions = await context.operationsRepository.listIntelligenceDecisionsForConversation({
        conversationId, limit: requestedLimit,
      });
      return res.json({ ok: true, enabled: true, decisions });
    } catch (error) { next(error); }
  });

  router.post("/intelligence/conversations/:conversationId/corrections", permit("send_reply"), async (req, res, next) => {
    try {
      const context = contextProvider();
      if (context.config?.intelligenceLedgerEnabled !== true) {
        return res.status(409).json({ ok: false, error: "intelligence_capture_disabled", message: "Intelligence capture is disabled." });
      }
      const conversationId = validConversationId(req.params?.conversationId);
      const category = String(req.body?.category || "");
      const correctionType = String(req.body?.correctionType || "");
      const idempotencyKey = String(req.get("idempotency-key") || "").trim();
      const categories = new Set(["factual", "tone", "policy", "timing", "overreach", "underreach"]);
      const correctionTypes = new Set(["edited", "retracted", "overridden"]);
      if (!conversationId || !categories.has(category) || !correctionTypes.has(correctionType) || !idempotencyKey || idempotencyKey.length > 200) {
        throw new CommsHubError(400, "intelligence_correction_invalid", "Conversation correction fields are invalid.");
      }
      const actorRole = String(req.commsIdentity?.role || "");
      if (!["admin", "reviewer", "operator"].includes(actorRole)) {
        throw new CommsHubError(403, "comms_hub_forbidden", "The current role cannot record an operator correction.");
      }
      const correctionId = stableId("cor", conversationId, idempotencyKey);
      const correction = await context.operationsRepository.recordLatestIntelligenceCorrectionForConversation({
        conversationId, correctionId, category, correctionType, actorRole,
      });
      if (!correction) return res.status(404).json({ ok: false, error: "intelligence_decision_not_found", message: "Decision is unavailable for correction." });
      if (correction.duplicate && (correction.correction_category !== category || correction.correction_type !== correctionType)) {
        return res.status(409).json({ ok: false, error: "idempotency_key_reused", message: "The idempotency key was already used for a different correction." });
      }
      return res.status(correction.duplicate ? 200 : 201).json({ ok: true, duplicate: Boolean(correction.duplicate),
        correction: { id: correction.correction_id, decisionId: correction.decision_id, category, correctionType } });
    } catch (error) { next(error); }
  });

  router.post("/intelligence/decisions/:decisionId/corrections", permit("send_reply"), async (req, res, next) => {
    try {
      const context = contextProvider();
      if (context.config?.intelligenceLedgerEnabled !== true) {
        return res.status(409).json({ ok: false, error: "intelligence_capture_disabled", message: "Intelligence capture is disabled." });
      }
      const decisionId = boundedId(req.params.decisionId, "dec");
      const category = String(req.body?.category || "");
      const correctionType = String(req.body?.correctionType || "");
      const categories = new Set(["factual", "tone", "policy", "timing", "overreach", "underreach"]);
      const correctionTypes = new Set(["edited", "retracted", "overridden"]);
      if (!decisionId || !categories.has(category) || !correctionTypes.has(correctionType)) {
        throw new CommsHubError(400, "intelligence_correction_invalid", "Decision correction fields are invalid.");
      }
      const actorRole = String(req.commsIdentity?.role || "");
      if (!["admin", "reviewer", "operator"].includes(actorRole)) {
        throw new CommsHubError(403, "comms_hub_forbidden", "The current role cannot record an operator correction.");
      }
      const correctionId = stableId("cor", decisionId, newCorrelationId());
      const correction = await context.operationsRepository.recordOperatorCorrection({
        decisionId, correctionId, category, correctionType, actorRole,
      });
      if (!correction) return res.status(404).json({ ok: false, error: "intelligence_decision_not_found", message: "Decision is unavailable for correction." });
      return res.status(201).json({ ok: true, correction: { id: correction.correction_id, decisionId, category, correctionType } });
    } catch (error) { next(error); }
  });

  router.post("/intelligence/decisions/:decisionId/outcomes", permit("decide_approval"), async (req, res, next) => {
    try {
      const context = contextProvider();
      if (context.config?.intelligenceLedgerEnabled !== true || context.config?.intelligenceShadowEnabled !== true) {
        return res.status(409).json({ ok: false, error: "intelligence_capture_disabled" });
      }
      const decisionId = boundedId(req.params.decisionId, "dec");
      const outcome = req.body?.outcome;
      if (!decisionId || !ADJUDICATED_OUTCOMES.includes(outcome) || req.body?.independentEvidenceConfirmed !== true
          || Object.keys(req.body || {}).some(key => !["outcome", "independentEvidenceConfirmed"].includes(key))) {
        throw new CommsHubError(400, "intelligence_outcome_invalid", "An independently verified outcome is required.");
      }
      // Record the authenticated attempt before writing outcome evidence. The
      // append-only outcome event distinguishes a successful adjudication.
      await context.auditService.record({
        actor: req.commsIdentity.actor, role: req.commsIdentity.role, action: "intelligence_outcome_adjudication_requested",
        objectType: "intelligence_decision", objectId: decisionId, requestId: req.id || null,
        details: { outcome, independentEvidenceConfirmed: true },
      });
      const result = await context.operationsRepository.recordOperatorAdjudication({ decisionId, outcome });
      if (result.state === "unavailable") return res.status(404).json({ ok: false, error: "intelligence_decision_not_found" });
      if (result.state !== "recorded") return res.status(409).json({ ok: false, error: "intelligence_outcome_not_attributable" });
      return res.status(result.duplicate ? 200 : 201).json({ ok: true, duplicate: result.duplicate, outcome });
    } catch (error) { next(error); }
  });

  router.get("/intelligence/lessons", permit("manage_autonomy"), async (req, res, next) => {
    try {
      const context = contextProvider();
      res.set("Cache-Control","no-store");
      if (context.config.intelligenceLedgerEnabled !== true || context.config.intelligenceShadowEnabled !== true) {
        return res.json({ok:true,enabled:false,lessons:[]});
      }
      const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000 || (req.query.offset !== undefined && !/^\d+$/.test(String(req.query.offset)))) {
        throw new CommsHubError(400,"intelligence_lesson_offset_invalid","Invalid lesson offset.");
      }
      return res.json({ok:true,enabled:true,...await context.operationsRepository.listIntelligenceLessons({offset})});
    } catch (error) { next(error); }
  });

  router.get("/intelligence/lessons/:lessonId", permit("manage_autonomy"), async (req, res, next) => {
    try {
      const context = contextProvider(), lessonId = boundedId(req.params.lessonId,"les");
      if (!lessonId) throw new CommsHubError(400,"intelligence_lesson_invalid","Invalid lesson identifier.");
      if (context.config.intelligenceLedgerEnabled !== true || context.config.intelligenceShadowEnabled !== true) {
        return res.status(409).json({ok:false,error:"intelligence_learning_disabled"});
      }
      const lesson = await context.operationsRepository.inspectIntelligenceLesson({lessonId});
      if (!lesson) return res.status(404).json({ok:false,error:"intelligence_lesson_not_found"});
      res.set("Cache-Control","no-store");
      return res.json({ok:true,lesson});
    } catch (error) { next(error); }
  });

  router.post("/intelligence/lessons/:lessonId/disposition", permit("manage_autonomy"), async (req, res, next) => {
    try {
      const context = contextProvider(), lessonId = boundedId(req.params.lessonId,"les");
      if (req.commsIdentity.role !== "admin") throw new CommsHubError(403,"comms_hub_forbidden","Only an administrator can retire or delete a lesson.");
      const disposition = req.body?.disposition;
      if (!lessonId || !["retired","deleted"].includes(disposition) || Object.keys(req.body || {}).some(key => key !== "disposition")) {
        throw new CommsHubError(400,"intelligence_lesson_disposition_invalid","A fixed lesson disposition is required.");
      }
      // Privacy/restriction operations remain available even when learning is paused.
      await context.auditService.record({
        actor:req.commsIdentity.actor,role:req.commsIdentity.role,action:"intelligence_lesson_disposition_requested",
        objectType:"intelligence_lesson",objectId:lessonId,requestId:req.id || null,details:{disposition},
      });
      const result = await context.operationsRepository.retireIntelligenceLesson({lessonId,disposition});
      if (!result) return res.status(404).json({ok:false,error:"intelligence_lesson_not_found"});
      await context.auditService.record({
        actor:req.commsIdentity.actor,role:req.commsIdentity.role,action:"intelligence_lesson_disposition_recorded",
        objectType:"intelligence_lesson",objectId:lessonId,requestId:req.id || null,details:{disposition,changed:result.changed},
      });
      return res.json({ok:true,lesson:result});
    } catch (error) { next(error); }
  });

  router.get("/intelligence/competence-control/:channel", permit("manage_autonomy"), async (req,res,next) => {
    try {
      const context=contextProvider();
      const cell={channel:req.params.channel,intent:req.query.intent,risk:req.query.risk,policyVersion:req.query.policyVersion};
      if (!validCompetenceCell(cell)) throw new CommsHubError(400,"intelligence_competence_cell_invalid","Provide an exact channel, intent, risk band and policy version.");
      res.set("Cache-Control","no-store");
      if (context.config.intelligenceCompetenceGateEnabled!==true) return res.json({ok:true,enabled:false});
      const assessment=await readCompetenceControl(context.d1,cell);
      return res.json({ok:true,enabled:true,cell,assessment});
    } catch(error) {next(error);}
  });

  router.get("/intelligence/circuit-breakers/:channel", permit("manage_autonomy"), async (req, res, next) => {
    try {
      const context = contextProvider(), channel = req.params.channel;
      if (!BREAKER_CHANNELS.includes(channel)) throw new CommsHubError(400,"intelligence_channel_invalid","Unsupported channel.");
      if (context.config.intelligenceCircuitBreakerEnabled !== true) return res.json({ok:true, enabled:false});
      const evidenceAvailable = context.config.intelligenceLedgerEnabled === true && context.config.intelligenceShadowEnabled === true;
      const state = evidenceAvailable ? await context.operationsRepository.intelligenceCriticalHarm({serviceKey:"comms_hub",channel}) : {available:false};
      res.set("Cache-Control","no-store");
      return res.json({ok:true, enabled:true, state});
    } catch (error) { next(error); }
  });

  router.post("/intelligence/circuit-breakers/:channel/release", permit("manage_autonomy"), async (req, res, next) => {
    try {
      const context = contextProvider(), channel = req.params.channel;
      if (req.commsIdentity.role !== "admin") throw new CommsHubError(403,"comms_hub_forbidden","Only an administrator can release a reviewed critical breach.");
      if (context.config.intelligenceCircuitBreakerEnabled !== true || context.config.intelligenceLedgerEnabled !== true
          || context.config.intelligenceShadowEnabled !== true) return res.status(409).json({ok:false,error:"intelligence_breaker_disabled"});
      const incidentToken = boundedId(req.body?.incidentToken, "brk");
      if (!BREAKER_CHANNELS.includes(channel) || !incidentToken || req.body?.reviewConfirmed !== true
          || Object.keys(req.body || {}).some(key => !["incidentToken","reviewConfirmed"].includes(key))) {
        throw new CommsHubError(400,"intelligence_breaker_release_invalid","An exact reviewed incident token is required.");
      }
      const state = await context.operationsRepository.intelligenceCriticalHarm({serviceKey:"comms_hub",channel});
      if (!state.available || !state.critical || state.incidentToken !== incidentToken) {
        return res.status(409).json({ok:false,error:"intelligence_breaker_state_changed"});
      }
      // Audit is the release authority. A new harm changes the token, so even
      // a concurrent release cannot clear an incident that was not reviewed.
      await context.auditService.record({
        actor:req.commsIdentity.actor, role:req.commsIdentity.role, action:"intelligence_breaker_released",
        objectType:"intelligence_breaker", objectId:`comms_hub/${channel}`, requestId:req.id || null,
        details:{incidentToken,reviewConfirmed:true},
      });
      const current = await context.operationsRepository.intelligenceCriticalHarm({serviceKey:"comms_hub",channel});
      return res.json({ok:true, state:current, released:current.available === true && current.critical === null});
    } catch (error) { next(error); }
  });

  router.get("/workers/health", permit("read_metrics"), async (_req, res, next) => {
    try {
      const health = await contextProvider().workerHeartbeatService.getHealth();
      return res.status(health.overall === "stale" ? 503 : 200).json({
        ok: health.overall !== "stale",
        service: "comms-hub",
        health: { ...health, revision: process.env.KOYEB_GIT_SHA || null },
      });
    } catch (error) { next(error); }
  });

  router.get("/notifications", permit("read_notifications"), async (req, res, next) => {
    try {
      const notifications = await contextProvider().notificationService.list({
        actor: req.commsIdentity.actor,
        includeOwnerSystem: canReadOwnerSystemNotifications(req.commsIdentity),
        status: String(req.query.status || "unread"),
        limit: Number(req.query.limit || 100),
      });
      return res.json({ ok: true, notifications });
    }
    catch (error) { next(error); }
  });

  router.patch("/notifications/:id", permit("read_notifications"), async (req, res, next) => {
    try {
      const notification = await contextProvider().notificationService.mark({
        id: req.params.id,
        actor: req.commsIdentity.actor,
        includeOwnerSystem: canReadOwnerSystemNotifications(req.commsIdentity),
        status: req.body?.status || "read",
      });
      return res.json({ ok: true, notification });
    }
    catch (error) { next(error); }
  });

  router.post("/notifications/:id/email/reconcile", permit("manage_workflows"), async (req, res, next) => {
    try {
      const id = boundedId(req.params.id, "ntf");
      if (!id) throw new CommsHubError(400, "notification_id_invalid", "Notification ID is invalid.");
      const notification = await contextProvider().notificationService.reconcileEmail({
        id,
        outcome: String(req.body?.outcome || "").trim().toLowerCase(),
        providerMessageId: String(req.body?.providerMessageId || "").trim().slice(0, 500) || null,
        actor: authenticatedActor(req),
      });
      return res.json({ ok: true, notification });
    } catch (error) { next(error); }
  });

  router.put("/credentials/:key", permit("manage_credentials"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, credential: await contextProvider().credentialVaultService.put({ key: req.params.key, ...req.body }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.put("/credentials/:key/oauth", permit("manage_credentials"), async (req, res, next) => {
    try { return res.status(201).json({ ok: true, credential: await contextProvider().credentialVaultService.putOAuth({ key: req.params.key, ...req.body }, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.post("/credentials/:key/oauth/refresh", permit("manage_credentials"), async (req, res, next) => {
    try { const token = await contextProvider().credentialVaultService.getOAuthAccessToken(req.params.key, { forceRefresh: true }, req.commsIdentity); return res.json({ ok:
       true, token: { tokenType: token.tokenType, scopes: token.scopes, expiresAt: token.expiresAt } }); }
    catch (error) { next(error); }
  });

  router.delete("/credentials/:key", permit("manage_credentials"), async (req, res, next) => {
    try { return res.json({ ok: true, credential: await contextProvider().credentialVaultService.disable(req.params.key, req.commsIdentity) }); }
    catch (error) { next(error); }
  });

  router.get("/ui/bootstrap", permit("read_queue"), async (req, res, next) => {
    try {
      const [queue, notifications] = await Promise.all([
        contextProvider().operationsService.queue({ limit: 50 }, req),
        contextProvider().notificationService.list({
          actor: req.commsIdentity.actor,
          includeOwnerSystem: canReadOwnerSystemNotifications(req.commsIdentity),
          status: "unread",
          limit: 20,
        }),
      ]);
      return res.json({
        ok: true, apiVersion: 1,
        responsiveContract: {
          minimumWidth: 320, pagination: "cursor",
          actions: ["assign", "status", "tag", "note", "reply", "social-reply", "social-moderation", "takeover"],
        },
        identity: req.commsIdentity, queue, notifications,
      });
    }
    catch (error) { next(error); }
  });

  return router;
}

export default createCommsHubRouter();
async function readIntelligenceShadow(active, period) {
  try {
    return await active.metricsService.getIntelligenceShadow?.(period) || { mode: "unavailable" };
  } catch {
    return { mode: "unavailable", changesApplied: 0 };
  }
}

