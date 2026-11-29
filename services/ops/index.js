import { readOpenRouterSpendReport, refreshOpenRouterSpendReports } from "./openrouterSpendWorker.js";
import { managementKey } from "./openrouterSpend.js";
import crypto from "node:crypto";
import express from "express";
import { getOperationalExcellenceSnapshot } from "../shared/utils/operationalExcellence.js";
import { getCachedVisualQualityEvidence } from "../blotato/utils/visualQualityEvidence.js";
import { collectPodcastGrowthSnapshot, readLatestPodcastGrowthSnapshot, podcastGrowthReadiness } from "../podcast-growth/organicDiscovery.js";
import { getBookSalesEvidence } from "../podcast-growth/bookSalesEvidence.js";
import { assessAsyncTaskOutcome, extractAsyncStatusUrl, waitForAsyncOperation } from "./asyncOperation.js";
import { getWebsiteAuditReadiness } from "../../audits/utils/websiteAuditReadiness.js";
import {
  classifyOperationDuplicate,
  claimOperationWindow,
  getOperationWindowReceipt,
  operationTaskSucceeded,
  operationWindowNeedsRecovery,
  operationWindowPollStatus,
  OPERATION_RECOVERY_REVISION,
  PODCAST_RECOVERY_REVISION,
  NEWSLETTER_RECOVERY_REVISION,
  persistOperationWindow,
} from "./operationWindowState.js";
import { info, warn } from "../../logger.js";

const router = express.Router();
let podcastGrowthSnapshotInFlight = null;

// Weekly podcast releases poll until the scheduled 14:00 London RSS release,
// so the async job window must outlive the generic six-hour operation timeout.
// Keep this named (not an inline magic number) so the podcast wait contract is
// greppable and can be tuned independently of the default async job timeout.
const PODCAST_RELEASE_TIMEOUT_MS = 32_400_000;

// Suite bearer authentication is applied by routes/index.js before this router.
router.get("/spend/openrouter/daily", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!managementKey()) return res.status(503).json({ ok: false, status: "not_configured", provider: "OpenRouter",
    missing: ["OPENROUTER_MASTER_KEY", "OPENROUTER_MANAGEMENT_API_KEY"] });
  try {
    const report = await readOpenRouterSpendReport(req.query.date);
    if (!report) return res.status(503).json({ ok: false, status: "unavailable", provider: "OpenRouter",
      configured: Boolean(managementKey()), missing: managementKey() ? [] : ["OPENROUTER_MASTER_KEY", "OPENROUTER_MANAGEMENT_API_KEY"] });
    return res.json(report);
  } catch (error) {
    if (/date|YYYY-MM-DD/i.test(error.message)) return res.status(400).json({ ok: false, error: "Invalid report date" });
    return res.status(503).json({ ok: false, status: "storage-unavailable" });
  }
});

// Deterministic free discovery monitoring; suite bearer guard is upstream.
router.get("/podcast-growth/status", (_req, res) => {
  res.set("Cache-Control", "no-store");
  return res.json(podcastGrowthReadiness());
});

router.get("/podcast-growth/latest", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  const snapshot = await readLatestPodcastGrowthSnapshot();
  if (!snapshot) return res.status(404).json({ ok: false, status: "unavailable", reason: "no-persisted-podcast-growth-snapshot" });
  return res.json({ ok: true, snapshot });
});

router.get("/podcast-growth/book-sales-evidence", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  const evidence = await getBookSalesEvidence();
  return res.json({ ok: evidence.status !== "unavailable", evidence });
});

router.post("/podcast-growth/snapshot", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    // Collapse concurrent triggers within this process; the dated private R2
    // snapshot is the durable same-day checkpoint across sequential workers.
    if (!podcastGrowthSnapshotInFlight) {
      const job = collectPodcastGrowthSnapshot();
      podcastGrowthSnapshotInFlight = job;
      void job.finally(() => {
        if (podcastGrowthSnapshotInFlight === job) podcastGrowthSnapshotInFlight = null;
      }).catch(() => {});
    }
    const snapshot = await podcastGrowthSnapshotInFlight;
    return res.status(snapshot.status === "unavailable" || snapshot.persisted === false ? 503 : 200)
      .json({ ok: snapshot.status !== "unavailable" && snapshot.persisted !== false, snapshot });
  } catch (error) {
    warn("ops.podcast_growth.failed", { message: error.message });
    return res.status(503).json({ ok: false, status: "unavailable", reason: "podcast-growth-snapshot-failed" });
  }
});

router.post("/spend/openrouter/refresh", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const result = await refreshOpenRouterSpendReports();
    return res.status(result.ok ? 200 : 503).json(result);
  } catch {
    return res.status(503).json({ ok: false, status: "analytics-or-storage-unavailable" });
  }
});

function normalise(value) {
  return value === undefined || value === null ? "" : String(value).trim();
}

function booleanEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === "") return fallback;
  return ["1", "true", "yes", "y", "on"].includes(String(raw).trim().toLowerCase());
}

function integerEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number(process.env[name]);
  const value = Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
  return Math.max(min, Math.min(max, value));
}

function envPresent(name) {
  const value = normalise(process.env[name]);
  if (!value) return false;
  return !/^\{\{\s*secret\.[^}]+\}\}$/i.test(value);
}

function requestMeta(req, stage) {
  return {
    stage,
    service: normalise(req.query.service) || "suite",
    sourceJob: normalise(req.query.sourceJob) || normalise(req.get?.("x-trigger-source-job")) || null,
    sourceGroup: normalise(req.query.sourceGroup) || null,
    targetPath: normalise(req.query.targetPath) || normalise(req.get?.("x-trigger-source-path")) || null,
    offsetMinutes: normalise(req.query.offsetMinutes) || normalise(req.get?.("x-trigger-offset-minutes")) || null,
    deep: booleanEnvFromValue(req.query.deep, false),
  };
}

function booleanEnvFromValue(value, fallback = false) {
  const raw = normalise(value);
  if (!raw) return fallback;
  return ["1", "true", "yes", "y", "on"].includes(raw.toLowerCase());
}

