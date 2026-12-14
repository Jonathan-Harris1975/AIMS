import { createHash } from "node:crypto";
import { stableId } from "../domain/ids.js";
import { COMMS_HUB_INTENTS } from "../domain/ai.js";

const CHANNELS = new Set(["chat", "email", "form", "facebook", "instagram", "youtube", "linkedin", "x", "threads", "tiktok"]);
const SERVICES = new Set(["comms_hub", "outreach_guest_article", "outreach_book_feature"]);
const DECISIONS = new Set(["autonomous_reply", "hold", "clarify", "suppress", "review", "route", "qualify", "moderate",
  "operator_reply", "outreach_pitch", "outreach_follow_up", "outreach_reply", "outreach_article"]);
const EVENTS = new Set([
  "held_for_review", "auto_sent", "human_override", "operator_sent", "delivery_accepted", "delivery_confirmed", "delivery_unknown",
  "delivery_deferred", "delivery_failed", "follow_up_skipped", "visitor_continued", "visitor_repeated_question",
  "visitor_complaint", "visitor_confusion", "visitor_frustration", "human_requested", "resolved",
  "form_offered", "converted", "social_response", "moderation_reversed", "reply_received", "positive_reply",
  "reply_classified", "redirected", "out_of_office", "guidelines_requested", "outline_requested", "draft_requested",
  "decline", "opt_out", "bounce", "complaint", "article_accepted", "published", "revision_requested",
  "content_published", "content_reconciliation_required",
  "qualification_passed", "qualification_rejected", "routing_selected", "routing_held", "moderation_applied",
  "quality_error", "attribution_pending", "attribution_observed", "attribution_expired_no_signal", "attribution_confounded",
]);
const HOLD_REASONS = new Set([
  "low_confidence", "attachment_review", "approval_required", "safety_or_conduct", "missing_information",
  "automation_disabled", "rate_limited",
]);
export const INTELLIGENCE_OVERRIDE_REASON_CATEGORIES = Object.freeze(["factual", "tone", "policy", "timing", "over_reach", "under_reach", "other", "unspecified"]);
const SNAPSHOT_KEYS = new Set([
  "evidencePresent", "evidenceRequired", "clarificationRequired", "humanReviewRequired",
  "promptInjectionDetected", "attachmentReviewRequired", "autonomousEligible", "policyMatched",
  "qualificationPassed", "recipientEligible", "lawfulBasisApproved", "sourceDraftPresent",
]);
const INTENTS = new Set([...COMMS_HUB_INTENTS, "moderation", "content_routing", "outreach_qualification", "editor_reply", "book_feature"]);
const CONFOUNDER_TYPES = new Set(["model_change", "prompt_change", "policy_change", "parameter_change", "provider_incident", "holiday", "campaign_change"]);

function asFlag(value) { return value === true || value === 1; }
function boundedNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : null;
}
function json(value) { return JSON.stringify(value); }
function safeNumericMap(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key, score]) => /^[a-z0-9_.-]{1,80}$/i.test(key) &&
    typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 1).slice(0, 30));
}
function safeBooleanMap(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key, passed]) => /^[a-z0-9_.-]{1,80}$/i.test(key) &&
    typeof passed === "boolean").slice(0, 50));
}
function safeIdentifier(value, maximum = 120) {
  const text = String(value || "");
  return /^[a-z0-9._:/-]+$/i.test(text) ? text.slice(0, maximum) : null;
}
function safeSnapshot(value = {}) {
  const result = {};
  for (const key of SNAPSHOT_KEYS) if (typeof value[key] === "boolean") result[key] = value[key];
  return result;
}
function safeOutcomeMetadata(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const reasonCategory = String(value.reasonCategory || "");
  const confounderType = String(value.confounderType || "");
  return {
    ...(INTELLIGENCE_OVERRIDE_REASON_CATEGORIES.includes(reasonCategory) ? { reasonCategory } : {}),
    ...(CONFOUNDER_TYPES.has(confounderType) ? { confounderType } : {}),
  };
}
function hashReference(value) {
  return createHash("sha256").update(String(value || "unreferenced")).digest("hex");
}

