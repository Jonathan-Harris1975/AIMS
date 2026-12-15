import { publicationContext } from "./publicationContext.js";
import { createValidatedResultCache, qaFingerprint } from "../../shared/utils/validatedResultCache.js";
import { claimRepairAction, withIsolatedTaskRepairBudget } from "../../shared/utils/taskRepairBudget.js";
// Dedicated full-seat editorial council for AI Edge. The council is expensive
// by design and is only reached after the cheaper self-improvement loop fails.

import { resilientRequest, getProviderDiagnosticsForRoute } from "../../shared/utils/ai-service.js";
import { parseNewsletterReview } from "./reviewJson.js";
import { THRESHOLDS } from "../../../config/thresholds.js";
import { getReviewCouncilDefinition, getReviewCouncilMembers, isReviewCouncilEnabled } from "../../content-quality/reviewCouncil.js";
import { warn } from "../../../logger.js";

const passingReviews = createValidatedResultCache();

const REVIEW_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    score: { type: "number" },
    verdict: { type: "string", enum: ["pass", "revise"] },
    blocking: { type: "boolean" },
    issues: { type: "array", items: { type: "string" } },
    strengths: { type: "array", items: { type: "string" } },
  },
  required: ["score", "verdict", "blocking", "issues", "strengths"],
});

const CHAIR_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    score: { type: "number" },
    verdict: { type: "string", enum: ["pass", "revise"] },
    blocking: { type: "boolean" },
    issues: { type: "array", items: { type: "string" } },
    priorityFixes: { type: "array", items: { type: "string" } },
  },
  required: ["score", "verdict", "blocking", "issues", "priorityFixes"],
});

function boundedScore(value) {
  const score = Number(value);
  return Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 0;
}

function newsletterPayload(newsletter) {
  return {
    edition: newsletter.edition || "daily",
    subject: newsletter.subject,
    previewText: newsletter.previewText,
    heroHeadline: newsletter.heroHeadline,
    openingNoteHtml: newsletter.openingNoteHtml,
    bigThree: newsletter.bigThree,
    worthUsing: newsletter.worthUsing,
    onRadar: newsletter.onRadar,
    realityCheck: newsletter.realityCheck,
    promotion: newsletter.promotion,
  };
}

export function sourcePayload(lead, stories) {
  return [lead, ...stories].filter(Boolean).map(({ title, summary, link, sourceFeed, publishedAt, evidenceVerified, evidence }) => ({
    title, summary, link, sourceFeed, publishedAt,
    // RSS blurbs are not full articles. Fact-checking reviewers need the
    // source-owned extract to verify precise figures, quotes and causal claims.
    evidenceVerified: evidenceVerified === true && Boolean(evidence),
    ...(evidenceVerified === true && evidence
      ? { originalArticleEvidence: String(evidence).slice(0, 3000) } : {}),
  }));
}

function routeForMember(member) {
  const role = member.role.toLowerCase();
  if (/source|fact|reality check|red-team|publishing readiness/.test(role)) return "newsletterFactCheck";
  if (/voice|british english/.test(role)) return "newsletterVoiceReview";
  return "newsletterAudienceReview";
}

function payloadForMember(member, { profile, draft, sources }) {
  const role = member.role.toLowerCase();
  if (/source|fact|reality check|red-team|publishing readiness/.test(role)) return { draft, sources };
  if (/voice|british english/.test(role)) return { profile: { displayName: profile.displayName, brandVoice: profile.brandVoice }, draft };
  return { draft };
}

function requestCouncilJson(route, options) {
  // Each independent seat gets a bounded transport allowance. A schema error
  // in one seat must not consume the recovery capacity of the other reviewers.
  return withIsolatedTaskRepairBudget(() => requestCouncilJsonImpl(route, options), { repairs: 0, recoveries: 6 });
}