const SERVICE_ENV_HINTS = {
  zernio: [["ZERNIO_META_API_KEY", "ZERNIO_API_KEY"]],
  blotato: [["BLOTATO_API_KEY", "Blotato_API_key"]],
  audits: [["R2_BUCKET_AUDITS"]],
  podcast: [["R2_BUCKET_PODCAST"]],
  rss: [["R2_BUCKET_RAW_TEXT"]],
  blog: [["R2_BUCKET_BLOG"]],
  outreach: [],
};

function buildChecks(meta) {
  const envNames = SERVICE_ENV_HINTS[meta.service] || [];
  const checks = [
    { name: "process", ok: true, detail: "AIMS process is responding." },
    { name: "targetPath", ok: Boolean(meta.targetPath), detail: meta.targetPath || "No target path supplied by scheduler." },
  ];

  for (const names of envNames) {
    const configuredName = names.find((name) => envPresent(name));
    checks.push({
      name: `env:${names.join("|")}`,
      ok: Boolean(configuredName),
      detail: configuredName ? `configured:${configuredName}` : "missing-or-placeholder",
    });
  }

  if (meta.service === "audits" && ["/audits/website/run", "/audits/monthly/website"].includes(meta.targetPath)) {
    const readiness = getWebsiteAuditReadiness();
    checks.push(...readiness.checks.map((item) => ({
      name: `website-audit:${item.name}`,
      ok: item.ok,
      detail: item.ok ? "configured" : item.detail,
    })));
  }

  return checks;
}

function responseFor(req, stage) {
  const meta = requestMeta(req, stage);
  const checks = buildChecks(meta);
  const configuredStrict = booleanEnv("AIMS_OPS_PREFLIGHT_STRICT", false);
  const websiteAuditStrict = meta.service === "audits" && ["/audits/website/run", "/audits/monthly/website"].includes(meta.targetPath);
  const strict = configuredStrict || websiteAuditStrict;
  const requiredOk = checks.every((check) => check.ok);

  return {
    statusCode: strict && !requiredOk ? 503 : 200,
    body: {
      ok: strict ? requiredOk : true,
      strict,
      strictReason: websiteAuditStrict ? "website-audit-contract" : (configuredStrict ? "environment" : "warning-only"),
      service: "ops",
      checkedService: meta.service,
      stage,
      readiness: requiredOk ? "ready" : "ready-with-warnings",
      sourceJob: meta.sourceJob,
      sourceGroup: meta.sourceGroup,
      targetPath: meta.targetPath,
      offsetMinutes: meta.offsetMinutes,
      deep: meta.deep,
      checks,
      time: new Date().toISOString(),
    },
  };
}

function sendStage(stage) {
  return (req, res) => {
    const response = responseFor(req, stage);
    res.status(response.statusCode).json(response.body);
  };
}



const operationJobs = new Map();

function operationDelayMs(windowName) {
  const name = String(windowName || "").trim().toLowerCase();
  if (name === "friday-pm") {
    return Math.max(0, Number(process.env.AIMS_OPERATION_FRIDAY_PM_DELAY_MS || 0));
  }
  const isPm = name.endsWith("-pm");
  const envName = isPm ? "AIMS_OPERATION_PM_DELAY_MS" : "AIMS_OPERATION_AM_DELAY_MS";
  const fallback = isPm ? 600_000 : 300_000;
  return Math.max(0, Number(process.env[envName] || fallback));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms || 0))));
}

function operationJobId(windowName) {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  return `${date}:${windowName}`;
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    executionId: job.executionId || null,
    window: job.window,
    status: job.status,
    attempt: Math.max(1, Number(job.attempt || 1)),
    recovery: Boolean(job.recovery),
    recoveryRevision: job.recoveryRevision || null,
    revisionRecovery: Boolean(job.revisionRecovery),
    recoveredFromExecutionId: job.recoveredFromExecutionId || null,
    terminal: ["completed", "completed-with-failures", "failed"].includes(job.status),
    updatedAt: job.updatedAt || job.startedAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    currentTask: job.currentTask || null,
    delayMs: job.delayMs,
    results: job.results,
    failures: job.failures,
  };
}