export class CommsHubIntelligenceLedger {
  constructor({ d1, enabled = false, now = () => new Date() } = {}) {
    if (!d1 || typeof d1.query !== "function") throw new TypeError("Intelligence ledger requires the Comms Hub D1 client.");
    this.d1 = d1;
    this.enabled = asFlag(enabled);
    this.now = now;
  }

  async recordDecision(input = {}) {
    if (!this.enabled) return null;
    const service = SERVICES.has(input.service) ? input.service : "comms_hub";
    const channel = CHANNELS.has(input.channel) ? input.channel : "other";
    const intent = INTENTS.has(input.intent) ? input.intent : "unknown";
    const proposedAction = DECISIONS.has(input.proposedAction) ? input.proposedAction : "review";
    const decisionKey = String(input.decisionKey || "").trim().slice(0, 180);
    if (!decisionKey) throw new TypeError("Intelligence decision requires an idempotency key.");
    const id = stableId("ind", decisionKey);
    const createdAt = this.now().toISOString();
    const [existingResult, previousResult] = await Promise.all([
      this.d1.query("SELECT id FROM comms_hub_decision_records WHERE id=? OR decision_key=? LIMIT 1", [id, decisionKey]),
      this.d1.query(`SELECT id,decision_version,policy_version,parameter_set_version,prompt_version,model_id,created_at
        FROM comms_hub_decision_records WHERE service=? AND channel=? ORDER BY created_at DESC,rowid DESC LIMIT 1`, [service, channel]),
    ]);
    const alreadyRecorded = Boolean(existingResult?.results?.[0]);
    const previous = previousResult?.results?.[0] || null;
    const requestedCostStatus = new Set(["measured", "unknown", "not_applicable"]).has(input.costStatus) ? input.costStatus : "unknown";
    const cost = Number(input.costUsd);
    const costUsd = requestedCostStatus === "measured" && Number.isFinite(cost) && cost >= 0 && cost <= 1_000 ? cost : null;
    const costStatus = requestedCostStatus === "measured" && costUsd === null ? "unknown" : requestedCostStatus;
    await this.d1.query(`INSERT OR IGNORE INTO comms_hub_decision_records
      (id,decision_key,service,conversation_id,contact_id,channel,decision_kind,decision_version,policy_version,
       intent,proposed_action,confidence,risk,eligible,hold_reason,feature_snapshot_json,alternative_scores_json,
       predicted_outcomes_json,gates_evaluated_json,parameter_set_version,prompt_version,model_id,cost_status,cost_usd,cost_provider,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      id, decisionKey, service, input.conversationId || null, input.contactId || null, channel,
      String(input.decisionKind || "reply").replace(/[^a-z0-9_-]/gi, "_").slice(0, 60) || "reply",
      String(input.decisionVersion || "unknown").slice(0, 80), input.policyVersion ? String(input.policyVersion).slice(0, 80) : null,
      intent, proposedAction, boundedNumber(input.confidence), boundedNumber(input.risk), input.eligible ? 1 : 0,
      HOLD_REASONS.has(input.holdReason) ? input.holdReason : null, json(safeSnapshot(input.featureSnapshot)),
      json(safeNumericMap(input.alternativeScores)), json(safeNumericMap(input.predictedOutcomes)), json(safeBooleanMap(input.gatesEvaluated)),
      safeIdentifier(input.parameterSetVersion, 80), safeIdentifier(input.promptVersion, 80), safeIdentifier(input.modelId, 120),
      costStatus, costUsd, safeIdentifier(input.costProvider, 80), createdAt,
    ]);
    await this.recordOutcome({ decisionId: id, eventType: "attribution_pending", sourceType: "ledger", sourceRef: decisionKey,
      trustClass: "system_observed", attributionStatus: "pending" });
    if (previous && !alreadyRecorded) {
      const changed = (key) => String(previous[key] || "") !== String(input[key === "decision_version" ? "decisionVersion"
        : key === "policy_version" ? "policyVersion" : key === "parameter_set_version" ? "parameterSetVersion"
          : key === "prompt_version" ? "promptVersion" : "modelId"] || "");
      const confounderType = [
        ["parameter_set_version", "parameter_change"], ["policy_version", "policy_change"],
        ["prompt_version", "prompt_change"], ["model_id", "model_change"],
      ].find(([key]) => changed(key))?.[1];
      if (confounderType && previous.created_at < createdAt) {
        await this.recordConfounding({ from: previous.created_at, to: createdAt, service, confounderType,
          sourceRef: `${previous.id}:${id}` });
      }
    }
    return id;
  }

  async recordConfounding({ from, to, service = null, confounderType, sourceRef = "", batchSize = 500 } = {}) {
    if (!this.enabled || !CONFOUNDER_TYPES.has(confounderType)) return { recorded: 0, rejected: true };
    const start = Date.parse(from || "");
    const end = Date.parse(to || "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || (service && !SERVICES.has(service))) {
      return { recorded: 0, rejected: true };
    }
    const limit = Math.min(Math.max(Number(batchSize) || 500, 1), 500);
    const params = [new Date(start).toISOString(), new Date(end).toISOString()];
    const serviceClause = service ? " AND service=?" : "";
    if (service) params.push(service);
    params.push(limit);
    const decisions = await this.d1.query(`SELECT id FROM comms_hub_decision_records
      WHERE created_at>=? AND created_at<?${serviceClause} ORDER BY created_at,id LIMIT ?`, params);
    const source = `${confounderType}:${new Date(start).toISOString()}:${new Date(end).toISOString()}:${sourceRef}`;
    let recorded = 0;
    for (const decision of decisions?.results || []) {
      if (await this.recordOutcome({ decisionId: decision.id, eventType: "attribution_confounded",
        sourceType: "confounder", sourceRef: source, trustClass: "system_observed",
        attributionStatus: "confounded", metadata: { confounderType } })) recorded += 1;
    }
    return { recorded, rejected: false };
  }

  async recordOutcome({ decisionId, eventType, sourceType = "system", sourceRef = "", trustClass = "system_observed",
    attributionStatus = "direct", outcomeStatus = null, occurredAt = null, metadata = {} } = {}) {
    if (!this.enabled || !decisionId || !EVENTS.has(eventType)) return false;
    const trust = new Set(["system_observed", "operator_verified", "external_unverified", "proxy"]).has(trustClass)
      ? trustClass : "proxy";
    const attribution = new Set(["direct", "attributed", "unattributed", "pending", "confounded"]).has(attributionStatus)
      ? attributionStatus : "pending";
    const derivedOutcomeStatus = eventType === "attribution_pending" ? "pending"
      : eventType === "attribution_expired_no_signal" ? "expired_no_signal"
        : eventType === "attribution_confounded" ? "confounded" : "observed";
    const lifecycle = new Set(["pending", "observed", "expired_no_signal", "confounded"]).has(outcomeStatus)
      ? outcomeStatus : derivedOutcomeStatus;
    const sourceHash = hashReference(sourceRef);
    const eventId = stableId("ine", decisionId, eventType, sourceHash);
    await this.d1.query(`INSERT OR IGNORE INTO comms_hub_outcome_events
      (id,decision_id,event_type,source_type,source_ref_sha256,trust_class,attribution_status,outcome_status,occurred_at,metadata_json)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, [eventId, decisionId, eventType,
      String(sourceType || "system").replace(/[^a-z0-9_-]/gi, "_").slice(0, 60), sourceHash, trust, attribution,
      lifecycle, occurredAt || this.now().toISOString(), json(safeOutcomeMetadata(metadata))]);
    return true;
  }

