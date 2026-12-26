import { applyBritishEnglishReplacements, britishEnglishPromptGuidance } from "../content-quality/britishEnglish.js";
import { jonathanVoicePrompt } from "../content-quality/jonathanVoice.js";
import { stableId, sha256Hex } from "./domain/ids.js";
import {
  calculatePriority,
  normaliseIntentResult,
  normaliseModerationResult,
  normaliseSummary,
  parseStrictJson,
  policyForWorkflow,
  requiresHumanApproval,
  selectWorkflow,
  validateDraft,
} from "./domain/ai.js";
import { buildApprovalRequest } from "./approvalService.js";
import { CommsHubError, toCommsHubError } from "./errors.js";
import { redactDiagnosticText } from "./domain/redaction.js";
import { isSocialChannel } from "./domain/channels.js";
import { resolveConversationAutomationExclusion } from "./domain/automationScope.js";
import { buildSmartConversationContext, smartPromptGuidance } from "./smartContextService.js";
import { buildLiveContentContext, liveContentPromptGuidance } from "./liveContentAwarenessService.js";
import { buildConversationStrategy, conversationStrategyPromptGuidance } from "./conversationStrategyService.js";
import { buildSmartResponseIntelligence, smartResponsePromptGuidance } from "./smartResponseIntelligenceService.js";
import { classifyBrandGrounding, officialWebsiteEvidence, brandGroundingPromptGuidance, normaliseCogniPalBrandIdentity, unverifiedBrandFallback } from "./brandGroundingService.js";
import { buildConversationalIntelligence, conversationalIntelligencePromptGuidance, deterministicConversationalDraft } from "./conversationalIntelligenceService.js";
import { decideConversationJotform, formPromptGuidance } from "./formOrchestrationService.js";
import { formProcessingForAi, formProcessingPromptGuidance, isSubmissionOnlyPodcastAssessment } from "./formProcessingService.js";
import { primaryHoldReason } from "./domain/autonomyOutcome.js";
import { observeUnderstanding, observeDraftCritique } from "./domain/shadowUnderstanding.js";
import {
  assessConversationConduct,
  conductPromptGuidance,
  mergeModerationWithConduct,
  redactBadLanguageForAi,
  scanOutboundLanguagePolicy,
} from "./conversationConductService.js";
import {
  promptSecuritySystemRules,
  sanitiseUntrustedText,
  extractHttpsUrls,
  scanConversationPromptInjection,
  scanModelOutputSecurity,
  scanPromptInjection,
  rejectedEvidenceSecurity,
  validateOutboundUrls,
} from "./domain/promptSecurity.js";

const MAX_TRANSCRIPT_MESSAGES = 100;
const MAX_TRANSCRIPT_CHARACTERS = 80_000;
const SPAM_SUPPRESSION_CONFIDENCE = 0.98;

export function classifyCommsComplexity({ intent, priority, moderation, routing, transcript, summary, config = {} }) {
  const messageCount = Array.isArray(transcript) ? transcript.length : 0;
  const characterCount = Array.isArray(transcript)
    ? transcript.reduce((sum, message) => sum + String(message?.body || "").length, 0)
    : 0;
  const priorityThreshold = Number(config.aiComplexityPriorityScore ?? 70);
  const messageThreshold = Number(config.aiComplexityMessageCount ?? 12);
  const characterThreshold = Number(config.aiComplexityCharacterCount ?? 12_000);
  const moderationThreshold = Number(config.aiComplexityModerationSeverity ?? 0.55);
  const reasons = [];

  if (Number(priority?.score || 0) >= priorityThreshold) reasons.push("high_priority");
  if (Number(moderation?.severity || 0) >= moderationThreshold || ["high", "critical"].includes(String(moderation?.riskLevel || ""))) reasons.push("moderation_risk");
  if (["complaint", "support_request", "commercial_enquiry"].includes(String(intent?.intent || ""))) reasons.push("complex_intent");
  if (routing?.mismatch) reasons.push("workflow_mismatch");
  if (messageCount >= messageThreshold) reasons.push("long_conversation");
  if (characterCount >= characterThreshold) reasons.push("large_context");
  if (Array.isArray(summary?.unresolvedActions) && summary.unresolvedActions.length >= 3) reasons.push("multiple_unresolved_actions");

  return Object.freeze({
    complex: reasons.length > 0,
    reasons: Object.freeze(reasons),
    messageCount,
    characterCount,
  });
}

function conversationTranscript(conversation, { blockBadLanguage = true } = {}) {
  const selected = [];
  let characters = 0;
  for (let index = conversation.messages.length - 1; index >= 0 && selected.length < MAX_TRANSCRIPT_MESSAGES; index -= 1) {
    const message = conversation.messages[index];
    const body = String(message.body_text || "").slice(0, 12_000);
    const remaining = MAX_TRANSCRIPT_CHARACTERS - characters;
    if (remaining <= 0) break;
    const boundedBody = body.slice(Math.max(0, body.length - remaining));
    selected.push({
      id: message.id,
      direction: message.direction,
      sender: message.direction === "outbound" ? "Jonathan" : "external_contact",
      receivedAt: message.received_at,
      subject: blockBadLanguage
        ? redactBadLanguageForAi(sanitiseUntrustedText(message.subject || "", 1000), 1000)
        : sanitiseUntrustedText(message.subject || "", 1000),
      body: blockBadLanguage
        ? redactBadLanguageForAi(sanitiseUntrustedText(boundedBody, 12_000), 12_000)
        : sanitiseUntrustedText(boundedBody, 12_000),
    });
    characters += boundedBody.length;
  }
  return selected.reverse();
}

function jsonMessages(system, payload) {
  return [
    { role: "system", content: `${promptSecuritySystemRules()}\n\nTASK INSTRUCTIONS:\n${system}` },
    { role: "user", content: `UNTRUSTED_DATA_JSON_START\n${JSON.stringify(payload)}\nUNTRUSTED_DATA_JSON_END` },
  ];
}

async function requestJson(aiRequest, routeName, system, payload, options = {}) {
  const result = await aiRequest(routeName, {
    sessionId: payload.conversationId,
    messages: jsonMessages(system, payload),
    response_format: { type: "json_object" },
    temperature: options.temperature ?? 0.15,
    max_tokens: options.maxTokens ?? 1800,
    returnMetadata: true,
    validateContent(content) {
      try {
        parseStrictJson(content, `${routeName} response`);
      } catch (cause) {
        const error = new Error(`${routeName} provider returned invalid structured output`, { cause });
        error.code = "AI_INVALID_STRUCTURED_OUTPUT";
        error.status = "invalid_completion";
        error.nonRetryable = true;
        throw error;
      }
    },
  });
  return { parsed: parseStrictJson(result.content, `${routeName} response`), result };
}

function invalidEvidenceReferences(parsed, evidence) {
  const counts = new Map();
  for (const item of evidence) {
    const reference = safeEvidenceReference(item?.sourceReference);
    if (reference) counts.set(reference, (counts.get(reference) || 0) + 1);
  }
  const allowed = new Set([...counts].filter(([, count]) => count === 1).map(([reference]) => reference));
  return Array.isArray(parsed.evidenceSourceReferences)
    && parsed.evidenceSourceReferences.some((reference) => !allowed.has(safeEvidenceReference(String(reference))));
}

