import express from "express";
import { runPodcastPipeline } from "./runPodcastPipeline.js";
import { sanitizeSessionId } from "../shared/utils/sessionId.js";
import { requestDedupe } from "../shared/utils/requestDedupe.js";
import { getPublicJobFresh, beginJob, completeJob, failJob } from "../shared/utils/jobStore.js";
import { validateBody, podcastRunBodySchema } from "../shared/utils/requestSchemas.js";
import { info, error } from "../../logger.js";
import { getPodcastRuntimeReadiness } from "./readiness.js";
import { confirmedPodcastRssReceipt, podcastPipelineSucceeded } from "./pipelineOutcome.js";

const router = express.Router();

async function sendReadiness(_req, res) {
  try {
    const report = await getPodcastRuntimeReadiness();
    return res.status(report.ready ? 200 : 503).json({ ok: report.ready, ...report });
  } catch (err) {
    error("podcast.readiness.error", { code: err?.code || "UNKNOWN" });
    return res.status(503).json({ ok: false, ready: false, status: "blocked", errorCode: "PODCAST_READINESS_ERROR" });
  }
}

router.get("/readiness", sendReadiness);
router.post("/readiness", sendReadiness);

function sendRouteError(req, res, err, fallbackMessage = "Internal error") {
  const statusCode = Number(err?.statusCode) || 500;
  const requestId = req?.id || req?.headers?.["x-request-id"] || null;
  const publicMessage = statusCode >= 500 ? fallbackMessage : err?.message || fallbackMessage;
  return res.status(statusCode).json({ ok: false, error: publicMessage, requestId });
}

router.post("/run", requestDedupe("podcast:run"), async (req, res) => {
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    const parsed = validateBody(podcastRunBodySchema, body);
    if (!parsed.ok) {
      return res.status(400).json({ ok: false, error: parsed.error });
    }

    const payload = parsed.data;
    const sessionId = sanitizeSessionId(
      payload.sessionId || payload.data?.sessionId || `TT-${new Date().toISOString().slice(0, 10)}`,
      "TT"
    );
    const eventId = req.idempotencyKey || null;
    const existingJob = await getPublicJobFresh("podcast", sessionId);

    // A completed episode is immutable for its canonical session ID. A retry
    // must not regenerate audio or publish a second RSS entry.
    if (existingJob?.status === "completed" && podcastPipelineSucceeded(existingJob.result)) {
      return res.status(200).json({
        ok: true,
        duplicateJob: true,
        alreadyPublished: true,
        sessionId,
        status: "completed",
        statusUrl: `/podcast/status/${encodeURIComponent(sessionId)}`,
        message: "Podcast episode already completed; no new publication started.",
        job: existingJob,
      });
    }

    // Never regenerate a previously published episode to repair its site or
    // contribution hand-off. Unknown receipt identity requires reconciliation
    // too; neither is permission to create a second paid audio/render.
    if (existingJob?.result?.rss?.ok === true) {
      const confirmed = confirmedPodcastRssReceipt(existingJob.result, sessionId);
      return res.status(409).json({
        ok: false, duplicateJob: true, alreadyPublished: confirmed, reconciliationRequired: true,
        retryable: false, reason: confirmed ? "PODCAST_PUBLICATION_RECONCILIATION_REQUIRED" : "PODCAST_PUBLICATION_RECEIPT_UNVERIFIED",
        sessionId, status: existingJob.status, statusUrl: `/podcast/status/${encodeURIComponent(sessionId)}`,
      });
    }

    if (existingJob && ["queued", "running"].includes(existingJob.status)) {
      return res.status(202).json({
        ok: true,
        duplicateJob: true,
        sessionId,
        status: existingJob.status,
        statusUrl: `/podcast/status/${encodeURIComponent(sessionId)}`,
        message: "Podcast pipeline already running for this session.",
        job: existingJob,
      });
    }

    const readiness = await getPodcastRuntimeReadiness();
    if (!readiness.ready) {
      return res.status(503).json({
        ok: false,
        error: "Podcast dependencies are not ready",
        readiness,
      });
    }

    info("api.podcast.start", { sessionId, eventId });

    const { started, job } = beginJob("podcast", sessionId, {
      eventId,
      route: "podcast.run",
    });

    if (!started) {
      return res.status(202).json({
        ok: true,
        duplicateJob: true,
        sessionId,
        status: job?.status || "running",
        statusUrl: `/podcast/status/${encodeURIComponent(sessionId)}`,
        message: "Podcast pipeline already running for this session.",
        job,
      });
    }

    void runPodcastPipeline({
      ...payload,
      sessionId,
      targetMinutes: payload.targetMinutes || 65,
    })
      .then((result) => {
        if (!podcastPipelineSucceeded(result)) {
          const failure = new Error(result?.error || result?.reason || "Podcast pipeline did not complete publication");
          failure.code = result?.code || "PODCAST_PIPELINE_INCOMPLETE";
          failJob("podcast", sessionId, failure, { eventId, result });
          error("api.podcast.incomplete", { sessionId, eventId, code: failure.code });
          return;
        }
        completeJob("podcast", sessionId, { eventId, result });
        info("api.podcast.complete", { sessionId, eventId });
      })
      .catch((err) => {
        failJob("podcast", sessionId, err, { eventId });
        error("api.podcast.error", { sessionId, eventId, error: err.message });
      });

    res.status(202).json({
      ok: true,
      sessionId,
      status: "running",
      statusUrl: `/podcast/status/${encodeURIComponent(sessionId)}`,
      message: "Pipeline started. Use the status endpoint or logs to track progress.",
    });
  } catch (err) {
    error("api.podcast.route.fail", {
      requestId: req?.id || req?.headers?.["x-request-id"] || null,
      error: err?.stack || err?.message || String(err),
    });
    return sendRouteError(req, res, err, "Podcast pipeline request failed");
  }
});

router.get("/status/:sessionId", async (req, res) => {
  const sessionId = sanitizeSessionId(req.params.sessionId, "TT");

  try {
    const job = await getPublicJobFresh("podcast", sessionId);

    if (!job) {
      return res.status(404).json({ ok: false, error: "No podcast job found", sessionId });
    }

    return res.json({ ok: true, job });
  } catch (err) {
    error("api.podcast.status.fail", {
      sessionId,
      requestId: req?.id || req?.headers?.["x-request-id"] || null,
      error: err?.stack || err?.message || String(err),
    });
    return sendRouteError(req, res, err, "Podcast job status request failed");
  }
});

router.get("/health", (_req, res) =>
  res.json({ ok: true, service: "podcast", time: new Date().toISOString() })
);

export default router;