  async recordOperatorReply({ decisionKey, conversationId, channel, sourceRef = "", sourceDecisionId = null,
    sourceDraftPresent = null, reasonCategory = "unspecified", occurredAt = null } = {}) {
    if (!this.enabled) return null;
    const safeReasonCategory = INTELLIGENCE_OVERRIDE_REASON_CATEGORIES.includes(reasonCategory) ? reasonCategory : "unspecified";
    const at = occurredAt || this.now().toISOString();
    const linkedSourceDraftPresent = sourceDraftPresent === null ? Boolean(sourceDecisionId) : Boolean(sourceDraftPresent);
    if (!sourceDecisionId && safeReasonCategory !== "unspecified" && conversationId) {
      const prior = await this.d1.query(`SELECT d.id FROM comms_hub_decision_records d
        JOIN comms_hub_outcome_events o ON o.decision_id=d.id AND o.event_type='auto_sent'
        WHERE d.service='comms_hub' AND d.conversation_id=? AND d.decision_kind='autonomous_reply'
          AND d.created_at<=? AND o.occurred_at<=? ORDER BY o.occurred_at DESC,d.created_at DESC,d.id DESC LIMIT 1`,
      [conversationId, at, at]);
      sourceDecisionId = prior?.results?.[0]?.id || null;
    }
    const decisionId = await this.recordDecision({ decisionKey, service: "comms_hub", conversationId, channel,
      decisionKind: "operator_reply", decisionVersion: "operator-reply-v1", intent: "unknown",
      proposedAction: "operator_reply", eligible: false, featureSnapshot: { humanReviewRequired: true,
        sourceDraftPresent: linkedSourceDraftPresent } });
    if (!decisionId) return null;
    await this.recordOutcome({ decisionId, eventType: "operator_sent", sourceType: "operator_ui_send", sourceRef,
      trustClass: "operator_verified", occurredAt: at, metadata: { reasonCategory: safeReasonCategory } });
    await this.recordOutcome({ decisionId, eventType: "delivery_accepted", sourceType: "provider_acceptance", sourceRef,
      trustClass: "system_observed", occurredAt: at });
    if (sourceDecisionId && sourceDecisionId !== decisionId) {
      const source = await this.d1.query("SELECT id FROM comms_hub_decision_records WHERE id=? LIMIT 1", [sourceDecisionId]);
      if (source?.results?.[0]) await this.recordOutcome({ decisionId: sourceDecisionId, eventType: "human_override",
        sourceType: "operator_ui_edit", sourceRef, trustClass: "operator_verified", occurredAt: at,
        metadata: { reasonCategory: safeReasonCategory } });
    }
    return decisionId;
  }

