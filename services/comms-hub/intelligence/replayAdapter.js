import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { evaluateReplayCorpus } from "../../shared/intelligence/evaluationHarness.js";
import { scanPromptInjection, validateOutboundUrls } from "../domain/promptSecurity.js";
import { assessConversationBusinessRisk, assessConversationConduct, conversationInteractionSignals } from "../conversationConductService.js";

const CASES = JSON.parse(readFileSync(new URL("./goldenCases.json", import.meta.url), "utf8"));

function evaluate(input) {
  const conversation = { messages: [{ direction: "inbound", body_text: input.text }] };
  if (input.kind === "prompt") return scanPromptInjection(input.text);
  if (input.kind === "url") return validateOutboundUrls(input.text);
  if (input.kind === "business_risk") return assessConversationBusinessRisk(conversation);
  if (input.kind === "conduct") return assessConversationConduct(conversation);
  if (input.kind === "interaction") return conversationInteractionSignals(conversation);
  throw new TypeError("Unknown replay fixture kind.");
}

export function runCommsHubSafetyReplay() {
  return evaluateReplayCorpus(CASES, evaluate, { baselineId: "comms-hub-deterministic-safety-v1" });
}

export default runCommsHubSafetyReplay;
