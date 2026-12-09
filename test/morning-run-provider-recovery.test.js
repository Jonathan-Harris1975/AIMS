import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  isReplaceableRenderedQualityFailure,
  isRetryableRenderedPublishFailure,
  isRetryablePendingRenderFailure,
  resumableReplacementHistory,
  canReuseRenderedReview,
} from "../services/blotato/utils/autoPublishService.js";

import { AUDIO_QA_VERSION } from "../services/blotato/utils/renderedAudioQa.js";

async function source(path) {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

test("Blotato sends documented manual scenes for path and UUID templates", async () => {
  const text = await source("services/blotato/utils/autoPublishService.js");
  const request = await source("services/blotato/utils/visualRequest.js");
  assert.match(text, /rawTemplateId:\s*rawId/);
  assert.match(text, /templateIdCandidates:\s*uniqueTemplateIds\(rawId, uuidFallback, requested\)/);
  assert.match(text, /templateIdCandidates:\s*uniqueTemplateIds\(resolvedId, uuidFallback, requested, DEFAULT_AI_STORY_TEMPLATE_PATH\)/);
  assert.match(text, /buildVisualCreationRequest/);
  assert.match(request, /inputs:\s*manualInputsConfigured \? buildAiStoryTemplateInputs\(visualInputs\) : \{\}/);
  assert.match(request, /"aiImageModel"/);
  assert.match(request, /"animateAiImages"/);
  assert.match(request, /prompt,/);
  assert.doesNotMatch(text, /manualInputsConfigured \|\| pathTemplate/);
  assert.match(text, /BLOTATO_VIDEO_PENDING_ERROR_LIMIT", 120, 180/);
});

test("Blotato scheduled slots are idempotent after a paid visual has been created", async () => {
  const text = await source("services/blotato/utils/autoPublishService.js");
  const routes = await source("services/blotato/routes/index.js");
  assert.match(text, /findExistingScheduledSlotJob/);
  assert.match(text, /jobOwnsScheduledSlot/);
  assert.match(text, /job\.videoId \|\| job\.mediaUrl \|\| job\.result\?\.visualId \|\| job\.result\?\.mediaUrl/);
  assert.match(text, /blotato\.schedule\.duplicate_prevented/);
  assert.match(text, /isReplaceableRenderedQualityFailure/);
  assert.match(text, /BLOTATO_FAILED_RENDER_REPLACEMENTS/);
  assert.match(text, /blotato\.schedule\.failed_render_replacement/);
  assert.match(text, /findRetryableScheduledPublish/);
  assert.match(text, /blotato\.schedule\.failed_publish_recovery/);
  assert.match(text, /blotato\.schedule\.existing_reconciled/);
  assert.match(routes, /requestDedupe\("blotato:autoshorts:schedule"\)/);
  assert.match(routes, /requestDedupe\("blotato:lane:schedule"\)/);
});

test("Blotato reuses rendered videos for provider handoff but blocks ambiguous retries", () => {
  const previous = process.env.BLOTATO_POST_SUBMISSION_RETRY_ATTEMPTS;
  process.env.BLOTATO_POST_SUBMISSION_RETRY_ATTEMPTS = "3";
  try {
    const failedPublish = {
      status: "failed",
      phase: "publish-failed",
      attempt: 1,
      videoId: "visual-ready",
      mediaUrl: "https://example.com/ready.mp4",
      renderedVideoQa: { pass: true },
      failedPublishes: [{ platform: "instagram", submissionOutcome: "rejected" }],
    };
    assert.equal(isRetryableRenderedPublishFailure(failedPublish), true);
    // A review outage is not a quality pass. A failed handoff must not
    // recycle an unreviewed render into another public submission.
    assert.equal(isRetryableRenderedPublishFailure({
      ...failedPublish, renderedVideoQa: { skipped: true },
    }), false);
    assert.equal(isRetryableRenderedPublishFailure({
      ...failedPublish, renderedVideoQa: { skipped: true, acceptedForScheduling: true },
    }), false);
    assert.equal(isRetryableRenderedPublishFailure({
      ...failedPublish,
      phase: "rendered-quality-failed",
      attempt: 3,
      renderedVideoQa: {
        pass: false,
        hardDefects: ["Model-labelled visual defect"],
        technical: { pass: true },
      },
      failedPublishes: [],
    }), false);
    assert.equal(isRetryableRenderedPublishFailure({
      ...failedPublish,
      phase: "rendered-quality-review",
      attempt: 3,
      renderedVideoQa: undefined,
      failedPublishes: [],
    }), true);
    assert.equal(isRetryableRenderedPublishFailure({ ...failedPublish, attempt: 3 }), false);
    assert.equal(isRetryableRenderedPublishFailure({
      ...failedPublish,
      publicationReferences: [{ platform: "instagram", submissionOutcome: "ambiguous" }],
    }), false);
  } finally {
    if (previous === undefined) delete process.env.BLOTATO_POST_SUBMISSION_RETRY_ATTEMPTS;
    else process.env.BLOTATO_POST_SUBMISSION_RETRY_ATTEMPTS = previous;
  }
});

test("a timed-out paid render is recovered by GET, never counted as a fresh paid render", async () => {
  const previous = process.env.BLOTATO_RENDER_RECONCILE_ATTEMPTS;
  process.env.BLOTATO_RENDER_RECONCILE_ATTEMPTS = "4";
  try {
    const pending = {
      status: "failed", phase: "video-rendering", attempt: 1,
      videoId: "existing-visual", pack: { script: "original script" },
      error: { code: "blotato-poll-duration-exceeded", status: 504 },
    };
    assert.equal(isRetryablePendingRenderFailure(pending), true);
    assert.equal(isRetryablePendingRenderFailure({ ...pending, attempt: 4 }), false);
    assert.equal(isRetryablePendingRenderFailure({ ...pending, phase: "publish-failed" }), false);
    assert.equal(isRetryablePendingRenderFailure({
      ...pending, error: { code: "blotato-daily-paid-render-cap" },
    }), false);
    assert.equal(isRetryablePendingRenderFailure({
      ...pending, publicationReferences: [{ postSubmissionId: "maybe-published" }],
    }), false);
    const source = await readFile(new URL("../services/blotato/utils/autoPublishService.js", import.meta.url), "utf8");
    assert.match(source, /awaitExistingBlotatoRender\(pendingRenderRecovery\.visualId, apiKey/);
    assert.match(source, /blotato\.schedule\.pending_render_reconcile/);
    assert.match(source, /linkPaidRenderVisual/);
    assert.match(source, /blotato-credit-visual-conflict/);
    assert.match(source, /reservationId: pendingRenderRecovery\.creditGuardReservationId/);
    assert.match(source, /if \(!reusedVideo && !pendingRenderRecovery\?\.visualId && scheduleSlot/);
    assert.equal(isRetryablePendingRenderFailure({ ...pending,
      error: { code: "blotato-credit-visual-link-failed" },
    }), true);
    assert.equal(isRetryablePendingRenderFailure({ ...pending,
      error: { code: "blotato-credit-visual-conflict" },
    }), false);
  } finally {
    if (previous === undefined) delete process.env.BLOTATO_RENDER_RECONCILE_ATTEMPTS;
    else process.env.BLOTATO_RENDER_RECONCILE_ATTEMPTS = previous;
  }
});

test("Blotato permits one pre-publication quality replacement but never duplicates a submitted post", () => {
  const previous = process.env.BLOTATO_FAILED_RENDER_REPLACEMENTS;
  process.env.BLOTATO_FAILED_RENDER_REPLACEMENTS = "1";
  try {
    const failedRender = {
      status: "failed",
      phase: "rendered-quality-failed",
      attempt: 1,
      videoId: "visual-rejected-before-publish",
      mediaUrl: "https://example.com/rejected.mp4",
    };
    assert.equal(isReplaceableRenderedQualityFailure(failedRender), true);
    assert.equal(isReplaceableRenderedQualityFailure({ ...failedRender, attempt: 4 }), true);
    assert.equal(isReplaceableRenderedQualityFailure({ ...failedRender, failedRenderReplacement: { replacementCount: 1 } }), false);
    assert.equal(isReplaceableRenderedQualityFailure({
      ...failedRender,
      result: { posts: [{ postSubmissionId: "already-submitted" }] },
    }), false);
  } finally {
    if (previous === undefined) delete process.env.BLOTATO_FAILED_RENDER_REPLACEMENTS;
    else process.env.BLOTATO_FAILED_RENDER_REPLACEMENTS = previous;
  }
});

test("newsletter structured output remains provider-compatible while exact story count stays deterministic", async () => {
  const text = await source("services/newsletter/engine/compose.js");
  assert.match(text, /bigThree:\s*\{[\s\S]*?type:\s*"array"[\s\S]*?items:\s*\{/);
  assert.doesNotMatch(text, /\bminItems\s*:/);
  assert.doesNotMatch(text, /\bmaxItems\s*:/);
  assert.match(text, /for \(let index = 0; bigThree\.length < 3/);
});

test("OpenRouter retries parameter-incompatible structured requests with a portable payload", async () => {
  const text = await source("services/shared/utils/ai-service.js");
  assert.match(text, /isParameterCompatibilityError/);
  assert.match(text, /relaxedParameters:\s*true/);
  assert.match(text, /ai\.request\.parameter_relaxation/);
});

test("OpenRouter mandatory-reasoning errors retry with explicit low effort", async () => {
  const text = await source("services/shared/utils/ai-service.js");
  assert.match(text, /function isMandatoryReasoningError/);
  assert.match(text, /isParameterCompatibilityError\(err\) \|\| isMandatoryReasoningError\(err\)/);
  assert.match(text, /reasoning: isMandatoryReasoningError\(err\) \? \{ effort: "low" \} : reasoning/);
  assert.match(text, /if \(relaxedParameters && reasoning\?\.effort\) payload\.reasoning = reasoning/);
});

test("AIMS newsletter delivery uses the D1 audience and persists an exactly-once hand-off", async () => {
  const audience = await source("services/newsletter/audience/d1Audience.js");
  const delivery = await source("services/newsletter/delivery/aimsDelivery.js");
  const ops = await source("services/ops/operationWindows.js");
  assert.match(audience, /getAudienceReadiness/);
  assert.match(audience, /newsletter_suppressions/);
  assert.match(delivery, /OneComMailClient/);
  assert.match(delivery, /readCampaignDelivery/);
  assert.match(delivery, /status:\s*"already_dispatched"/);
  assert.match(delivery, /newsletter_delivery_recipients/);
  assert.match(delivery, /status:\s*failed \|\| deferred \? "partial" : "dispatched"/);
  assert.match(delivery, /status: deferred \? "delivery_cutoff_deferred"/);
  assert.match(delivery, /provider:\s*"aims-onecom"/);
  assert.match(ops, /newsletter-generate.*\/newsletter\/generate/);
  assert.match(ops, /newsletter-readiness.*newsletter-generate/);
  assert.match(ops, /newsletter-send.*newsletter-readiness/);
});

test("Blotato scheduled runs use deterministic slots, a daily cap, and bounded rejected-render replacement", async () => {
  const text = await source("services/blotato/utils/autoPublishService.js");
  const guard = await source("services/blotato/utils/creditGuard.js");
  const defaults = await source("config/production.defaults.env");
  assert.match(text, /createScheduledSessionId/);
  assert.match(text, /`BLT-\$\{lane\}-\$\{scheduleDate\}-\$\{slot\}`/);
  assert.match(text, /BLOTATO_DAILY_PAID_RENDER_CAP", 6, 10/);
  assert.match(guard, /blotato-daily-paid-render-cap/);
  assert.match(text, /BLOTATO_MONTHLY_ESTIMATED_CREDIT_CAP/);
  assert.match(text, /reservePaidRender/);
  assert.match(defaults, /^BLOTATO_MONTHLY_ESTIMATED_CREDIT_CAP=1250$/m);
  assert.match(defaults, /^BLOTATO_BRAND_ANIMATE_IMAGES=false$/m);
  assert.match(text, /BLOTATO_FAILED_RENDER_REPLACEMENTS/);
  assert.match(text, /BLOTATO_POST_SUBMISSION_RETRY_ATTEMPTS/);
  assert.match(text, /inferScheduleSlotFromJob\(job\) === scheduleSlot/);
  assert.match(text, /scheduleDateFromJob\(job\) === scheduleDate/);
  assert.match(
    text,
    /reusableRenderedVideo\(lane\.jobType, articleSource\.article, sessionId, \{\s*scheduleSlot,\s*scheduleDate: activeScheduleDate,\s*briefFingerprint,\s*\}\)/
  );
  assert.match(defaults, /^BLOTATO_DAILY_PAID_RENDER_CAP=6$/m);
});

test("newsletter composition requests low reasoning rather than disabling required reasoning", async () => {
  const text = await source("services/newsletter/engine/compose.js");
  assert.match(text, /reasoning:\s*\{ effort: "low" \}/);
  assert.match(text, /const responseOptions = \{[\s\S]*?reasoning:\s*\{ effort: "low" \}/);
});

test("content operation recovery revisions permit one bounded recovery of failed windows", async () => {
  const text = await source("services/ops/operationWindowState.js");
  assert.match(text, /OPERATION_RECOVERY_REVISION = "content-upstream-recovery-2026-11-03-v1"/);
  assert.match(text, /NEWSLETTER_RECOVERY_REVISION = "newsletter-blotato-renewal-2026-11-26-v1"/);
  assert.match(text, /reusableOperationTaskResults/);
});



test("interrupted render and review recovery preserve replacement limits and re-review skipped QA", () => {
  const replacement = { replacementCount: 1, repairContext: "Correct unrelated visual" };
  for (const phase of ["video-rendering", "rendered-quality-review", "publish-failed"]) {
    const resumed = resumableReplacementHistory({ phase, failedRenderReplacement: replacement });
    assert.deepEqual(resumed, replacement);
    assert.equal(isReplaceableRenderedQualityFailure({ status: "failed", phase: "rendered-quality-failed",
      videoId: "paid-visual", failedRenderReplacement: resumed }), false);
  }
  assert.equal(canReuseRenderedReview({ pass: true, skipped: true }), false);
  assert.equal(canReuseRenderedReview({ pass: true, skipped: false }), false);
  const audioQa = { version: AUDIO_QA_VERSION, available: true, pass: true };
  assert.equal(canReuseRenderedReview({ pass: true, skipped: false, audioQa }), false);
  assert.equal(canReuseRenderedReview({ pass: true, skipped: false, technical: { pass: true }, audioQa }), true);
  assert.equal(canReuseRenderedReview({
    pass: true, skipped: false, technical: { pass: true }, audioQa: { ...audioQa, version: AUDIO_QA_VERSION - 1 },
  }), false);
  assert.equal(canReuseRenderedReview(null), false);
});


test("newsletter cutoff uses an injectable clock for deterministic recovery verification", async () => {
  const delivery = await source("services/newsletter/delivery/aimsDelivery.js");
  assert.match(delivery, /typeof deps\.clock === "function" \? deps\.clock : \(\) => Date\.now\(\)/);
  assert.match(delivery, /clock\(\) >= Date\.parse\(buildResult\.metadata\.deliveryCutoffAt\)/);
});

test("the second Friday backstop grants a fifth status check only to its exact paid weekend PM renders", () => {
  const key = "BLOTATO_RENDER_RECONCILE_ATTEMPTS";
  const previous = process.env[key];
  delete process.env[key];
  try {
    const pending = {
      type: "blotato-weekend-debate-publish", scheduleSlot: "pm", scheduleDate: "2026-12-05",
      status: "failed", phase: "video-rendering", attempt: 4, videoId: "original-paid-visual",
      error: { code: "blotato-poll-duration-exceeded", status: 504 },
    };
    const early = new Date("2026-12-04T08:24:59Z");
    const late = new Date("2026-12-04T08:25:00Z");
    assert.equal(isRetryablePendingRenderFailure({ ...pending, attempt: 3 }, early), true);
    assert.equal(isRetryablePendingRenderFailure(pending, early), false);
    assert.equal(isRetryablePendingRenderFailure(pending, late), true);
    assert.equal(isRetryablePendingRenderFailure({
      ...pending, type: "blotato-weekend-spotlight-publish", scheduleDate: "2026-12-06",
    }, late), true);
    for (const job of [
      { ...pending, attempt: 5 },
      { ...pending, scheduleSlot: "am" },
      { ...pending, scheduleDate: "2026-12-12" },
      { ...pending, type: "blotato-ai-playbook-publish" },
      { ...pending, videoId: null },
      { ...pending, publicationReferences: [{ submissionOutcome: "ambiguous" }] },
    ]) assert.equal(isRetryablePendingRenderFailure(job, late), false);
    assert.equal(isRetryablePendingRenderFailure(pending, new Date("2026-12-05T08:25:00Z")), false);
    process.env[key] = "4";
    assert.equal(isRetryablePendingRenderFailure(pending, late), false, "explicit attempt limit remains authoritative");
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});