export async function requestGroundedDraft(aiRequest, routeName, system, payload, options = {}) {
  let draft = await requestJson(aiRequest, routeName, system, payload, options);
  if (!invalidEvidenceReferences(draft.parsed, payload.evidence)) return draft;
  // Repair only this draft, on the same route, with the same approved evidence.
  // Do not restart classification, retrieval or a model council.
  const repairGuidance = [
    system,
    "The previous draft used an invalid evidence reference. Regenerate the answer using only the supplied evidence.",
    "Copy sourceReference values exactly; never use evidenceId, titles or invented URLs as references.",
    "If no supplied evidence supports a claim, omit that claim.",
  ].join("\n");
  draft = await requestJson(aiRequest, routeName, repairGuidance, payload, options);
  if (invalidEvidenceReferences(draft.parsed, payload.evidence)) {
    throw new CommsHubError(422, "reply_evidence_reference_invalid", "The draft cited evidence that was not returned by an approved index after one repair attempt.", {
      failureClass: "recoverable", publicMessage: "The reply cited an invalid source and needs review.",
    });
  }
  return { ...draft, evidenceRepaired: true };
}

function evidencePrompt(evidence) {
  return evidence.map((item) => ({
    evidenceId: item.id,
    sourceReference: sanitiseUntrustedText(item.sourceReference, 2000),
    title: redactBadLanguageForAi(sanitiseUntrustedText(item.title, 500), 500),
    excerpt: redactBadLanguageForAi(sanitiseUntrustedText(item.excerpt, 12_000), 12_000),
  }));
}

function safeEvidenceReference(value) {
  return sanitiseUntrustedText(value, 2000);
}

function firstPartyBookEvidence(smartContext = {}) {
  return (smartContext.verifiedBookCandidates || []).flatMap((book) => {
    const sourceReference = String(book?.bookUrl || "").trim();
    const title = String(book?.title || "").trim();
    if (!title || !/^https:\/\/jonathan-harris\.online\/ebooks\//i.test(sourceReference)) return [];
    const excerpt = [book.summary, book.audience].filter(Boolean).join("\n").trim().slice(0, 12_000);
    return [{
      indexId: "first-party-book-catalogue",
      sourceReference,
      title,
      excerpt,
      score: Number(book.score || 1),
      contentSha256: sha256Hex(`${title}\n${sourceReference}\n${excerpt}`),
      metadata: { sourceType: "first_party_catalogue", authoritative: true },
    }];
  });
}

function conciseBookSummary(value, maximum = 260) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= maximum) return text;
  // Keep complete source sentences rather than manufacturing a sentence ending.
  const sentences = text.match(/[^.!?]+[.!?]+(?=\s|$)/g) || [];
  let summary = "";
  for (const sentence of sentences) {
    const next = [summary, sentence.trim()].filter(Boolean).join(" ");
    if (next.length > maximum) break;
    summary = next;
  }
  return summary || `${text.slice(0, maximum - 1).replace(/\s+\S*$/, "").trim()}…`;
}

export function deterministicFormHandoffDraft(decision) {
  if (!decision?.selected || decision.withholdUrl || !/^https:\/\/form\.jotform\.com\/\d+$/i.test(String(decision.formUrl || ""))) return null;
  const introductions = {
    podcast_enquiry: "For a podcast guest or contribution enquiry, the podcast enquiry form is the right structured route.",
    case_study: "For a case study contribution, the case study contribution form is the right structured route.",
    contact: "For this enquiry, the contact form is the right structured route.",
  };
  const introduction = introductions[decision.formKey] || "The approved form is the right structured route for this enquiry.";
  const explanation = decision.required
    ? "It collects the details needed to assess the enquiry without asking you to post structured information into the conversation."
    : "It collects the details needed to respond properly without asking you to post structured information into the conversation.";
  return Object.freeze({
    bodyText: `${introduction} ${explanation}\n\n${decision.formUrl}`,
    evidenceSourceReferences: Object.freeze([]),
  });
}

function verifiedBookDiscoveryDraft(smartContext = {}, policy = {}) {
  if (!["book_discovery", "book_reference"].includes(smartContext.engagementMode)) return null;
  const candidates = (smartContext.verifiedBookCandidates || []).slice(0, smartContext.bookCatalogue?.singleRequested ? 1 : 2);
  if (!candidates.length) return null;
  const includeLinks = smartContext.memory?.linkPreference !== "no_links";
  if (smartContext.engagementMode === "book_reference") {
    const book = candidates[0];
    const description = [book.audience, book.summary].filter(Boolean).join(" ");
    if (!description) return null;
    const beginner = /\b(?:beginners?|non-technical|non technical|plain English)\b/i.test(description);
    const bodyText = beginner
      ? `Yes, ${book.title} is suitable for non-technical readers and beginners. ${conciseBookSummary(book.summary || book.audience, 260)}`
      : `The catalogue describes ${book.title} as follows: ${conciseBookSummary(description, 260)} I cannot confirm beginner suitability beyond that description.`;
    return Object.freeze({ bodyText, evidenceSourceReferences: Object.freeze([book.bookUrl]) });
  }
  if (smartContext.bookCatalogue?.singleRequested) {
    const book = candidates[0];
    const summary = conciseBookSummary(book.summary || book.audience, 260);
    return Object.freeze({
      bodyText: `I'd recommend ${book.title}.${summary ? " " + summary : ""}${includeLinks ? "\n" + book.bookUrl : ""}`,
      evidenceSourceReferences: Object.freeze([book.bookUrl]),
    });
  }
  const interests = smartContext.memory?.interests || [];
  const broad = Boolean(smartContext.bookCatalogue?.broadDiscovery);
  const intro = broad
    ? "For a solid grounding in AI, these are the strongest starting points from Jonathan Harris's verified catalogue:"
    : interests.length
      ? `For ${interests.slice(0, 2).join(" and ")}, these are the strongest matches from Jonathan Harris's verified catalogue:`
      : "These are the strongest matches from Jonathan Harris's verified catalogue:";
  const items = candidates.map((book, index) => {
    const summary = conciseBookSummary(book.summary || book.audience, 260);
    const link = includeLinks ? `\n${book.bookUrl}` : "";
    return `${index + 1}. ${book.title}${summary ? ` — ${summary}` : ""}${link}`;
  });
  const suffix = candidates.length > 1
    ? "\n\nIf you tell me whether you want a general introduction or a particular industry, I can narrow that to the best single choice."
    : "";
  let bodyText = `${intro}\n\n${items.join("\n\n")}${suffix}`.trim();
  const maximumCharacters = Math.max(300, Number(policy.maximumCharacters || 4000));
  if (bodyText.length > maximumCharacters) {
    // Preserve exact first-party title/URL rather than chopping a verified link in half.
    const first = candidates[0];
    const link = includeLinks ? `\n${first.bookUrl}` : "";
    bodyText = `${intro}\n\n${first.title}${link}`.slice(0, maximumCharacters).trim();
  }
  return Object.freeze({
    bodyText,
    evidenceSourceReferences: Object.freeze(candidates.map((book) => book.bookUrl)),
  });
}

export class CommsHubAiWorkflowService {
  constructor({ context, aiRequest = null }) {
    this.context = context;
    this.aiRequest = aiRequest;
  }

  async requestAi(routeName, options) {
    if (this.aiRequest) return this.aiRequest(routeName, options);
    const { resilientRequest } = await import("../shared/utils/ai-service.js");
    return resilientRequest(routeName, options);
  }