async function requestCouncilJsonImpl(route, { sessionId, messages, maxTokens = 1600, schema = REVIEW_SCHEMA } = {}) {
  const cacheKey = qaFingerprint({ version: 1, route, messages, maxTokens, schema,
    threshold: THRESHOLDS.newsletter.qaPassThreshold,
    providers: getProviderDiagnosticsForRoute(route),
    providerPolicy: Object.entries(process.env).filter(([key]) => /^OPENROUTER_(PROVIDER_|SORT_BY|DATA_COLLECTION|SERVICE_TIER)/.test(key)).sort(),
  });
  const cached = passingReviews.get(cacheKey);
  if (cached) return { ...cached.data, reviewReused: true };
  let lastError = null;
  const requiredFields = Array.isArray(schema.required) && schema.required.length
    ? schema.required.join(", ")
    : "the required fields";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (attempt > 1) claimRepairAction("recoveries");
    try {
      const raw = await resilientRequest(route, {
        sessionId,
        validateContent: (raw) => {
          try { parseNewsletterReview(raw, schema, "newsletter council response"); }
          catch (error) {
            error.code = "AI_INVALID_STRUCTURED_OUTPUT";
            error.status = "invalid_completion";
            throw error;
          }
        },
        max_tokens: attempt === 1 ? maxTokens : maxTokens * 2,
        reasoning: { effort: "none", exclude: true },
        temperature: attempt === 1 ? 0.15 : 0,
        messages: attempt === 1
          ? messages
          : [{
            ...messages[0],
            content: `${messages[0]?.content || ""}\n\n${[
              `Your previous response failed schema validation. Return exactly one JSON object with these required fields: ${requiredFields}.`,
              "Arrays must be JSON arrays of strings.",
              "Do not omit any required field and do not add commentary.",
            ].join(" ")}`,
          }, ...messages.slice(1)],
      });
      const data = parseNewsletterReview(raw, schema, "newsletter council response");
      if (Number.isFinite(data.score) && data.score >= THRESHOLDS.newsletter.qaPassThreshold &&
          data.blocking === false && data.verdict === "pass" && Array.isArray(data.issues)) {
        passingReviews.put(cacheKey, { pass: true, data });
      }
      return data;
    }
    catch (error) {
      if (error?.code !== "AI_INVALID_STRUCTURED_OUTPUT" && error?.status !== "invalid_completion") throw error;
      lastError = error;
    }
  }
  throw lastError || new Error("Council response was not valid JSON.");
}

async function runMember(member, context, sessionId) {
  const route = routeForMember(member);
  const data = await requestCouncilJson(route, {
    sessionId,
    messages: [
      {
        role: "system",
        content:
          `You are seat ${member.seat}, the ${member.role}, on the AI Edge editorial council. Your remit: ${member.remit} ` +
          `Your authority is ${member.authority}. Score 0-100; ${THRESHOLDS.newsletter.qaPassThreshold} is a repair/escalation target, not a standalone send blocker. ` +
          "Where a story has displayTitle, that is its reader-facing headline; title remains the canonical source title. Assess the displayed wording while preserving source identity. " +
          "Set blocking=true only for a specific unresolved defect serious enough to make publication materially misleading or unsafe. " +
          "Cite the exact affected story/source ID and unsupported wording. " +
          "Attributed reporting, vendor claims, previews or unverified details are not blocking solely because " +
          "independent corroboration is unavailable. Block only if wording materially overstates the source or misleads; " +
          "flag lesser overstatement as advice. " +
          "Subjective polish and image/render/send readiness are non-blocking here; rendering, asset, sender, audience and delivery readiness are checked after editorial approval. " +
          'Keep each issue/fix under 180 characters (at most five); strengths under 120 characters (at most three). Finish one complete JSON object. ' +
          'Return JSON only: {"score":number,"verdict":"pass"|"revise","blocking":boolean,"issues":[string],"strengths":[string]}.',
      },
      { role: "user", content: JSON.stringify({ ...publicationContext(context.profile), ...payloadForMember(member, context) }, null, 2) },
    ],
  });
  const score = boundedScore(data.score);
  const blocking = data.blocking === true;
  return {
    seat: member.seat,
    role: member.role,
    reviewReused: data.reviewReused === true,
    authority: member.authority,
    score,
    // The score is an editorial quality signal; only an explicit blocker
    // can veto a fully attended council after the bounded repair loop.
    verdict: blocking || score < THRESHOLDS.newsletter.qaDailyAdvisoryFloor ? "revise" : "pass",
    belowQualityTarget: score < THRESHOLDS.newsletter.qaPassThreshold,
    blocking,
    issues: Array.isArray(data.issues) ? data.issues : [],
    strengths: Array.isArray(data.strengths) ? data.strengths : [],
  };
}