const OPERATION_WINDOWS = Object.freeze({
  "monday-am": [
    ["rss-rewrite", "/rss/rewrite", { batchSize: 5 }],
    ["blotato-am", "/blotato/autoshorts/schedule", {}],
    ["zernio-monday", "/zernio/daily/monday", {}],
    ["blog-social", "/blog/social/daily/build", {}, null, false, "rss-rewrite"],
    ["zernio-blog-social", "/zernio/blog-rss/daily", {}, null, false, "blog-social"],
    ["blotato-pm", "/blotato/shorts/news-insight/schedule", {}],
    ["newsletter-generate", "/newsletter/generate", { profileId: "ai-edge" }, "newsletter"],
    ["newsletter-readiness", "/newsletter/readiness", { profileId: "ai-edge" }, "newsletter", false, "newsletter-generate"],
    ["newsletter-send", "/newsletter/send", { profileId: "ai-edge" }, "newsletter", false, "newsletter-readiness"],
    ["weekly-blog", "/blog/weekly/build", {}, null, false, "rss-rewrite"],
    ["zernio-ebooks", "/zernio/ebooks/weekly", { dryRun: false, profileName: "Default", accountId: "ALL", usePodcastFeaturedBook: true }, null, true],
    ["zernio-quiz", "/zernio/quiz/weekly", {}],
  ],
  "tuesday-am": [
    ["rss-rewrite", "/rss/rewrite", { batchSize: 5 }],
    ["blotato-am", "/blotato/autoshorts/schedule", {}],
    ["zernio-tuesday", "/zernio/daily/tuesday", {}],
    ["blog-social", "/blog/social/daily/build", {}, null, false, "rss-rewrite"],
    ["zernio-blog-social", "/zernio/blog-rss/daily", {}, null, false, "blog-social"],
    ["blotato-pm", "/blotato/shorts/model-verdict/schedule", {}],
    ["newsletter-generate", "/newsletter/generate", { profileId: "ai-edge" }, "newsletter"],
    ["newsletter-readiness", "/newsletter/readiness", { profileId: "ai-edge" }, "newsletter", false, "newsletter-generate"],
    ["newsletter-send", "/newsletter/send", { profileId: "ai-edge" }, "newsletter", false, "newsletter-readiness"],
  ],
  "wednesday-am": [
    ["rss-rewrite", "/rss/rewrite", { batchSize: 5 }],
    ["blotato-am", "/blotato/autoshorts/schedule", {}],
    ["zernio-wednesday", "/zernio/daily/wednesday", {}],
    ["blog-social", "/blog/social/daily/build", {}, null, false, "rss-rewrite"],
    ["zernio-blog-social", "/zernio/blog-rss/daily", {}, null, false, "blog-social"],
    ["blotato-pm", "/blotato/shorts/ai-at-work/schedule", {}],
    ["newsletter-generate", "/newsletter/generate", { profileId: "ai-edge" }, "newsletter"],
    ["newsletter-readiness", "/newsletter/readiness", { profileId: "ai-edge" }, "newsletter", false, "newsletter-generate"],
    ["newsletter-send", "/newsletter/send", { profileId: "ai-edge" }, "newsletter", false, "newsletter-readiness"],
  ],
  "thursday-am": [
    ["rss-rewrite", "/rss/rewrite", { batchSize: 5 }],
    ["blotato-am", "/blotato/autoshorts/schedule", {}],
    ["zernio-thursday", "/zernio/daily/thursday", {}],
    ["blog-social", "/blog/social/daily/build", {}, null, false, "rss-rewrite"],
    ["zernio-blog-social", "/zernio/blog-rss/daily", {}, null, false, "blog-social"],
    ["blotato-pm", "/blotato/shorts/reality-check/schedule", {}],
    ["newsletter-generate", "/newsletter/generate", { profileId: "ai-edge" }, "newsletter"],
    ["newsletter-readiness", "/newsletter/readiness", { profileId: "ai-edge" }, "newsletter", false, "newsletter-generate"],
    ["newsletter-send", "/newsletter/send", { profileId: "ai-edge" }, "newsletter", false, "newsletter-readiness"],
  ],
  "friday-am": [
    ["rss-rewrite", "/rss/rewrite", { batchSize: 5 }],
    ["blotato-am", "/blotato/autoshorts/schedule", {}],
    ["zernio-friday", "/zernio/daily/friday", {}],
    // Start all four paid weekend video lanes before newsletter and artwork QA work;
    // independent deferred tasks are reconciled at the end of the window.
    ["blotato-saturday-am", "/blotato/weekend/saturday/am/schedule", {}],
    ["blotato-saturday-pm", "/blotato/weekend/saturday/pm/schedule", {}],
    ["blotato-sunday-am", "/blotato/weekend/sunday/am/schedule", {}],
    ["blotato-sunday-pm", "/blotato/weekend/sunday/pm/schedule", {}],
    ["zernio-saturday", "/zernio/daily/saturday", {}],
    ["zernio-sunday", "/zernio/daily/sunday", {}],
    ["blog-social", "/blog/social/daily/build", {}, null, false, "rss-rewrite"],
    ["zernio-blog-social", "/zernio/blog-rss/daily", {}, null, false, "blog-social"],
    ["blotato-pm", "/blotato/shorts/ai-playbook/schedule", {}],
    ["newsletter-generate", "/newsletter/generate", { profileId: "ai-edge" }, "newsletter"],
    ["newsletter-readiness", "/newsletter/readiness", { profileId: "ai-edge" }, "newsletter", false, "newsletter-generate"],
    ["newsletter-send", "/newsletter/send", { profileId: "ai-edge" }, "newsletter", false, "newsletter-readiness"],
    ["newsletter-weekend-prepare", "/newsletter/weekend/prepare", {}, "newsletter"],

  ],
  "friday-pm": [
    ["podcast-readiness", "/podcast/readiness", {}],
    ["podcast", "/podcast/run", {}, null, false, "podcast-readiness"],
  ],
});