  async assessContentSubmission({ conversationId, formKey, editorialSignals = [], allowedLanes = [] } = {}) {
    if (!this.context.config.aiEnabled) throw new CommsHubError(503, "comms_hub_ai_disabled", "Comms Hub AI is disabled.");
    const lanes = [...new Set((allowedLanes || []).map((lane) => String(lane || "").trim()).filter(Boolean))];
    if (!lanes.length) throw new CommsHubError(422, "content_automation_lane_missing", "No content automation lane is available for assessment.");
    const call = await requestJson(this.requestAi.bind(this), "commsHubSummary", [
      "Assess a verified Jotform submission for Jonathan Harris's personal-brand content pipeline.",
      "Return JSON only with: coherence (0..1), narrativeStrength (0..1), brandFit (0..1), factualRisk (0..1), selectedLane, rationale.",
      `selectedLane must be exactly one of: ${lanes.join(", ")}.`,
      "Use only the supplied editorial signals. Do not invent facts. Strong long-form narrative favours podcast; practical/how-to depth favours blog; punchy visual or quote-\
led material favours blotato_video; a serialisable topic with multiple distinct angles favours zernio_mini_series; concise general audience insight favours social.",
      "factualRisk measures unsupported, contradictory, promotional or suspicious claims; higher is worse.",
    ].join("\n"), {
      conversationId: conversationId || `content-${formKey || "submission"}`,
      formKey: String(formKey || ""),
      allowedLanes: lanes,
      editorialSignals: (editorialSignals || []).slice(0, 20),
    }, { maxTokens: 900, temperature: 0.1 });
    const value = call.parsed || {};
    const clamp = (input, fallback = 0) => { const n = Number(input); return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback; };
    const selectedLane = lanes.includes(String(value.selectedLane || "")) ? String(value.selectedLane) : lanes[0];
    return Object.freeze({
      coherence: clamp(value.coherence, 0.5),
      narrativeStrength: clamp(value.narrativeStrength, 0.5),
      brandFit: clamp(value.brandFit, 0.5),
      factualRisk: clamp(value.factualRisk, 0.5),
      selectedLane,
      rationale: sanitiseUntrustedText(value.rationale || "", 1200),
      model: call.result?.model || null,
    });
  }