  async recordConversationOutcome({ conversationId, eventType, sourceType = "inbound_channel", sourceRef = "", trustClass = "external_unverified",
    attributionStatus = "attributed", occurredAt = null } = {}) {
    if (!this.enabled || !conversationId) return false;
    const outcomeAt = occurredAt || this.now().toISOString();
    const eligibleActions = eventType === "converted" ? ["autonomous_reply", "clarify"] : ["autonomous_reply"];
    const placeholders = eligibleActions.map(() => "?").join(",");
    const result = await this.d1.query(`SELECT d.id FROM comms_hub_decision_records d
      WHERE d.service='comms_hub' AND d.conversation_id=? AND d.created_at<=?
        AND d.proposed_action IN (${placeholders})
        AND EXISTS (SELECT 1 FROM comms_hub_outcome_events sent
          WHERE sent.decision_id=d.id AND sent.event_type IN ('auto_sent','form_offered')
            AND sent.occurred_at<=?)
      ORDER BY d.created_at DESC,d.rowid DESC LIMIT 1`,
    [conversationId, outcomeAt, ...eligibleActions, outcomeAt]);
    const decisionId = result?.results?.[0]?.id;
    if (!decisionId) return false;
    return this.recordOutcome({ decisionId, eventType, sourceType, sourceRef, trustClass, attributionStatus, occurredAt: outcomeAt });
  }

