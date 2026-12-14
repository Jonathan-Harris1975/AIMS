import { stableId } from "../domain/ids.js";
import { safeErrorLog } from "../domain/redaction.js";
import { log } from "../../../logger.js";

function object(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

export async function captureOperatorUiReply(context, { conversationId, channel, idempotencyKey, sourceDraftId = "",
  bodyText = "", reasonCategory = "unspecified", providerMessageId = "", occurredAt = null } = {}) {
  const ledger = context?.intelligenceLedger;
  if (!ledger?.enabled || !conversationId || !idempotencyKey) return null;
  try {
    let sourceDecisionId = null;
    let sourceDraftPresent = false;
    if (sourceDraftId && context.aiRepository?.getDraft) {
      const draft = await context.aiRepository.getDraft(sourceDraftId);
      if (draft?.conversation_id === conversationId && String(draft.body_text || "") !== String(bodyText || "")) {
        const metadata = draft.metadata || object(draft.metadata_json);
        sourceDecisionId = metadata?.smartLayers?.intelligenceDecisionId || null;
        sourceDraftPresent = Boolean(sourceDecisionId);
      }
    }
    return await ledger.recordOperatorReply({
      decisionKey: stableId("ind", "operator-ui-reply", conversationId, channel, idempotencyKey),
      conversationId,
      channel,
      sourceRef: providerMessageId || idempotencyKey,
      sourceDecisionId,
      sourceDraftPresent,
      reasonCategory,
      occurredAt,
    });
  } catch (error) {
    log.warn("commsHub.intelligenceLedger.operatorReplyCaptureFailed", {
      channel: String(channel || "unknown").slice(0, 40),
      error: safeErrorLog(error),
    });
    return null;
  }
}