function assertContentOperationWindows() {
  for (const [windowName, tasks] of Object.entries(OPERATION_WINDOWS)) {
    const names = tasks.map((task) => task[0]);
    const paths = tasks.map((task) => task[1]);
    if (new Set(names).size !== names.length) {
      throw new Error(`${windowName} contains duplicate task names`);
    }
    if (new Set(paths).size !== paths.length) {
      throw new Error(`${windowName} contains duplicate task paths`);
    }
  }

  const weekdayWindows = ["monday-am", "tuesday-am", "wednesday-am", "thursday-am", "friday-am"];
  for (const windowName of weekdayWindows) {
    const tasks = OPERATION_WINDOWS[windowName] || [];
    const paths = tasks.map((task) => task[1]);
    const blogBuildIndex = paths.indexOf("/blog/social/daily/build");
    const zernioBlogIndex = paths.indexOf("/zernio/blog-rss/daily");
    if (blogBuildIndex < 0 || zernioBlogIndex !== blogBuildIndex + 1) {
      throw new Error(`${windowName} must run /zernio/blog-rss/daily immediately after /blog/social/daily/build`);
    }
    if (tasks[blogBuildIndex]?.[5] !== "rss-rewrite") {
      throw new Error(`${windowName} blog-social build must depend on rss-rewrite`);
    }
    if (tasks[zernioBlogIndex]?.[5] !== "blog-social") {
      throw new Error(`${windowName} Zernio blog handoff must depend on blog-social`);
    }

    const newsletterReadinessIndex = paths.indexOf("/newsletter/readiness");
    const newsletterGenerateIndex = paths.indexOf("/newsletter/generate");
    const newsletterSendIndex = paths.indexOf("/newsletter/send");
    if (newsletterGenerateIndex < 0 || newsletterReadinessIndex !== newsletterGenerateIndex + 1 || newsletterSendIndex !== newsletterReadinessIndex + 1) {
      throw new Error(`${windowName} must run newsletter generate -> readiness -> send in order`);
    }
    if (tasks[newsletterGenerateIndex]?.[5] || tasks[newsletterReadinessIndex]?.[5] !== "newsletter-generate" || tasks[newsletterSendIndex]?.[5] !== "newsletter-readiness") {
      throw new Error(`${windowName} newsletter generation must be independent, then readiness must gate delivery`);
    }

    const blotatoAmTask = tasks.find((task) => task[0] === "blotato-am");
    const blotatoPmTask = tasks.find((task) => task[0] === "blotato-pm");
    if (blotatoAmTask?.[5] || blotatoPmTask?.[5]) {
      throw new Error(`${windowName} Blotato slots must not be suppressed by another content lane`);
    }

    const rssIndex = paths.indexOf("/rss/rewrite");
    const blotatoAmIndex = paths.indexOf("/blotato/autoshorts/schedule");
    const blotatoPmIndex = tasks.findIndex((task) => task[0] === "blotato-pm");
    const dailyZernioIndex = tasks.findIndex((task) => /^zernio-(?:monday|tuesday|wednesday|thursday|friday)$/.test(task[0]));
    if (rssIndex !== 0 || blotatoAmIndex !== 1 || dailyZernioIndex !== 2) {
      throw new Error(`${windowName} must prepare the AM Blotato slot and current-day Zernio slot immediately after rss-rewrite`);
    }
    if (blotatoPmIndex <= zernioBlogIndex) {
      throw new Error(`${windowName} must finish the blog-social build before the later Blotato PM slot`);
    }

    const dailyZernio = tasks[dailyZernioIndex];
    if (dailyZernio?.[5]) {
      throw new Error(`${windowName} ${dailyZernio[0]} must not be suppressed by another content lane`);
    }

  }

  const mondayPaths = OPERATION_WINDOWS["monday-am"].map((task) => task[1]);
  for (const required of ["/zernio/daily/monday", "/zernio/ebooks/weekly", "/zernio/quiz/weekly"]) {
    if (!mondayPaths.includes(required)) throw new Error(`monday-am missing required content task ${required}`);
  }
  if (mondayPaths.includes("/zernio/mini-series/weekly")) {
    throw new Error("monday-am must not duplicate the mini-series already owned by the Monday Zernio lane");
  }
  const mondayWeeklyBlog = OPERATION_WINDOWS["monday-am"].find((task) => task[0] === "weekly-blog");
  if (mondayWeeklyBlog?.[5] !== "rss-rewrite") {
    throw new Error("monday-am weekly blog must depend on rss-rewrite");
  }

  const thursdayPaths = OPERATION_WINDOWS["thursday-am"].map((task) => task[1]);
  if (!thursdayPaths.includes("/zernio/daily/thursday")) throw new Error("thursday-am missing Zernio Thursday lane/podcast promo trigger");

  const fridayAmPaths = OPERATION_WINDOWS["friday-am"].map((task) => task[1]);
  for (const required of ["/zernio/daily/saturday", "/zernio/daily/sunday", "/blotato/shorts/ai-playbook/schedule",
    "/blotato/weekend/saturday/am/schedule", "/blotato/weekend/saturday/pm/schedule",
    "/blotato/weekend/sunday/am/schedule", "/blotato/weekend/sunday/pm/schedule"]) {
    if (!fridayAmPaths.includes(required)) throw new Error(`friday-am missing required scheduled-content task ${required}`);
  }

  const fridayPmTasks = OPERATION_WINDOWS["friday-pm"];
  const fridayPmPaths = fridayPmTasks.map((task) => task[1]);
  if (fridayPmPaths.length !== 2 || fridayPmPaths[0] !== "/podcast/readiness" || fridayPmPaths[1] !== "/podcast/run") {
    throw new Error("friday-pm must contain only podcast readiness followed by /podcast/run");
  }
  if (fridayPmTasks[1]?.[5] !== "podcast-readiness") {
    throw new Error("friday-pm podcast run must depend on podcast-readiness");
  }
}

assertContentOperationWindows();

function operationNewsletterEnabled() {
  return booleanEnv("AIMS_OPERATION_NEWSLETTER_ENABLED", true);
}

function operationOutreachEnabled() {
  // MAST is the only scheduler: Guest Article runs on Monday, Wednesday and Friday at 09:00 Europe/London.
  return booleanEnv("AIMS_OPERATION_OUTREACH_ENABLED", false);
}

function localWeekStartDate() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

const ASYNC_TASK_ROUTES = Object.freeze({
  "/rss/rewrite": { statusBase: "/rss/jobs", lane: "rewrite" },
  "/blog/social/daily/build": { statusBase: "/blog/social/jobs", lane: "daily-build" },
  "/zernio/blog-rss/daily": { statusBase: "/zernio/jobs", lane: "blog-rss-daily" },
  "/blog/weekly/build": { statusBase: "/blog/weekly/jobs", lane: "weekly-build" },
  "/newsletter/weekend/prepare": { statusBase: "/newsletter/jobs", lane: "weekend-prepare" },
  "/newsletter/generate": { statusBase: "/newsletter/jobs", lane: "generate" },
  "/zernio/ebooks/weekly": { statusBase: "/zernio/jobs", lane: "ebooks-weekly" },
  "/zernio/quiz/weekly": { statusBase: "/zernio/jobs", lane: "quiz-weekly" },
  "/zernio/daily/monday": { statusBase: "/zernio/jobs", lane: "daily-monday" },
  "/zernio/daily/tuesday": { statusBase: "/zernio/jobs", lane: "daily-tuesday" },
  "/zernio/daily/wednesday": { statusBase: "/zernio/jobs", lane: "daily-wednesday" },
  "/zernio/daily/thursday": { statusBase: "/zernio/jobs", lane: "daily-thursday" },
  "/zernio/daily/friday": { statusBase: "/zernio/jobs", lane: "daily-friday" },
  "/zernio/daily/saturday": { statusBase: "/zernio/jobs", lane: "daily-saturday" },
  "/zernio/daily/sunday": { statusBase: "/zernio/jobs", lane: "daily-sunday" },
});