async function runCouncilSpecialists(members, context, sessionId, batchSize = 4) {
  const reports = [];
  const failedReviews = [];
  for (let index = 0; index < members.length; index += batchSize) {
    const batch = members.slice(index, index + batchSize);
    const outcomes = await Promise.allSettled(batch.map((member) => runMember(member, context, sessionId)));
    for (const [offset, outcome] of outcomes.entries()) {
      if (outcome.status === "fulfilled") reports.push(outcome.value);
      else failedReviews.push({ seat: batch[offset].seat, role: batch[offset].role,
        error: outcome.reason?.message || String(outcome.reason), code: outcome.reason?.code || null });
    }
  }
  return { reports, failedReviews };
}

export async function runNewsletterEditorialCouncil({ profile, newsletter, lead, stories, sessionId }) {
  const councilKey = "newsletter-editorial";
  const definition = getReviewCouncilDefinition(councilKey);
  const members = getReviewCouncilMembers(councilKey);
  if (!isReviewCouncilEnabled(councilKey)) {
    return {
      ok: false, score: 0, verdict: "revise", members, reviews: [],
      issues: ["Newsletter editorial council is disabled."],
      attendance: { complete: false, required: members.length, present: 0 },
    };
  }

  const chairMember = definition.members.find((member) => member.seat === 1);
  const specialistMembers = definition.members.filter((member) => member.seat !== 1);
  const draft = newsletterPayload(newsletter);
  const sources = sourcePayload(lead, stories);

  let reports = [];
  try {
    // A council is only a council if the declared seats actually attend.
    const specialistResult = await runCouncilSpecialists(
      specialistMembers,
      { profile, draft, sources },
      sessionId
    );

    reports = specialistResult.reports;
    if (specialistResult.failedReviews.length) {
      return { ok: false, score: 0, verdict: "revise", reviewFailed: true,
        members, reviews: reports, failedReviews: specialistResult.failedReviews,
        attendance: { complete: false, required: definition.members.length, present: reports.length },
        issues: specialistResult.failedReviews.map((review) => `${review.role}: ${review.error}`) };
    }

    const chairData = await requestCouncilJson("newsletterCouncilChair", {
      sessionId,
      schema: CHAIR_SCHEMA,
      maxTokens: 1600,
      messages: [
        {
          role: "system",
          content:
            `You are seat 1, the ${chairMember.role}. Your remit: ${chairMember.remit} Review every specialist report before deciding. ` +
            `A score of ${THRESHOLDS.newsletter.qaPassThreshold} is the repair target, not a standalone send blocker. Source/factual blockers remain hard gates. ` +
            "Set blocking=true only for an unresolved source mismatch, materially unsupported claim, " +
            "materially misleading or unsafe wording, or missing required editorial content. " +
            "Cite the source ID and exact wording. " +
            "Do not block clearly attributed reporting, vendor claims, previews or unverified details " +
            "solely because independent corroboration is unavailable, unless the wording materially overstates " +
            "the source or could mislead readers. Do not block subjective polish or downstream image, rendering, " +
            "sender, audience or delivery readiness; those have separate gates after editorial approval. " +
            'Keep each issue/fix under 180 characters (at most five); strengths under 120 characters (at most three). Finish one complete JSON object. ' +
          'Return JSON only: {"score":number,"verdict":"pass"|"revise","blocking":boolean,"issues":[string],"priorityFixes":[string]}.',
        },
        { role: "user", content: JSON.stringify({ ...publicationContext(profile), sources,
          reports: reports.map(({ reviewReused, ...report }) => report), draft, sourceFingerprint: qaFingerprint(sources) }, null, 2) },
      ],
    });

    const chairScore = boundedScore(chairData.score);
    const chairBlocking = chairData.blocking === true;
    const chair = {
      seat: 1,
      reviewReused: chairData.reviewReused === true,
      role: chairMember.role,
      authority: chairMember.authority,
      score: chairScore,
      verdict: chairBlocking || chairScore < THRESHOLDS.newsletter.qaDailyAdvisoryFloor ? "revise" : "pass",
      belowQualityTarget: chairScore < THRESHOLDS.newsletter.qaPassThreshold,
      blocking: chairBlocking,
      issues: Array.isArray(chairData.issues) ? chairData.issues : [],
      priorityFixes: Array.isArray(chairData.priorityFixes) ? chairData.priorityFixes : [],
    };

    const attendedRoles = new Set([chair.role, ...reports.map((review) => review.role)]);
    const attendanceComplete = definition.members.every((member) => attendedRoles.has(member.role));
    const allReviews = [chair, ...reports];
    // Only the chair and declared hard-gate seats can veto. Advisory and
    // challenge seats inform the chair without acquiring a formal veto.
    const noBlockers = allReviews.every((review) =>
      !["final-decision", "hard-gate"].includes(review.authority) || !review.blocking);
    // The chair owns the final quality score. Specialist scores guide the chair;
    // only an explicit publication blocker can veto from a specialist seat.
    // This keeps advisory feedback from silently becoming a unanimous score gate.
    const qualityTargetMet = chair.score >= THRESHOLDS.newsletter.qaPassThreshold;
    const dailyAdvisoryFloor = Math.min(THRESHOLDS.newsletter.qaPassThreshold, THRESHOLDS.newsletter.qaDailyAdvisoryFloor);
    const strictPass = attendanceComplete && noBlockers && qualityTargetMet;
    const toleranceFloor = THRESHOLDS.newsletter.qaPassThreshold * (1 - THRESHOLDS.newsletter.nearThresholdTolerance);
    const nearThresholdPass = !strictPass && attendanceComplete && noBlockers && chair.score >= toleranceFloor;
    // A modestly below-target score is recorded for monthly audit. Very low
    // council scores still quarantine the issue even when no reviewer flags
    // a specific blocker.
    const acceptedWithAdvisoryScore = attendanceComplete && noBlockers && !qualityTargetMet && chair.score >= dailyAdvisoryFloor;
    const passed = strictPass || nearThresholdPass || acceptedWithAdvisoryScore;
    const score = chair.score;
    const minimumReviewerScore = Math.min(...allReviews.map((review) => review.score));

    return {
      ok: passed,
      score,
      minimumReviewerScore,
      verdict: strictPass ? "pass" : nearThresholdPass ? "pass_with_tolerance" : acceptedWithAdvisoryScore ? "pass_with_advisory" : "revise",
      nearThresholdAccepted: nearThresholdPass,
      acceptedWithAdvisoryScore,
      dailyAdvisoryFloor,
      toleranceFloor,
      members,
      reviews: reports,
      chair,
      attendance: { complete: attendanceComplete, required: definition.members.length, present: attendedRoles.size, roles: [...attendedRoles] },
      issues: [
        ...reports.flatMap((review) => review.issues.map((issue) => `${review.role}: ${issue}`)),
        ...chair.issues.map((issue) => `${chair.role}: ${issue}`),
      ],
    };
  } catch (err) {
    warn("newsletter.council.failed", { sessionId, error: err.message });
    return {
      ok: false,
      score: 0,
      verdict: "revise",
      members,
      reviewFailed: true,
      reviews: reports,
      failedReviews: [{ seat: 1, role: chairMember.role, error: err.message, code: err.code || null }],
      attendance: { complete: false, required: definition.members.length, present: reports.length },
      issues: [`Editorial council failed: ${err.message}`],
    };
  }
}

export default { runNewsletterEditorialCouncil };