  async recordProviderOutcome({ providerMessageId, eventType, sourceType = "provider_status", occurredAt = null } = {}) {
    if (!this.enabled || !providerMessageId || !["delivery_confirmed", "delivery_failed", "delivery_deferred"].includes(eventType)) return false;
    const sourceHash = hashReference(providerMessageId);
    const result = await this.d1.query(`SELECT decision_id FROM comms_hub_outcome_events
      WHERE source_ref_sha256=? AND event_type IN ('delivery_accepted','operator_sent','auto_sent')
      ORDER BY occurred_at DESC LIMIT 1`, [sourceHash]);
    const decisionId = result?.results?.[0]?.decision_id;
    if (!decisionId) return false;
    return this.recordOutcome({ decisionId, eventType, sourceType, sourceRef: providerMessageId,
      trustClass: "system_observed", attributionStatus: "direct", occurredAt });
  }

  async expirePendingAttributions({ at = this.now().toISOString(), batchSize = 100, dryRun = false } = {}) {
    if (!this.enabled) return { expired: 0, disabled: true };
    const limit = Math.min(Math.max(Number(batchSize) || 100, 1), 500);
    const result = await this.d1.query(`SELECT d.id,d.service,d.created_at FROM comms_hub_decision_records d
      WHERE ((d.service='comms_hub' AND julianday(d.created_at) <= julianday(?) - 7)
         OR (d.service<>'comms_hub' AND julianday(d.created_at) <= julianday(?) - 60))
        AND EXISTS (SELECT 1 FROM comms_hub_outcome_events pending
          WHERE pending.decision_id=d.id AND pending.event_type='attribution_pending')
        AND NOT EXISTS (SELECT 1 FROM comms_hub_outcome_events observed
          WHERE observed.decision_id=d.id AND observed.event_type NOT IN
            ('attribution_pending','attribution_observed','attribution_confounded','auto_sent','form_offered',
             'delivery_accepted','delivery_confirmed','delivery_unknown','delivery_deferred','delivery_failed','reply_classified',
             'quality_error','draft_requested'))
      ORDER BY d.created_at,d.id LIMIT ?`, [at, at, limit]);
    const candidates = result?.results || [];
    if (dryRun) return { expired: 0, candidates: candidates.length, dryRun: true };
    for (const decision of candidates) {
      await this.recordOutcome({ decisionId: decision.id, eventType: "attribution_expired_no_signal",
        sourceType: "attribution_clock", sourceRef: `silence-window:${decision.service}:${decision.created_at}`,
        trustClass: "system_observed", attributionStatus: "unattributed", occurredAt: at });
    }
    return { expired: candidates.length, candidates: candidates.length, dryRun: false };
  }

  async metrics({ from, to }) {
    if (!this.enabled) return { enabled: false, decisions: 0, unknownCostDecisions: 0, events: [] };
    const [decisionResult, unknownCostResult, result] = await Promise.all([this.d1.query(`SELECT COUNT(*) AS count
        FROM comms_hub_decision_records WHERE created_at >= ? AND created_at < ?`, [from, to]),
      this.d1.query(`SELECT COUNT(*) AS count FROM comms_hub_decision_records
        WHERE created_at >= ? AND created_at < ? AND cost_status='unknown'`, [from, to]),
      this.d1.query(`SELECT d.service,d.channel,d.proposed_action,e.event_type,e.trust_class,
        e.attribution_status,e.outcome_status,COUNT(*) AS count
      FROM comms_hub_decision_records d
      LEFT JOIN comms_hub_outcome_events e ON e.decision_id=d.id AND e.occurred_at >= ? AND e.occurred_at < ?
      WHERE d.created_at >= ? AND d.created_at < ?
      GROUP BY d.service,d.channel,d.proposed_action,e.event_type,e.trust_class,e.attribution_status,e.outcome_status`, [from, to, from, to])]);
    return { enabled: true, decisions: Number(decisionResult?.results?.[0]?.count || 0),
      unknownCostDecisions: Number(unknownCostResult?.results?.[0]?.count || 0), events: result?.results || [] };
  }
}

export function intelligenceDecisionId({ runId, conversationId } = {}) {
  if (!runId || !conversationId) return null;
  return stableId("ind", "comms_hub", conversationId, runId);
}

export default CommsHubIntelligenceLedger;