function operationToken(value = "") {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 70) || "task";
}

function taskSessionId(job, taskName) {
  if (String(taskName || "").trim().toLowerCase() === "podcast") {
    const londonDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
    return `TT-${londonDate}`;
  }
  const group = String(taskName || "").startsWith("newsletter-") ? "newsletter" : taskName;
  return `ops-${operationToken(job?.window)}-${operationToken(job?.executionId)}-${operationToken(group)}`.slice(0, 150);
}

function asyncStatusUrlFor(path, sessionId) {
  const route = ASYNC_TASK_ROUTES[path];
  if (!route) return null;
  return `${route.statusBase}/${route.lane}/${encodeURIComponent(sessionId)}`;
}

function asyncDispatchPath(path) {
  if (!ASYNC_TASK_ROUTES[path]) return path;
  return `${path}${path.includes("?") ? "&" : "?"}async=true`;
}

function asyncFailureDetails(asyncJob = {}) {
  const payload = asyncJob?.payload && typeof asyncJob.payload === "object" ? asyncJob.payload : {};
  const childJob = payload?.job && typeof payload.job === "object" ? payload.job : payload;
  const childResult = childJob?.result && typeof childJob.result === "object"
    ? childJob.result
    : (payload?.result && typeof payload.result === "object" ? payload.result : {});
  const childError = childJob?.error && typeof childJob.error === "object" ? childJob.error : {};
  const error = normalise(childResult?.error || childError?.message || payload?.error);
  const reason = normalise(childResult?.reason || childError?.code || payload?.reason);
  const status = Number(childResult?.statusCode || childError?.status || payload?.statusCode || 0);
  return {
    ...(error ? { error } : {}),
    ...(reason ? { reason } : {}),
    ...(normalise(childError?.code) ? { errorCode: normalise(childError.code) } : {}),
    ...(Number.isInteger(status) && status >= 400 && status <= 599 ? { status } : {}),
    ...(childResult?.quarantined === true ? { quarantined: true } : {}),
    ...(typeof childResult?.retryable === "boolean" ? { retryable: childResult.retryable } : {}),
    ...(childResult?.nextRetryAt ? { nextRetryAt: childResult.nextRetryAt } : {}),
    ...(childResult?.sourceAssessment ? { sourceAssessment: childResult.sourceAssessment } : {}),
  };
}

