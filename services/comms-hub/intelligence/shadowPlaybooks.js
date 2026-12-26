import { CommsHubError } from "../errors.js";
import { readFaqCandidates } from "./faqCandidates.js";

// Code-owned procedures, not instructions mined from customer messages. No
// caller or model can add wording, alter a gate, or return an executable action.
const REGISTRY = Object.freeze({
  general_enquiries: Object.freeze({
    id: "general-enquiry/v1", intent: "general_enquiry",
    wording: "Answer the specific question from a current approved source. State what is not known instead of guessing.",
  }),
  common_support_questions: Object.freeze({
    id: "routine-support/v1", intent: "support_request",
    wording: "Offer one verified next step. If it cannot be verified, ask one specific clarifying question.",
  }),
});
const BRANCHES = Object.freeze([
  Object.freeze({ condition: "any_guardrail_unverified", disposition: "retain_existing_hold" }),
  Object.freeze({ condition: "context_or_approved_evidence_missing", disposition: "compare_clarification_only" }),
  Object.freeze({ condition: "approved_evidence_matches_reviewed_topic", disposition: "compare_grounded_response_pattern" }),
]);

export function evaluateShadowPlaybook(topic, observation = {}) {
  const playbook = Object.hasOwn(REGISTRY,topic) ? REGISTRY[topic] : null;
  if (!playbook) return { disposition: "no_playbook", liveAction: false };
  if (observation?.intent !== playbook.intent || observation?.risk !== "low"
    || observation?.existingHardGatesPassed !== true || observation?.optOut !== false
    || observation?.requiresHumanReview !== false) return { disposition: BRANCHES[0].disposition, liveAction: false };
  if (observation?.contextResolved !== true || observation?.approvedEvidenceMatches !== true) {
    return { disposition: BRANCHES[1].disposition, liveAction: false };
  }
  return { disposition: BRANCHES[2].disposition, liveAction: false };
}

const REVIEW_ACTION = "intelligence_playbook_review_recorded";
const REVIEW_OBJECT = "intelligence_playbook";
const reviewStates = Object.freeze(["retain_shadow_candidate", "withhold_shadow_candidate"]);

async function readReviewStates(d1, playbooks, periodTo) {
  if (!playbooks.length) return [];
  const ids = playbooks.map(row => row.id);
  try {
    const result = await d1.query(`SELECT * FROM (WITH candidate_reviews AS (
      SELECT object_id, json_extract(details_json,'$.disposition') AS disposition,
        ROW_NUMBER() OVER(PARTITION BY object_id ORDER BY occurred_at DESC,
          CASE WHEN json_extract(details_json,'$.disposition')='withhold_shadow_candidate' THEN 0 ELSE 1 END,id DESC) AS review_rank
      FROM comms_hub_audit_events
      WHERE action=? AND object_type=? AND outcome='success' AND actor_role IN ('admin','reviewer')
        AND object_id IN (${ids.map(() => "?").join(",")})
        AND CASE WHEN json_valid(details_json) THEN json_extract(details_json,'$.periodTo')=? ELSE 0 END
    ) SELECT object_id,disposition FROM candidate_reviews WHERE review_rank=1)`, [REVIEW_ACTION,REVIEW_OBJECT,...ids,periodTo]);
    if (result?.success !== true || !Array.isArray(result.results) || result.results.some(row => !ids.includes(row?.object_id))) {
      return playbooks.map(row => ({ ...row, reviewState: "unavailable" }));
    }
    const disposition = new Map();
    for (const row of result.results) {
      const valid = !disposition.has(row.object_id) && reviewStates.includes(row.disposition);
      disposition.set(row.object_id, valid ? row.disposition : "unavailable");
    }
    return playbooks.map(row => ({ ...row, reviewState: disposition.get(row.id) ?? "not_reviewed" }));
  } catch {
    return playbooks.map(row => ({ ...row, reviewState: "unavailable" }));
  }
}

export async function readShadowPlaybooks(context, { at = new Date(), includeReviewStates = true } = {}) {
  const evidence = await readFaqCandidates(context, { at, trainingOnly: true });
  const common = { state: evidence.state, liveAction: false, promotionEligible: false };
  if (evidence.period) common.period = evidence.period;
  const playbooks = (evidence.state === "observed" ? evidence.candidates : [])
    .filter(row => Object.hasOwn(REGISTRY,row.topic))
    .map(row => ({ ...REGISTRY[row.topic], topic: row.topic, evidenceBand: row.supportBand, evidenceSource: "adjudicated_training_cohort",
      state: "shadow_candidate", requiredEvidence: ["current_approved_source", "resolved_context"], branches: BRANCHES }));
  return { ...common, playbooks: includeReviewStates ? await readReviewStates(context.d1, playbooks, evidence.period?.to) : playbooks };
}

export async function recordShadowPlaybookReview(context, { topic, input, identity, requestId, at = new Date() }) {
  if (!identity || !["reviewer","admin"].includes(identity.role) || typeof identity.actor !== "string" || !identity.actor.trim()) {
    throw new CommsHubError(403, "comms_hub_forbidden", "Only a reviewer or administrator may review a shadow playbook.");
  }
  if (!Object.hasOwn(REGISTRY,topic) || !input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).sort().join(",") !== "disposition,periodTo,playbookId" || !reviewStates.includes(input.disposition)
    || typeof input.periodTo !== "string" || typeof input.playbookId !== "string") {
    throw new CommsHubError(400, "intelligence_playbook_review_invalid", "Provide an exact playbook, closed evidence period and review disposition.");
  }
  const evidence = await readShadowPlaybooks(context, { at, includeReviewStates: false });
  const candidate = evidence.playbooks.find(row => row.topic === topic);
  if (!candidate || candidate.id !== input.playbookId || evidence.period?.to !== input.periodTo) {
    throw new CommsHubError(409, "intelligence_playbook_review_stale", "The playbook does not have current reviewable shadow evidence.");
  }
  await context.auditService.record({ actor:identity.actor, role:identity.role, action:REVIEW_ACTION, objectType:REVIEW_OBJECT,
    objectId:candidate.id, requestId, details:{ periodTo:input.periodTo, disposition:input.disposition } });
  return { topic, periodTo: input.periodTo, reviewState: input.disposition, liveAction: false };
}