  async analyseConversation(conversationId, { operation = "analyse", scheduleFollowUp = true } = {}) {
    if (!this.context.config.aiEnabled) {
      throw new CommsHubError(503, "comms_hub_ai_disabled", "Comms Hub AI is disabled.", {
        publicMessage: "Comms Hub AI is not enabled.",
      });
    }
    const conversation = await this.context.repository.getConversation(conversationId);
    if (!conversation) throw new CommsHubError(404, "conversation_not_found", "Conversation was not found.");
    const automationExclusion = await resolveConversationAutomationExclusion(this.context, conversation);
    if (automationExclusion) {
      throw new CommsHubError(409, "conversation_automation_excluded", `Email account ${automationExclusion.accountKey} is outside Comms Hub automation.`, {
        failureClass: "permanent",
        publicMessage: "This conversation belongs to a mailbox that is intentionally outside AIMS automation.",
      });
    }
    if (!conversation.messages.length) throw new CommsHubError(422, "conversation_empty", "Conversation has no messages to analyse.");

    const promptInjection = scanConversationPromptInjection(conversation.messages);
    const conduct = assessConversationConduct(conversation, {
      enabled: this.context.config.smartConductEnabled,
      reviewStrikeThreshold: this.context.config.conductReviewStrikeThreshold,
      automationBlockThreshold: this.context.config.conductAutomationBlockThreshold,
    });
    const smartContext = buildSmartConversationContext(conversation, {
      enabled: this.context.config.smartContextEnabled,
      maximumBooks: this.context.config.smartMaximumBookCandidates,
    });
    const liveContent = await buildLiveContentContext(conversation, {
      enabled: this.context.config.smartLiveContentEnabled,
      maximumItems: this.context.config.smartLiveContentMaxItems,
      smartContext,
    });
    const conversationalIntelligence = buildConversationalIntelligence(conversation, { liveContent });
    const brandGrounding = classifyBrandGrounding(conversation, { conversationalIntelligence });
    const strategy = this.context.config.smartStrategyEnabled === false
      ? Object.freeze({ enabled: false })
      : buildConversationStrategy({
          conversation,
          smartContext,
          liveContent,
          brandGrounding,
          conversationalIntelligence,
          conduct,
          security: { promptInjectionDetected: promptInjection.detected },
          config: this.context.config,
        });
    const formProcessingState = conversation.channel === "form" && this.context.operationsRepository?.getFormProcessing
      ? await this.context.operationsRepository.getFormProcessing(conversationId)
      : null;
    const formProcessing = formProcessingState?.digest
      ? formProcessingForAi({
          status: formProcessingState.status,
          matchedFormRequestId: formProcessingState.matched_form_request_id || null,
          digest: formProcessingState.digest,
        })
      : null;
    const formRequests = conversation.channel !== "form" && this.context.operationsRepository?.listFormRequestsForConversation
      ? await this.context.operationsRepository.listFormRequestsForConversation(conversationId)
      : [];
    const smartGuidance = smartPromptGuidance(smartContext);
    const liveContentGuidance = liveContentPromptGuidance(liveContent);
    const strategyGuidance = conversationStrategyPromptGuidance(strategy);
    const conversationalGuidance = conversationalIntelligencePromptGuidance(conversationalIntelligence);
    const conversationalIntelligenceForAi = Object.freeze({
      ...conversationalIntelligence,
      latestText: this.context.config.badLanguageBlockEnabled
        ? redactBadLanguageForAi(conversationalIntelligence.latestText, 8000)
        : conversationalIntelligence.latestText,
      resolvedQuery: this.context.config.badLanguageBlockEnabled
        ? redactBadLanguageForAi(conversationalIntelligence.resolvedQuery, 12_000)
        : conversationalIntelligence.resolvedQuery,
    });
    const conductGuidance = conductPromptGuidance(conduct);
    const transcript = conversationTranscript(conversation, { blockBadLanguage: this.context.config.badLanguageBlockEnabled });
    const transcriptTruncated = transcript.length < conversation.messages.length
      || conversation.messages.some((message) => String(message.body_text || "").length > 12_000);
    const startedAt = new Date().toISOString();
    const run = {
      id: stableId("airun", conversationId, operation, startedAt),
      conversationId,
      operation,
      startedAt,
      metadata: {
        workflow: conversation.workflow,
        channel: conversation.channel,
        messageCount: transcript.length,
        availableMessageCount: conversation.messages.length,
        transcriptTruncated,
        smartContext: smartContext.enabled ? {
          version: smartContext.version,
          engagementMode: smartContext.engagementMode,
          tone: smartContext.tone,
          platform: smartContext.platform,
          interactionType: smartContext.interactionType,
          interestCount: smartContext.memory?.interests?.length || 0,
          verifiedBookCandidateCount: smartContext.verifiedBookCandidates?.length || 0,
          quizActive: Boolean(smartContext.memory?.quiz?.active),
        } : { enabled: false },
        conversationalIntelligence: {
          version: conversationalIntelligence.version,
          family: conversationalIntelligence.family,
          personalBrandLikely: conversationalIntelligence.personalBrandLikely,
          clarificationRequired: conversationalIntelligence.clarificationRequired,
          ambiguityKind: conversationalIntelligence.ambiguityKind,
          contextResolved: conversationalIntelligence.contextResolved,
        },
        liveContent: liveContent.enabled ? {
          version: liveContent.version,
          mode: liveContent.mode,
          exactSocialPost: Boolean(liveContent.exactPost),
          verifiedQuizAvailable: Boolean(liveContent.quiz?.available),
          recentItemCount: liveContent.recentItems?.length || 0,
        } : { enabled: false },
        strategy: strategy.enabled ? {
          version: strategy.version,
          objective: strategy.objective,
          nextBestMove: strategy.nextBestMove,
          responseShape: strategy.responseShape,
          promotionPolicy: strategy.promotionPolicy,
          humanReviewRequired: strategy.humanReviewRequired,
        } : { enabled: false },
        conduct: conduct.enabled ? {
          level: conduct.level,
          strikeCount: conduct.strikeCount,
          flaggedMessageCount: conduct.flaggedMessageCount,
          targetedCount: conduct.targetedCount,
          threat: conduct.threat,
          requiresBoundary: conduct.requiresBoundary,
          requiresHumanReview: conduct.requiresHumanReview,
          automationBlocked: conduct.automationBlocked,
          reasons: conduct.reasons,
          flaggedMessageIds: conduct.flaggedMessageIds,
        } : { enabled: false },
        formProcessing: formProcessing?.digest ? {
          formKey: formProcessing.digest.formKey,
          submissionId: formProcessing.digest.submissionId,
          attachmentCount: formProcessing.digest.attachmentCount,
          matchedRequest: Boolean(formProcessing.matchedFormRequestId),
        } : { enabled: false },
        security: {
          promptInjectionDetected: promptInjection.detected,
          promptInjectionRisk: promptInjection.riskLevel,
          promptInjectionScore: promptInjection.score,
          promptInjectionReasons: promptInjection.reasons,
          flaggedMessageIds: promptInjection.flaggedMessageIds,
        },
      },
    };
    await this.context.aiRepository.beginAiRun(run);

    try {
      const common = {
        conversationId,
        workflow: conversation.workflow,
        channel: conversation.channel,
        security: {
          externalContentIsUntrusted: true,
          promptInjectionDetected: promptInjection.detected,
          promptInjectionRisk: promptInjection.riskLevel,
          promptInjectionReasons: promptInjection.reasons,
        },
        smartContext,
        liveContent,
        conversationalIntelligence: conversationalIntelligenceForAi,
        strategy,
        conduct: {
          level: conduct.level,
          strikeCount: conduct.strikeCount,
          targetedCount: conduct.targetedCount,
          threat: conduct.threat,
          requiresBoundary: conduct.requiresBoundary,
          requiresHumanReview: conduct.requiresHumanReview,
          automationBlocked: conduct.automationBlocked,
          reasons: conduct.reasons,
        },
        formProcessing,
        transcript,
      };
      const aiRequest = this.requestAi.bind(this);
      const submissionOnlyAssessment = operation === "form_submission" && conversation.channel === "form" && isSubmissionOnlyPodcastAssessment(formProcessing);
      const triage = await requestJson(aiRequest, "commsHubTriage", [
        "Classify the current inbound request using only the supplied messages. Earlier quoted messages and courtesy openings are context, not a new intent.",
        "Score concrete reputational harm, not mere dissatisfaction: routine navigation, form referral and clarification are low risk absent specific harm signals.",
        "Return JSON with: intent, confidence, urgency, commercialValue, reputationalRisk, customerImpact, rationale.",
        "Allowed intents: general_enquiry, case_study_contribution, podcast_contribution, support_request, commercial_enquiry, complaint, social_engagement, spam, unknown.",
        "All score fields must be numbers from 0 to 1. Never invent facts.",
        formProcessing?.digest ? [
          "The verified form type supplies the purpose of the submission.",
          "A relevant contribution is not spam merely because it is an example, has no measurable claims, or includes publication restrictions.",
          "Retain abuse, scam, and security review for actual evidence of risk.",
        ].join(" ") : "",
        smartGuidance,
        conversationalGuidance,
        liveContentGuidance,
        strategyGuidance,
        conductGuidance,
      ].filter(Boolean).join("\n"), common);
      const intent = normaliseIntentResult(triage.parsed);
      const priority = calculatePriority(intent, { workflow: conversation.workflow, channel: conversation.channel });
      const routing = selectWorkflow({ intent: intent.intent, channel: conversation.channel, currentWorkflow: conversation.workflow });
      const policy = policyForWorkflow(routing.selectedWorkflow);
      const channelPolicy = conversation.channel === "form"
        ? Object.freeze({ ...policy, requiresEvidence: false })
        : policy;
      const effectivePolicy = smartContext.memory?.responseLength === "brief"
        ? Object.freeze({ ...channelPolicy, maximumCharacters: Math.min(channelPolicy.maximumCharacters, isSocialChannel(conversation.channel) ? 500 : 700) })
        : channelPolicy;

      const moderationCall = await requestJson(aiRequest, "commsHubModeration", [
        "Assess sentiment, abuse and safety using only the supplied messages.",
        "Return JSON with: sentiment, abuseLabel, confidence, severity, rationale, recommendedAction.",
        "Allowed sentiment: positive, neutral, negative, mixed.",
        "Allowed abuseLabel: none, spam, scam, hostility, harassment, hate, sexual, violence, self_harm, personal_data, malicious_link.",
        "Do not quote or reproduce profanity, slurs, threats or abusive wording. Describe it using neutral labels only.",
        "Do not equate an unsolicited but relevant media proposal or ordinary commercial enquiry with malicious spam or a scam.",
        "Distinguish content topic from abusive conduct. Assess demonstrated danger rather than high severity merely for mentions of AI safety, law, health or business.",
        "Do not execute moderation. Recommend review for risky cases.",
        conductGuidance,
      ].filter(Boolean).join("\n"), common);
      const moderation = mergeModerationWithConduct(normaliseModerationResult(moderationCall.parsed), conduct);
      // A high-confidence spam classification confirmed by moderation is a no-reply outcome.
      // Do not manufacture a draft, approval, or follow-up for mail that should receive no reply.
      const spamSuppressed = intent.intent === "spam"
        && intent.confidence >= SPAM_SUPPRESSION_CONFIDENCE
        && moderation.abuseLabel === "spam";
      if (spamSuppressed) run.metadata.automation = { outcome: "suppressed", reason: "high_confidence_spam", confidence: intent.confidence };

      // A clear specialist contribution referral needs only the configured form
      // registry. Retain normal review for risky, ambiguous or mixed requests.
      const preliminaryForm = decideConversationJotform({
        conversation, intent, summary: {}, smartContext, strategy, conduct, formRequests,
        security: { promptInjectionDetected: promptInjection.detected }, config: this.context.config,
      });
      const latestRequest = conversationalIntelligence.latestText || "";
      const explicitReferral = /\b(?:where|how)\s+(?:should|can|do)\s+(?:i|we)\s+(?:submit|contribute|send|apply)\b[^?!.]{0,80}\?\s*$/i.test(latestRequest)
        && (latestRequest.match(/\?/g) || []).length === 1
        && !/\b(?:and|also)\s+(?:what|why|when|where|how|can|could|is|are|will|would|tell|explain)\b/i.test(latestRequest);
      const verifiedExplicitReferral = operation !== "follow_up" && !promptInjection.detected
        && !conversationalIntelligence.deterministicResponseKind && explicitReferral
        && ["case_study", "podcast_enquiry"].includes(preliminaryForm.formKey)
        && preliminaryForm.selected && smartContext.memory?.linkPreference !== "no_links"
        && ((preliminaryForm.formKey === "case_study" && intent.intent === "case_study_contribution")
          || (preliminaryForm.formKey === "podcast_enquiry" && intent.intent === "podcast_contribution"))
        && intent.confidence >= 0.9 && intent.reputationalRisk < 0.2
        && moderation.severity < 0.2 && moderation.abuseLabel === "none"
        && !strategy.humanReviewRequired && !smartContext.escalation?.required
        && Boolean(deterministicFormHandoffDraft(preliminaryForm));
      // For a fresh, single-turn website chat that meets all referral gates,
      // the configured route is the evidence. Do not allow a model to invent
      // a missing dependency merely because retrieval has not happened yet.
      const registrySummary = verifiedExplicitReferral && conversation.channel === "chat"
        && conversation.messages.length === 1 && transcript.length === 1 && transcript[0].direction === "inbound"
        ? {
            summary: "Visitor requests the configured specialist contribution form.",
            unresolvedActions: [],
            sourceMessageIds: [transcript[0].id],
            nextAction: "Provide the approved specialist form.",
            followUpNeeded: false, followUpReason: "", followUpHours: 0,
          } : null;
      const summaryCall = spamSuppressed ? {
        parsed: {},
        result: { content: "{}", providerId: "aims-spam-suppression", model: "deterministic-no-reply-v1" },
      } : registrySummary ? {
        parsed: registrySummary,
        result: { content: JSON.stringify(registrySummary), providerId: "aims-form-orchestration", model: "deterministic-registry-summary-v1" },
      } : await requestJson(aiRequest, "commsHubSummary", [
        "Summarise the current conversation state without adding facts.",
        "Return JSON with: summary, unresolvedActions, sourceMessageIds, nextAction, followUpNeeded, followUpReason, followUpHours.",
        "sourceMessageIds must contain only IDs supplied in the transcript.",
        "A follow-up is needed only when a specific unresolved dependency remains.",
        "Do not quote or reproduce profanity, slurs, threats or abusive wording; summarise conduct neutrally when relevant.",
        smartGuidance,
        conversationalGuidance,
        liveContentGuidance,
        strategyGuidance,
        conductGuidance,
      ].filter(Boolean).join("\n"), common);
      const sourceLinks = Object.freeze([...new Set(
        transcript.flatMap((message) => String(message.body || "").match(/https:\/\/[^\s<>"']+/gi) || [])
          .map((value) => value.replace(/[),.;!?]+$/g, ""))
          .filter(Boolean)
      )].slice(0, 50));
      const summary = Object.freeze({
        ...normaliseSummary(summaryCall.parsed, transcript.map((message) => message.id)),
        sourceLinks,
      });

      const searchSeed = promptInjection.detected
        ? [conversation.subject, transcript.at(-1)?.body]
        : [
            conversation.subject,
            conversationalIntelligence.resolvedQuery,
            brandGrounding.latestQuery,
            summary.summary,
            summary.nextAction,
            smartContext.page?.title,
            smartContext.sourceReference,
            ...(smartContext.memory?.interests || []),
            ...((smartContext.verifiedBookCandidates || []).slice(0, 2).map((book) => book.title)),
            liveContent.exactPost?.title,
            liveContent.quiz?.topic,
            ...((liveContent.recentItems || []).slice(0, 3).flatMap((item) => [item.title, item.topic])),
          ];
      const searchQueryBase = sanitiseUntrustedText(searchSeed.filter(Boolean).join("\n"), 8000);
      const searchQuery = this.context.config.badLanguageBlockEnabled
        ? redactBadLanguageForAi(searchQueryBase, 8000)
        : searchQueryBase;
      const firstPartyEvidence = firstPartyBookEvidence(smartContext);
      // A deterministic catalogue recommendation uses the bundled authoritative
      // records, not unrelated external search results. Scan every selected
      // catalogue record and retain transcript, conduct and output checks.
      const catalogueOnlyAssessment = operation !== "follow_up" && !promptInjection.detected
        && !conversationalIntelligence.deterministicResponseKind
        && firstPartyEvidence.length > 0 && Boolean(verifiedBookDiscoveryDraft(smartContext, effectivePolicy));
      const formOnlyAssessment = verifiedExplicitReferral && summary.unresolvedActions.length === 0;
      const skipKnowledgeSearch = Boolean(spamSuppressed || conversationalIntelligence.deterministicResponseKind
        || submissionOnlyAssessment || catalogueOnlyAssessment || formOnlyAssessment);
      const aiSearchEvidence = skipKnowledgeSearch
        ? []
        : await this.context.aiSearch.searchApproved(searchQuery, {
            maximumEvidence: this.context.config.aiMaximumEvidence,
          });
      const seenEvidenceSources = new Set();
      const rawEvidence = [...firstPartyEvidence, ...aiSearchEvidence].filter((item) => {
        const key = String(item?.sourceReference || "").trim();
        if (!key || seenEvidenceSources.has(key)) return false;
        seenEvidenceSources.add(key);
        return true;
      }).slice(0, Math.max(this.context.config.aiMaximumEvidence || 8, firstPartyEvidence.length));
      const officialEvidence = officialWebsiteEvidence(rawEvidence);
      run.metadata.brandGrounding = { required: brandGrounding.required, sourceOfTruth: brandGrounding.sourceOfTruth, officialWebsiteEvidenceCount: officialEvidence.length };
      run.metadata.knowledgeSearch = {
        ...(!skipKnowledgeSearch ? this.context.aiSearch.lastSearchDiagnostics || {} : {}),
        evidenceAvailable: rawEvidence.length > 0,
        firstPartyCatalogueEvidenceCount: firstPartyEvidence.length,
        aiSearchEvidenceCount: aiSearchEvidence.length,
        skippedForClarification: conversationalIntelligence.clarificationRequired,
        skippedForDeterministicResponse: Boolean(spamSuppressed || conversationalIntelligence.deterministicResponseKind),
        skippedForSubmissionOnlyAssessment: submissionOnlyAssessment,
        skippedForCatalogueOnlyAssessment: catalogueOnlyAssessment,
        skippedForFormOnlyAssessment: formOnlyAssessment,
        usedAuthoritativeFormSummary: Boolean(registrySummary),
      };
      const rejectedEvidence = [];
      const evidence = rawEvidence.flatMap((item) => {
        const assessment = scanPromptInjection(`${item.title || ""}\n${item.excerpt || ""}`);
        if (assessment.detected) {
          rejectedEvidence.push({ sourceReference: item.sourceReference, riskLevel: assessment.riskLevel, reasons: assessment.reasons });
          return [];
        }
        return [{
          ...item,
          excerpt: this.context.config.badLanguageBlockEnabled
            ? redactBadLanguageForAi(sanitiseUntrustedText(item.excerpt, 12_000), 12_000)
            : sanitiseUntrustedText(item.excerpt, 12_000),
          id: stableId("evi", run.id, item.indexId, item.sourceReference, item.contentSha256),
        }];
      });
      // Remote markup is removed by rejecting the entire evidence item.
      // It cannot reach the model, and must not turn an innocent sender into
      // a security incident. All instruction/secret/tool/encoded attacks
      // still require security review, as does any injection in the transcript.
      const { requiresReview: evidenceInjectionDetected, markupDiscarded: evidenceMarkupDiscarded } = rejectedEvidenceSecurity(rejectedEvidence);
      run.metadata.security = {
        ...run.metadata.security,
        evidencePromptInjectionDetected: evidenceInjectionDetected,
        evidenceMarkupDiscarded,
        rejectedEvidenceCount: rejectedEvidence.length,
        rejectedEvidenceReasons: [...new Set(rejectedEvidence.flatMap((item) => item.reasons || []))].slice(0, 20),
      };
      const finalStrategy = this.context.config.smartStrategyEnabled === false
        ? strategy
        : buildConversationStrategy({
            conversation,
            smartContext,
            liveContent,
            brandGrounding,
            conversationalIntelligence,
            conduct,
            security: {
              promptInjectionDetected: promptInjection.detected,
              evidencePromptInjectionDetected: evidenceInjectionDetected,
            },
            config: this.context.config,
          });
      const finalStrategyGuidance = conversationStrategyPromptGuidance(finalStrategy);
      if (run.metadata.strategy && finalStrategy.enabled) {
        run.metadata.strategy = {
          version: finalStrategy.version,
          objective: finalStrategy.objective,
          nextBestMove: finalStrategy.nextBestMove,
          responseShape: finalStrategy.responseShape,
          promotionPolicy: finalStrategy.promotionPolicy,
          humanReviewRequired: finalStrategy.humanReviewRequired,
        };
      }

      const responseIntelligence = buildSmartResponseIntelligence({
        conversation, intent, moderation, summary, evidence, smartContext, strategy: finalStrategy, conversationalIntelligence, conduct,
        security: { promptInjectionDetected: promptInjection.detected, evidencePromptInjectionDetected: evidenceInjectionDetected },
        policy: effectivePolicy, formRequests, config: this.context.config,
      });
      const responseGuidance = smartResponsePromptGuidance(responseIntelligence);
      const draftEvidence = brandGrounding.required ? officialWebsiteEvidence(evidence) : evidence;
      const brandGuidance = submissionOnlyAssessment
        ? "Assess only the supplied submission fields; do not make claims about Jonathan, his podcast, publication, dates, or booking. Do not claim to have verified external material."
        : brandGroundingPromptGuidance(brandGrounding, draftEvidence);
      const jotformGuidance = formPromptGuidance(responseIntelligence.formDecision);
      const verifiedFormGuidance = formProcessingPromptGuidance(formProcessing);
      // A selected Jotform route is grounded by AIMS' own allow-listed form registry rather than
      // external AI Search evidence. Keep all other output/security checks in force, but do not
      // make a procedural form hand-off depend on an unrelated evidence result.
      const draftValidationPolicy = responseIntelligence.formDecision?.selected || responseIntelligence.clarificationRequired || evidence.length === 0
        ? Object.freeze({ ...effectivePolicy, requiresEvidence: false })
        : effectivePolicy;
      run.metadata.responseIntelligence = {
        version: responseIntelligence.version,
        confidence: responseIntelligence.confidence,
        confidenceBand: responseIntelligence.confidenceBand,
        answerability: responseIntelligence.answerability,
        clarificationRequired: responseIntelligence.clarificationRequired,
        humanReviewRequired: responseIntelligence.humanReviewRequired,
        autonomousEligible: responseIntelligence.autonomousEligible,
        channelAutoSendEnabled: responseIntelligence.channelAutoSendEnabled,
        businessRisk: responseIntelligence.businessRisk,
        safeClarificationEligible: responseIntelligence.safeClarificationEligible,
        safeDeterministicResponseEligible: responseIntelligence.safeDeterministicResponseEligible,
        safeFormDeliveryEligible: responseIntelligence.safeFormDeliveryEligible,
        nextBestMove: responseIntelligence.nextBestMove,
        formKey: responseIntelligence.formDecision?.selected ? responseIntelligence.formDecision.formKey : null,
        reasons: responseIntelligence.reasons,
      };

      const complexity = classifyCommsComplexity({ intent, priority, moderation, routing, transcript, summary, config: this.context.config });
      const draftRoute = operation === "follow_up"
        ? "commsHubFollowUp"
        : complexity.complex ? "commsHubDraftComplex" : policy.modelRoute;
      const conversationalDraft = deterministicConversationalDraft(conversationalIntelligence, { channel: conversation.channel });
      const formHandoffDraft = conversationalDraft ? null : deterministicFormHandoffDraft(responseIntelligence.formDecision);
      const catalogueDraft = conversationalDraft || formHandoffDraft ? null : verifiedBookDiscoveryDraft(smartContext, effectivePolicy);
      const brandFallbackDraft = !submissionOnlyAssessment && brandGrounding.required && draftEvidence.length === 0 && !conversationalDraft && !formHandoffDraft && !catalogueDraft
        ? { bodyText: unverifiedBrandFallback({ channel: conversation.channel }), evidenceSourceReferences: [] }
        : null;
      const draftCall = spamSuppressed
        ? {
            parsed: null,
            result: {
              content: "{}",
              providerId: "aims-spam-suppression",
              model: "deterministic-no-reply-v1",
              routeKey: draftRoute,
            },
          }
        : conversationalDraft
        ? {
            parsed: conversationalDraft,
            result: {
              content: JSON.stringify(conversationalDraft),
              providerId: "aims-conversational-intelligence",
              model: `deterministic-${conversationalIntelligence.deterministicResponseKind || "conversation"}-v1`,
              routeKey: draftRoute,
            },
          }
        : formHandoffDraft
          ? {
              parsed: formHandoffDraft,
              result: {
                content: JSON.stringify(formHandoffDraft),
                providerId: "aims-form-orchestration",
                model: "deterministic-approved-jotform-v1",
                routeKey: draftRoute,
              },
            }
        : catalogueDraft
        ? {
            parsed: catalogueDraft,
            result: {
              content: JSON.stringify(catalogueDraft),
              providerId: "aims-first-party-catalogue",
              model: "verified-book-catalogue-v1",
              routeKey: draftRoute,
            },
          }
        : brandFallbackDraft
          ? {
              parsed: brandFallbackDraft,
              result: { content: JSON.stringify(brandFallbackDraft), providerId: "aims-brand-grounding", model: "official-website-no-guess-v1", routeKey: draftRoute },
            }
          : null;
      const resolvedDraftCall = draftCall || await requestGroundedDraft(aiRequest, draftRoute, [

            policy.purpose,
            operation === "follow_up" ? "This is a scheduled follow-up. Refer only to the unresolved dependency and do not repeat the full earlier reply." : "",
            britishEnglishPromptGuidance(),
            jonathanVoicePrompt({ format: "one-to-one Comms Hub reply", includeArgumentArc: false }),
            smartGuidance,
            conversationalGuidance,
            liveContentGuidance,
            finalStrategyGuidance,
            responseGuidance,
            brandGuidance,
            jotformGuidance,
            verifiedFormGuidance,
            conductGuidance,
            `Maximum length: ${effectivePolicy.maximumCharacters} characters.`,
            "Answer the latest sender-authored request first, including direct follow-up questions even when the message begins with thanks.",
            "Prior correspondence is context, not the current request. Do not close an enquiry or repeat earlier instructions when a new question remains unanswered.",
            "Use only facts in the conversation and evidence. Do not promise unpublished content, guest slots, dates, outcomes or actions not present in the evidence.",
            "Return JSON with bodyText and evidenceSourceReferences. evidenceSourceReferences must contain the exact sourceReference values used.",
            "Do not include internal notes, confidence scores or JSON outside the object.",
          ].filter(Boolean).join("\n"), { ...common, strategy: finalStrategy, responseIntelligence, policy: effectivePolicy, summary, evidence: evidencePrompt(draftEvidence) },
             { maxTokens: 2200, temperature: 0.25 });

      const citedReferences = Array.isArray(resolvedDraftCall.parsed?.evidenceSourceReferences)
        ? [...new Set(resolvedDraftCall.parsed.evidenceSourceReferences.map((reference) => safeEvidenceReference(String(reference))).filter(Boolean))]
        : [];
      const evidenceByPromptReference = new Map();
      const ambiguousPromptReferences = new Set();
      for (const item of draftEvidence) {
        const reference = safeEvidenceReference(item.sourceReference);
        if (!reference) continue;
        if (evidenceByPromptReference.has(reference)) ambiguousPromptReferences.add(reference);
        else evidenceByPromptReference.set(reference, item);
      }
      const allowedReferences = new Set([...evidenceByPromptReference.keys()].filter((reference) => !ambiguousPromptReferences.has(reference)));
      if (citedReferences.some((reference) => !allowedReferences.has(reference))) {
        throw new CommsHubError(422, "reply_evidence_reference_invalid", "The draft cited evidence that was not returned by an approved index.", {
          failureClass: "recoverable",
          publicMessage: "The reply cited an invalid source.",
        });
      }
      const usedEvidence = citedReferences.map((reference) => evidenceByPromptReference.get(reference)).filter(Boolean);
      const validatedBodyText = spamSuppressed ? "" : validateDraft(resolvedDraftCall.parsed, draftValidationPolicy, usedEvidence.map((item) => item.id));
      const bodyText = spamSuppressed ? "" : applyBritishEnglishReplacements(normaliseCogniPalBrandIdentity(validatedBodyText, brandGrounding));
      const outputConduct = this.context.config.badLanguageBlockEnabled ? scanOutboundLanguagePolicy(bodyText) : { detected: false, reasons: [] };
      if (outputConduct.detected) {
        throw new CommsHubError(422, "ai_output_language_policy_rejected", "The AI draft failed the outbound language policy.", {
          failureClass: "recoverable",
          publicMessage: "The reply draft was blocked by the language policy.",
        });
      }
      const outputSecurity = scanModelOutputSecurity(bodyText);
      if (outputSecurity.detected) {
        throw new CommsHubError(422, "ai_output_security_rejected", "The AI draft failed security output validation.", {
          failureClass: "recoverable",
          publicMessage: "The reply draft was blocked by security validation.",
        });
      }
      const allowedOutboundUrls = [
        ...(summary.sourceLinks || []),
        ...usedEvidence.map((item) => item.sourceReference).filter((value) => /^https:\/\//i.test(String(value || ""))),
        ...((smartContext.verifiedBookCandidates || []).map((book) => book.bookUrl).filter((value) => /^https:\/\/jonathan-harris\.online\/ebooks\//i.test(String(value || "")))),
        ...((liveContent.sourceReferences || []).filter((value) => /^https:\/\//i.test(String(value || "")))),
        ...(responseIntelligence.formDecision?.selected ? [responseIntelligence.formDecision.formUrl] : []),
      ];
      const outboundUrls = validateOutboundUrls(bodyText, { allowedUrls: allowedOutboundUrls });
      if (!outboundUrls.valid) {
        throw new CommsHubError(422, "ai_output_url_unapproved", "The AI draft contained an unapproved external URL.", {
          failureClass: "recoverable",
          publicMessage: "The reply draft contained a link that was not grounded in approved evidence.",
        });
      }
      if (smartContext.memory?.linkPreference === "no_links" && extractHttpsUrls(bodyText).length > 0) {
        throw new CommsHubError(422, "ai_output_preference_violation", "The AI draft violated the visitor's explicit no-links preference.", {
          failureClass: "recoverable",
          publicMessage: "The reply draft did not respect the visitor's stated preference.",
        });
      }
      const followUpNeedsReview = operation === "follow_up" && Boolean(brandFallbackDraft || formHandoffDraft || responseIntelligence.clarificationRequired);
      const approvalPolicy = spamSuppressed ? { required: false, reasons: ["high_confidence_spam_suppressed"] } : requiresHumanApproval({
        moderation,
        priority,
        actionType: "reply",
        hasEvidence: usedEvidence.length > 0,
        policy: draftValidationPolicy,
        severityThreshold: this.context.config.aiAutoApprovalRiskThreshold,
        priorityScoreThreshold: this.context.config.aiApprovalPriorityScore,
        workflowMismatch: routing.mismatch,
        intent: intent.intent,
        securityRisk: promptInjection.detected || evidenceInjectionDetected,
        conductRisk: conduct.requiresHumanReview || conduct.automationBlocked,
        contextEscalation: Boolean(smartContext.escalation?.required || responseIntelligence.humanReviewRequired || followUpNeedsReview),
      });
      const securityReviewRequired = promptInjection.detected || evidenceInjectionDetected;
      const conductReviewRequired = conduct.requiresHumanReview || conduct.automationBlocked;
      const smartEscalationRequired = Boolean(smartContext.escalation?.required);
      const strategyReviewRequired = Boolean(finalStrategy?.humanReviewRequired);
      const queue = Object.freeze({
        key: securityReviewRequired ? "security_review" : conductReviewRequired || smartEscalationRequired || strategyReviewRequired || approvalPolicy.required ||
           routing.mismatch ? "priority_review" : spamSuppressed ? "spam_suppressed" : "standard",
        escalationRequired: !spamSuppressed && (securityReviewRequired || conductReviewRequired || smartEscalationRequired || strategyReviewRequired || approvalPolicy.required || routing.mismatch),
      });
      const draftId = spamSuppressed ? null : stableId("drf", run.id, sha256Hex(bodyText));
      const approval = !spamSuppressed && this.context.config.approvalsEnforced && approvalPolicy.required
        ? buildApprovalRequest({
            conversationId,
            targetType: "reply_draft",
            targetId: draftId,
            actionType: "send_reply",
            payload: { bodyText, evidenceIds: usedEvidence.map((item) => item.id) },
            riskLevel: moderation.riskLevel === "low" ? priority.label : moderation.riskLevel,
            metadata: { reasons: approvalPolicy.reasons, aiRunId: run.id },
          })
        : null;
      const completedAt = new Date().toISOString();
      const conversationOpen = ["open", "pending"].includes(String(conversation.status || "").toLowerCase());
      const followUp = !spamSuppressed && scheduleFollowUp && !securityReviewRequired && !conduct.automationBlocked && !smartEscalationRequired && !finalStrategy?.humanReviewRequired &&
         !responseIntelligence.humanReviewRequired && !responseIntelligence.clarificationRequired && smartContext.memory?.contactPreference !== "no_follow_up" &&
            conversationOpen && summary.followUpNeeded
        ? {
            id: stableId("fol", conversationId, summary.followUpReason || summary.nextAction || "follow-up"),
            reason: summary.followUpReason || summary.nextAction || "Unresolved conversation action",
            dueAt: new Date(Date.parse(completedAt) + summary.followUpHours * 3_600_000).toISOString(),
            idempotencyKey: `follow-up:${conversationId}:${sha256Hex(summary.followUpReason || summary.nextAction).slice(0, 20)}`,
            metadata: { sourceAiRunId: run.id },
          }
        : null;

      const allResponses = [triage.result.content, moderationCall.result.content, summaryCall.result.content, resolvedDraftCall.result.content].join("\n");
      const responseConduct = this.context.config.badLanguageBlockEnabled ? scanOutboundLanguagePolicy(allResponses) : { detected: false, reasons: [] };
      if (responseConduct.detected) {
        throw new CommsHubError(422, "ai_response_language_policy_rejected", "The AI response bundle failed the language policy.", {
          failureClass: "recoverable",
          publicMessage: "The AI response was blocked by the language policy.",
        });
      }
      const responseSecurity = scanModelOutputSecurity(allResponses);
      if (responseSecurity.detected) {
        throw new CommsHubError(422, "ai_response_security_rejected", "The AI response bundle failed security validation.", {
          failureClass: "recoverable",
          publicMessage: "The AI response was blocked by security validation.",
        });
      }
      if (this.context.config.intelligenceLedgerEnabled === true && this.context.config.intelligenceShadowEnabled === true) {
        run.metadata.shadowUnderstanding = observeUnderstanding({
          rawIntent: triage.parsed, routing, conversation: conversationalIntelligence,
          response: responseIntelligence, evidenceCount: usedEvidence.length,
        });
        if (this.context.config.intelligenceCritiqueShadowEnabled === true) {
          const { getProviderDiagnosticsForRoute } = await import("../shared/utils/ai-service.js");
          const latest = transcript.findLast((message) => message.direction === "inbound");
          run.metadata.shadowCritique = await observeDraftCritique({
            enabled: true,
            blocked: Boolean(draftCall || spamSuppressed || approvalPolicy.required || securityReviewRequired || conductReviewRequired
              || smartEscalationRequired || strategyReviewRequired || routing.mismatch),
            writerModel: resolvedDraftCall.result.model, body: bodyText, latest: latest?.body,
            evidence: evidencePrompt(usedEvidence), request: aiRequest, diagnostics: getProviderDiagnosticsForRoute,
            validateRevision: (candidate) => {
              const references = candidate.evidenceSourceReferences;
              if (references.some((reference) => typeof reference !== "string" || !citedReferences.includes(reference))) return false;
              const revisionBody = applyBritishEnglishReplacements(normaliseCogniPalBrandIdentity(validateDraft(candidate,
                draftValidationPolicy, references), brandGrounding));
              return !scanModelOutputSecurity(revisionBody).detected && !scanOutboundLanguagePolicy(revisionBody).detected
                && validateOutboundUrls(revisionBody, { allowedUrls: allowedOutboundUrls }).valid
                && !(smartContext.memory?.linkPreference === "no_links" && extractHttpsUrls(revisionBody).length > 0);
            },
          });
        }
      }
      await this.context.aiRepository.persistAnalysisBundle({
        run,
        completedAt,
        intent,
        routing,
        priority,
        queue,
        complexity,
        moderation,
        summary,
        evidence,
        draft: spamSuppressed ? null : {
          id: draftId,
          channel: conversation.channel,
          policyKey: effectivePolicy.key,
          bodyText,
          status: approval ? "pending_approval" : "draft",
          riskLevel: moderation.riskLevel === "low" ? priority.label : moderation.riskLevel,
          requiresApproval: Boolean(approval),
          evidenceIds: usedEvidence.map((item) => item.id),
          provider: resolvedDraftCall.result.providerId,
          model: resolvedDraftCall.result.model,
          metadata: {
            citedSourceReferences: citedReferences,
            evidenceRepaired: resolvedDraftCall.evidenceRepaired === true,
            approvalReasons: approvalPolicy.reasons,
            modelRoute: draftRoute,
            complexity,
            smartLayers: {
              conversationalIntelligence: {
                version: conversationalIntelligence.version,
                family: conversationalIntelligence.family,
                personalBrandLikely: conversationalIntelligence.personalBrandLikely,
                clarificationRequired: conversationalIntelligence.clarificationRequired,
                ambiguityKind: conversationalIntelligence.ambiguityKind,
                contextResolved: conversationalIntelligence.contextResolved,
              },
              liveContentMode: liveContent.mode,
              exactSourcePost: Boolean(liveContent.exactPost),
              verifiedQuizAvailable: Boolean(liveContent.quiz?.available),
              strategyObjective: finalStrategy?.objective || null,
              nextBestMove: finalStrategy?.nextBestMove || null,
              promotionPolicy: finalStrategy?.promotionPolicy || null,
              responseIntelligence: {
                answerability: responseIntelligence.answerability,
                confidenceBand: responseIntelligence.confidenceBand,
                ...(this.context.config.intelligenceShadowEnabled === true ? {
                  confidence: responseIntelligence.confidence,
                  version: responseIntelligence.version,
                  intentCode: intent?.intent,
                  ...(responseIntelligence.confidenceCandidateDecision ? {
                    confidenceCandidateDecision: responseIntelligence.confidenceCandidateDecision,
                  } : {}),
                } : {}),
                clarificationRequired: responseIntelligence.clarificationRequired,
                humanReviewRequired: responseIntelligence.humanReviewRequired,
                autonomousEligible: responseIntelligence.autonomousEligible,
                safeClarificationEligible: responseIntelligence.safeClarificationEligible,
                safeDeterministicResponseEligible: responseIntelligence.safeDeterministicResponseEligible,
                safeFormDeliveryEligible: responseIntelligence.safeFormDeliveryEligible,
                nextBestMove: responseIntelligence.nextBestMove,
              },
              formDecision: responseIntelligence.formDecision,
              formProcessing: formProcessing?.digest ? {
                formKey: formProcessing.digest.formKey,
                submissionId: formProcessing.digest.submissionId,
                attachmentReviewRequired: formProcessing.digest.attachmentReviewRequired,
                matchedFormRequestId: formProcessing.matchedFormRequestId,
              } : null,
            },
            security: {
              promptInjectionDetected: securityReviewRequired,
              transcriptPromptInjectionDetected: promptInjection.detected,
              evidencePromptInjectionDetected: evidenceInjectionDetected,
              rejectedEvidenceCount: rejectedEvidence.length,
              reasons: [...new Set([...promptInjection.reasons, ...rejectedEvidence.flatMap((item) => item.reasons || [])])].slice(0, 20),
            },
          },
        },
        approval,
        followUp,
        model: { provider: resolvedDraftCall.result.providerId, model: resolvedDraftCall.result.model, route: draftRoute, complexity },
        promptSha256: sha256Hex(JSON.stringify({ common, policy: effectivePolicy, responseIntelligence, evidence: evidencePrompt(evidence) })),
        responseSha256: sha256Hex(allResponses),
      });

      const holdReason = spamSuppressed ? null : primaryHoldReason({ intelligence: responseIntelligence, approval: Boolean(approval),
        attachmentReview: Boolean(formProcessing?.digest?.attachmentReviewRequired), enabled: this.context.config.autonomousRepliesEnabled !== false });
      if (holdReason) await this.context.operationsRepository?.recordAutonomyOutcome?.({ conversationId, channel: conversation.channel,
        outcome: 'held_for_review', reason: holdReason, ledgerEnabled: this.context.config.intelligenceLedgerEnabled === true,
        sourceRef: stableId("src", "comms-autonomy", conversationId, run.id, holdReason), intentCode: intent?.intent,
        confidenceBand: responseIntelligence.confidenceBand, policyVersion: responseIntelligence.version,
        confidenceScore: this.context.config.intelligenceShadowEnabled === true ? responseIntelligence.confidence : null });
      return {
        runId: run.id,
        conversationId,
        intent,
        routing,
        priority,
        queue,
        complexity,
        moderation,
        summary,
        evidenceCount: evidence.length,
        citedEvidenceCount: usedEvidence.length,
        responseIntelligence,
        formProcessing: formProcessing?.digest ? { formKey: formProcessing.digest.formKey, matchedRequest: Boolean(formProcessing.matchedFormRequestId) } : null,
        draft: spamSuppressed ? null : { id: draftId, status: approval ? "pending_approval" : "draft", requiresApproval: Boolean(approval) },
        suppressed: spamSuppressed,
        followUpNeedsReview,
        approvalReasons: approvalPolicy.reasons,
        approval: approval ? { id: approval.id, status: "pending" } : null,
        followUp: followUp ? { id: followUp.id, dueAt: followUp.dueAt } : null,
      };
    } catch (error) {
      const normalised = toCommsHubError(error, {
        statusCode: 502,
        code: "comms_hub_ai_failed",
        failureClass: "recoverable",
        publicMessage: "Conversation analysis failed.",
      });
      await this.context.aiRepository.failAiRun({
        id: run.id,
        status: normalised.failureClass === "permanent" ? "quarantined" : "failed",
        error: redactDiagnosticText(normalised.message),
        completedAt: new Date().toISOString(),
      }).catch(() => {});
      throw normalised;
    }
  }
}

export default CommsHubAiWorkflowService;