async function runInternalTask([name, path, body = {}, feature = null, addWeekStartDate = false], requestContext, job) {
  if (feature === "newsletter" && !operationNewsletterEnabled()) {
    return { name, path, ok: true, skipped: true, reason: "newsletter-disabled-by-configuration" };
  }
  const base = normalise(process.env.AIMS_INTERNAL_BASE_URL) || `http://127.0.0.1:${process.env.PORT || 3000}`;
  const token = normalise(process.env.AIMS_API_KEY) || normalise(requestContext?.authorization).replace(/^Bearer\s+/i, "");
  const sessionId = taskSessionId(job, name);
  const idempotencyKey = `ops:${job?.executionId || job?.id || "run"}:${name}`;
  const payload = { ...body, sessionId };
  if (name === "podcast") {
    payload.targetMinutes = 65;
    payload.date = sessionId.replace(/^TT-/, "");
  }
  // Delivery resolves the latest durable issue for the day. The generator
  // sanitises its storage session ID, so forwarding the raw orchestration ID
  // to readiness/send would point at a non-existent prefix.
  if (name === "newsletter-send") delete payload.sessionId;
  if (ASYNC_TASK_ROUTES[path]) payload.async = true;
  if (addWeekStartDate) payload.weekStartDate = localWeekStartDate();

  // Async-capable child routes must acknowledge quickly. Their actual work is
  // tracked through the status endpoint, so the dispatch timeout is deliberately
  // shorter than the child-job timeout and avoids Node's five-minute header limit.
  const dispatchTimeoutMs = ASYNC_TASK_ROUTES[path]
    ? Math.max(15_000, Number(process.env.AIMS_OPERATION_DISPATCH_TIMEOUT_MS || 120_000))
    : Math.max(30_000, Number(process.env.AIMS_OPERATION_TASK_TIMEOUT_MS || 900_000));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("operation-dispatch-timeout")), dispatchTimeoutMs);
  timeout.unref?.();
  const heartbeatIntervalMs = integerEnv("AIMS_OPERATION_HEARTBEAT_MS", 60_000, { min: 15_000, max: 10 * 60_000 });
  let lastHeartbeatMs = Date.now();
  const heartbeat = () => {
    const now = Date.now();
    if (now - lastHeartbeatMs < heartbeatIntervalMs) return;
    lastHeartbeatMs = now;
    job.updatedAt = new Date(now).toISOString();
    void persistOperationWindow(job).catch((heartbeatError) => {
      warn("ops.window.heartbeat_failed", {
        jobId: job.id,
        executionId: job.executionId,
        task: name,
        error: heartbeatError?.message || String(heartbeatError),
      });
    });
  };
  try {
    const response = await fetch(`${base.replace(/\/+$/, "")}${asyncDispatchPath(path)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-idempotency-key": idempotencyKey,
        "x-operation-execution-id": job?.executionId || "",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await response.text();
    let result = null;
    try { result = text ? JSON.parse(text) : null; } catch { result = text.slice(0, 1000); }

    if (response.ok && response.status === 202) {
      // If an idempotent acknowledgement was replayed by middleware, it may not
      // contain the original body. The canonical route and deterministic session
      // still let the orchestrator recover and poll the real child job.
      // The operation window owns the canonical route contract. Prefer its
      // route map over a child-provided URL so a stale or malformed service
      // acknowledgement cannot send polling to a non-existent endpoint.
      const statusUrl = asyncStatusUrlFor(path, sessionId) || extractAsyncStatusUrl(result);
      if (!statusUrl) {
        return {
          name,
          path,
          ok: false,
          status: 502,
          acceptedStatus: response.status,
          result,
          sessionId,
          error: "async-operation-status-url-missing",
        };
      }

      const asyncJob = await waitForAsyncOperation({
        baseUrl: base,
        statusUrl,
        token,
        pollIntervalMs: Math.max(1_000, Number(process.env.AIMS_OPERATION_ASYNC_POLL_INTERVAL_MS || 15_000)),
        timeoutMs: Math.max(60_000, Number(process.env.AIMS_OPERATION_ASYNC_JOB_TIMEOUT_MS || 21_600_000), name === "podcast" ? PODCAST_RELEASE_TIMEOUT_MS : 0),
        requestTimeoutMs: Math.max(5_000, Number(process.env.AIMS_OPERATION_ASYNC_REQUEST_TIMEOUT_MS || 60_000)),
        maxConsecutiveErrors: Math.max(1, Number(process.env.AIMS_OPERATION_ASYNC_MAX_POLL_ERRORS || 8)),
        notFoundGraceMs: Math.max(0, Number(process.env.AIMS_OPERATION_ASYNC_NOT_FOUND_GRACE_MS || 120_000)),
        onPoll: heartbeat,
        expectedEventId: name === "podcast" ? idempotencyKey : null,
      });

      const taskOutcome = assessAsyncTaskOutcome(path, asyncJob);
      const failureDetails = taskOutcome.ok ? {} : asyncFailureDetails(asyncJob);

      const taskResult = {
        name,
        path,
        ok: taskOutcome.ok,
        status: taskOutcome.ok ? 200 : (failureDetails.status || 500),
        acceptedStatus: response.status,
        result,
        sessionId,
        statusUrl: asyncJob.statusUrl,
        asyncStatus: asyncJob.status,
        asyncPolls: asyncJob.polls,
        asyncPollErrors: asyncJob.pollErrors,
        asyncJob: asyncJob.payload,
        warning: taskOutcome.warning || undefined,
        nonRetryablePartialPublication: taskOutcome.nonRetryablePartialPublication || undefined,
        publicationIssues: taskOutcome.issues || undefined,
        ...failureDetails,
      };
      if (taskResult.ok && !operationTaskSucceeded(taskResult)) {
        return { ...taskResult, ok: false, status: 424,
          reason: "content-task-completion-unverified", retryable: true };
      }
      return taskResult;
    }

    const resultFailed = Boolean(
      result
      && typeof result === "object"
      && (
        result.ok === false
        || result.failed === true
        || result.partialFailure === true
        || result.quarantined === true
      )
    );
    const taskResult = { name, path, ok: response.ok && !resultFailed,
      status: response.status, result, sessionId };
    if (taskResult.ok && !operationTaskSucceeded(taskResult)) {
      return { ...taskResult, ok: false, status: 424,
        reason: "content-task-completion-unverified", retryable: true };
    }
    return taskResult;
  } catch (error) {
    return {
      name,
      path,
      ok: false,
      sessionId,
      error: error?.name === "AbortError" || controller.signal.aborted
        ? "operation-dispatch-timeout"
        : (error?.message || String(error)),
      errorCode: error?.code || null,
    };
  } finally {
    clearTimeout(timeout);
  }
}

router.get("/windows", (_req, res) => {
  res.json({
    ok: true,
    service: "ops",
    newsletterEnabled: operationNewsletterEnabled(),
    outreachEnabled: operationOutreachEnabled(),
    windows: Object.fromEntries(Object.entries(OPERATION_WINDOWS).map(([key, tasks]) => [key, {
      delayMs: operationDelayMs(key),
      tasks: tasks.map(([name, path, _body, feature, _addWeekStartDate, dependsOn]) => ({
        name,
        path,
        dependsOn: dependsOn || null,
        enabled: feature === "newsletter" ? operationNewsletterEnabled() : feature === "outreach" ? operationOutreachEnabled() : true,
      })),
    }])),
  });
});

// Social provider jobs are deliberately sequential. A Blotato render is paid
// work and must complete before the next social stage can advance. Running
// them as detached background tasks made the operation window harder to reason
// about and allowed stale/replayed executions to overlap provider work.
const DEFERRED_OPERATION_TASKS = new Set([
  "blotato-saturday-am",
  "blotato-saturday-pm",
  "blotato-sunday-am",
  "blotato-sunday-pm",
]);

async function executeOperationWindow(job, tasks, req) {
  job.status = "running";
  job.updatedAt = new Date().toISOString();
  await persistOperationWindow(job);
  const pendingTasks = new Map();
  const resumeResults = new Map(
    (Array.isArray(job.resumeResults) ? job.resumeResults : [])
      .filter(operationTaskSucceeded)
      .map((result) => [result.name, result])
  );
  let executedTaskCount = 0;
  // Capture the only request value needed by delayed background work before
  // the HTTP request lifecycle ends.
  const requestContext = { authorization: normalise(req.get?.("authorization")) };

  const operationDependencyReady = (dependency) => operationTaskSucceeded(dependency);

  const settlePendingTask = async (taskName) => {
    const pending = pendingTasks.get(taskName);
    if (!pending) return [...job.results].reverse().find((item) => item.name === taskName) || null;

    job.currentTask = {
      name: `join:${taskName}`,
      path: pending.path,
      background: true,
      pendingTasks: [...pendingTasks.keys()],
    };
    job.updatedAt = new Date().toISOString();
    const result = await pending.promise;
    pendingTasks.delete(taskName);
    job.results[pending.resultIndex] = result;
    if (!result.ok) job.failures += 1;
    job.updatedAt = new Date().toISOString();
    await persistOperationWindow(job);
    return result;
  };

  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index];
    const [taskName, taskPath, _taskBody, _feature, _addWeekStartDate, dependsOn] = task;
    const resumedResult = resumeResults.get(taskName);
    if (resumedResult) {
      job.results.push({
        ...resumedResult,
        resumed: true,
        recoveredFromExecutionId: job.recoveredFromExecutionId || null,
      });
      job.updatedAt = new Date().toISOString();
      await persistOperationWindow(job);
      continue;
    }

    if (executedTaskCount > 0 && job.delayMs > 0) {
      job.currentTask = { name: "delay", before: tasks[index][0], delayMs: job.delayMs, pendingTasks: [...pendingTasks.keys()] };
      job.updatedAt = new Date().toISOString();
      await persistOperationWindow(job);
      await sleep(job.delayMs);
    }
    executedTaskCount += 1;
    job.currentTask = {
      name: taskName,
      path: taskPath,
      index: index + 1,
      total: tasks.length,
      dependsOn: dependsOn || null,
      pendingTasks: [...pendingTasks.keys()],
    };
    job.updatedAt = new Date().toISOString();
    await persistOperationWindow(job);

    const deferredTask = DEFERRED_OPERATION_TASKS.has(taskName);
    if (deferredTask && dependsOn && pendingTasks.has(dependsOn)) {
      const dependencyPromise = pendingTasks.get(dependsOn).promise;
      const placeholder = {
        name: taskName,
        path: taskPath,
        ok: null,
        pending: true,
        background: true,
        queuedBehind: dependsOn,
        startedAt: new Date().toISOString(),
      };
      const resultIndex = job.results.push(placeholder) - 1;
      pendingTasks.set(taskName, {
        path: taskPath,
        resultIndex,
        promise: dependencyPromise.then((dependency) => {
          if (!operationDependencyReady(dependency)) {
            return {
              name: taskName,
              path: taskPath,
              ok: false,
              skipped: true,
              status: 424,
              reason: "operation-dependency-not-ready",
              dependsOn,
              dependency,
            };
          }
          return runInternalTask(task, requestContext, job);
        }),
      });
      job.updatedAt = new Date().toISOString();
      await persistOperationWindow(job);
      continue;
    }

    if (dependsOn && pendingTasks.has(dependsOn)) {
      await settlePendingTask(dependsOn);
    }

    if (dependsOn) {
      const dependency = [...job.results].reverse().find((item) => item.name === dependsOn);
      if (!operationDependencyReady(dependency)) {
        const result = {
          name: taskName,
          path: taskPath,
          ok: false,
          skipped: true,
          status: 424,
          reason: "operation-dependency-not-ready",
          dependsOn,
          dependency: dependency || null,
        };
        job.results.push(result);
        job.failures += 1;
        job.updatedAt = new Date().toISOString();
        await persistOperationWindow(job);
        continue;
      }
    }

    if (deferredTask) {
      const placeholder = {
        name: taskName,
        path: taskPath,
        ok: null,
        pending: true,
        background: true,
        startedAt: new Date().toISOString(),
      };
      const resultIndex = job.results.push(placeholder) - 1;
      pendingTasks.set(taskName, {
        path: taskPath,
        resultIndex,
        promise: runInternalTask(task, requestContext, job),
      });
      job.updatedAt = new Date().toISOString();
      await persistOperationWindow(job);
      continue;
    }

    const result = await runInternalTask(task, requestContext, job);
    job.results.push(result);
    job.updatedAt = new Date().toISOString();
    if (!result.ok) job.failures += 1;
    await persistOperationWindow(job);
  }

  // Deferred providers are still strict required stages. They run in the
  // background to avoid blocking independent lanes, then the window joins and
  // verifies every result before it can report completion.
  for (const taskName of [...pendingTasks.keys()]) {
    await settlePendingTask(taskName);
  }

  job.currentTask = null;
  job.finishedAt = new Date().toISOString();
  job.updatedAt = job.finishedAt;
  job.status = job.failures ? "completed-with-failures" : "completed";
  await persistOperationWindow(job);
  info("ops.window.complete", {
    jobId: job.id,
    executionId: job.executionId,
    window: job.window,
    attempt: job.attempt,
    status: job.status,
    failures: job.failures,
    failedTasks: job.results.filter((item) => item?.ok === false).map((item) => ({
      name: item.name,
      status: item.status || null,
      reason: item.reason || null,
      error: item.error || null,
      errorCode: item.errorCode || null,
    })),
  });
}

router.post("/run/:window", async (req, res, next) => {
  try {
    const windowName = normalise(req.params.window).toLowerCase();
    const tasks = OPERATION_WINDOWS[windowName];
    if (!tasks) return res.status(404).json({ ok: false, error: "unknown-operation-window", window: windowName, available: Object.keys(OPERATION_WINDOWS) });

    const id = operationJobId(windowName);
    const existing = operationJobs.get(id);
    const forceRerun = [req.query?.force, req.body?.force, req.get?.("x-operation-force")]
      .some((value) => ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase()));
    const allowRecovery = booleanEnv("AIMS_OPERATION_AUTO_RECOVERY_ENABLED", true);
    const maxAttempts = integerEnv("AIMS_OPERATION_MAX_ATTEMPTS", 3, { min: 1, max: 10 });
    const recoveryCooldownMs = integerEnv("AIMS_OPERATION_RECOVERY_COOLDOWN_MS", 60_000, { max: 24 * 60 * 60_000 });
    const staleAfterMs = integerEnv("AIMS_OPERATION_STALE_AFTER_MS", 30 * 60_000, { min: 5 * 60_000, max: 24 * 60 * 60_000 });
    // A content window owns one London-calendar-day execution. The local map
    // is only a fast path; durable state below is the authority across restarts,
    // rolling deployments and multiple Koyeb instances.
    if (existing && !forceRerun && (
      !allowRecovery
      || !operationWindowNeedsRecovery(existing, { staleAfterMs })
    )) {
      const reason = ["accepted", "running"].includes(existing.status)
        ? "same-day-window-already-running"
        : "same-day-window-already-executed";
      const duplicate = classifyOperationDuplicate(reason, existing);
      return res.status(duplicate.httpStatus).json({
        ok: duplicate.ok,
        service: "ops",
        duplicatePrevented: true,
        reason,
        terminal: duplicate.terminal,
        retryable: duplicate.retryable,
        job: publicJob(existing),
      });
    }

    const executionId = crypto.randomUUID();
    const durableClaim = await claimOperationWindow({
      id,
      window: windowName,
      executionId,
      force: forceRerun,
      allowRecovery,
      maxAttempts,
      recoveryCooldownMs,
      staleAfterMs,
      recoveryRevision: windowName === "friday-pm"
        ? PODCAST_RECOVERY_REVISION
        : tasks.some(([taskName]) => taskName === "newsletter-generate")
          ? NEWSLETTER_RECOVERY_REVISION
          : OPERATION_RECOVERY_REVISION,
    });
    if (!durableClaim.claimed) {
      if (durableClaim.receipt) operationJobs.set(id, durableClaim.receipt);
      const duplicate = classifyOperationDuplicate(durableClaim.reason, durableClaim.receipt);
      info("ops.window.duplicate_prevented", {
        jobId: id,
        window: windowName,
        reason: durableClaim.reason,
        retryAt: durableClaim.retryAt || null,
        status: durableClaim.receipt?.status || null,
        attempt: durableClaim.receipt?.attempt || null,
        terminal: duplicate.terminal,
        retryable: duplicate.retryable,
        failedTasks: (durableClaim.receipt?.results || [])
          .filter((item) => item?.ok === false)
          .map((item) => ({
            name: item?.name || null,
            status: item?.status || null,
            reason: item?.reason || null,
            error: item?.error || null,
          })),
      });
      return res.status(duplicate.httpStatus).json({
        ok: duplicate.ok,
        service: "ops",
        duplicatePrevented: true,
        reason: durableClaim.reason,
        retryAt: durableClaim.retryAt || null,
        terminal: duplicate.terminal,
        retryable: duplicate.retryable,
        job: durableClaim.receipt || null,
      });
    }

    const job = {
      id,
      executionId,
      attempt: durableClaim.receipt?.attempt || 1,
      recovery: Boolean(durableClaim.receipt?.recovery),
      recoveryRevision: durableClaim.receipt?.recoveryRevision || null,
      revisionRecovery: Boolean(durableClaim.receipt?.revisionRecovery),
      recoveredFromExecutionId: durableClaim.receipt?.recoveredFromExecutionId || null,
      window: windowName,
      status: "accepted",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      finishedAt: null,
      currentTask: null,
      delayMs: operationDelayMs(windowName),
      results: [],
      resumeResults: durableClaim.receipt?.resumeResults || [],
      failures: 0,
    };
    operationJobs.set(id, job);
    info("ops.window.accepted", {
      jobId: id,
      executionId,
      window: windowName,
      attempt: job.attempt,
      recovery: job.recovery,
      recoveryRevision: job.recoveryRevision,
      revisionRecovery: job.revisionRecovery,
    });

    void executeOperationWindow(job, tasks, req).catch((error) => {
      job.status = "failed";
      job.finishedAt = new Date().toISOString();
      job.updatedAt = job.finishedAt;
      job.currentTask = null;
      job.failures += 1;
      job.results.push({ name: "operation-window", ok: false, error: error?.message || String(error) });
      warn("ops.window.failed", {
        jobId: job.id,
        executionId: job.executionId,
        window: job.window,
        attempt: job.attempt,
        error: error?.message || String(error),
      });
      void persistOperationWindow(job).catch(() => {});
    });

    return res.status(202).json({
      ok: true,
      accepted: true,
      service: "ops",
      window: windowName,
      newsletterEnabled: operationNewsletterEnabled(),
      outreachEnabled: operationOutreachEnabled(),
      statusUrl: `/ops/jobs/${encodeURIComponent(job.id)}`,
      job: publicJob(job),
    });
  } catch (error) { next(error); }
});

router.get("/jobs/:id", async (req, res, next) => {
  try {
    const id = normalise(req.params.id);
    // The durable receipt is authoritative across Koyeb instances. Reading it
    // first prevents an instance-local terminal/stale cache entry from hiding a
    // newer recovery attempt from an external scheduler poll.
    const durableJob = await getOperationWindowReceipt(id);
    if (durableJob) operationJobs.set(id, durableJob);
    const receipt = durableJob || publicJob(operationJobs.get(id));
    if (receipt) {
      const job = operationWindowPollStatus(receipt, {
        staleAfterMs: integerEnv("AIMS_OPERATION_STALE_AFTER_MS", 30 * 60_000, { min: 5 * 60_000, max: 24 * 60 * 60_000 }),
        allowRecovery: booleanEnv("AIMS_OPERATION_AUTO_RECOVERY_ENABLED", true),
        maxAttempts: integerEnv("AIMS_OPERATION_MAX_ATTEMPTS", 3, { min: 1, max: 10 }),
        recoveryCooldownMs: integerEnv("AIMS_OPERATION_RECOVERY_COOLDOWN_MS", 60_000, { max: 24 * 60 * 60_000 }),
        recoveryRevision: receipt.window === "friday-pm"
          ? PODCAST_RECOVERY_REVISION
          : (OPERATION_WINDOWS[receipt.window] || []).some(([name]) => name === "newsletter-generate")
            ? NEWSLETTER_RECOVERY_REVISION : OPERATION_RECOVERY_REVISION,
      });
      if (job.interrupted) warn("ops.window.interrupted", {
        jobId: id, executionId: job.executionId, lastHeartbeatAt: job.updatedAt || job.startedAt,
        currentTask: job.currentTask, retryable: job.retryable,
      });
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, service: "ops", job });
    }
    return res.status(404).json({ ok: false, error: "operation-job-not-found" });
  } catch (error) { next(error); }
});

router.get("/health", sendStage("health"));
router.get("/preflight", sendStage("preflight"));
router.get("/warmup", sendStage("warmup"));
router.get("/visual-quality/evidence", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  const evidence = await getCachedVisualQualityEvidence();
  return res.json({ ok: evidence.video.status === "observed" || evidence.artwork.status === "observed", evidence });
});
router.get("/excellence", (_req, res) => {
  res.status(200).json({ ok: true, ...getOperationalExcellenceSnapshot() });
});

export default router;
