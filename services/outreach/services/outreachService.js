import { createHash } from "node:crypto";
import { serpOutreach } from "./serp-OutreachService.js";
import { extractGoodLeads, emailValidationScore } from "../utils/filters.js";
import { resolveOutreachThresholds } from "../config.js";
import { OUTREACH_QUALIFICATION_POLICY_VERSION, scoreOpportunity } from "../utils/qualification.js";
import { stableId } from "../../comms-hub/domain/ids.js";
import { warn } from "../../../logger.js";

const FREE_MAIL = new Set(["gmail.com", "googlemail.com", "hotmail.com", "outlook.com", "live.com", "icloud.com", "yahoo.com", "yahoo.co.uk", "aol.com", "proton.me", "protonmail.com"]);
const EXCLUDED_LOCAL_PARTS = /^(?:no-?reply|donotreply|do-?not-?reply|sales|support|billing|accounts|recruitment|careers?|jobs?|hr|webmaster|admin)$/i;
const ROLE_LOCAL_PARTS = /^(?:editor|editorial|content|contribute|contributors?|guestposts?|submissions?|submit|news|press|media|contact|hello|info|communications?|comms)$/i;

function domainOfEmail(email) {
  return String(email || "").trim().toLowerCase().split("@")[1] || "";
}
function cleanDomain(value) {
  return String(value || "").trim().toLowerCase().replace(/^www\./, "");
}
function qualificationParameterSetVersion(env) {
  const values = {
    allowNamed: String(env.OUTREACH_ALLOW_NAMED_BUSINESS_CONTACTS || "false").toLowerCase() === "true",
    allowCatchAll: String(env.OUTREACH_ALLOW_CATCH_ALL || "false").toLowerCase() === "true",
    thresholds: resolveOutreachThresholds(env),
    policyVersion: OUTREACH_QUALIFICATION_POLICY_VERSION,
  };
  return `outreach-qualification-${createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 24)}`;
}
/** Choose a recipient only after editorial evidence is present. */
export function bestEmail(entry, env = process.env) {
  const domain = cleanDomain(entry?.domain);
  const evidence = entry?.editorialEvidence || {};
  const allowNamed = String(env.OUTREACH_ALLOW_NAMED_BUSINESS_CONTACTS || "false").toLowerCase() === "true";
  const allowCatchAll = String(env.OUTREACH_ALLOW_CATCH_ALL || "false").toLowerCase() === "true";
  const candidates = (entry?.emails || []).map((item) => {
    const email = String(item?.email || "").trim().toLowerCase();
    const local = email.split("@")[0] || "";
    const emailDomain = domainOfEmail(email);
    const validationStatus = String(item?.validation?.status || "unknown").toLowerCase();
    const role = ROLE_LOCAL_PARTS.test(local) || String(item?.hunter?.type || "").toLowerCase() === "generic";
    const editorialLocal = /^(?:editor|editorial|content|contribute|contributors?|guestposts?|submissions?|submit)$/.test(local);
    const named = !role && Boolean(item?.hunter?.firstName || item?.hunter?.lastName);
    const editorialContact = Boolean(evidence.editorialRoute) && (
      role || /editor|content|submission|contribut|writer|media|press/i.test(
        `${item?.hunter?.position || ""} ${item?.hunter?.department || ""}`
      )
    );
    const namedEditorial = editorialContact && named;
    const eligibleEditorialContact = editorialContact && (!namedEditorial || allowNamed);
    const eligible = Boolean(email && email.includes("@") && emailDomain === domain && !FREE_MAIL.has(emailDomain)
      && !EXCLUDED_LOCAL_PARTS.test(local)
      && (validationStatus === "valid" || (allowCatchAll && ["catch-all", "catch_all"].includes(validationStatus)))
      && (eligibleEditorialContact || (allowNamed && named && editorialContact)));
    const score = (validationStatus === "valid" ? 100 : 65)
      + (editorialContact ? 20 : 0) + (editorialLocal ? 20 : 0) + (role ? 5 : 0)
      + (named ? 5 : 0) + Math.min(10, Number(item?.hunter?.confidence || 0) / 10);
    return { ...item, email, score, eligibility: { eligible, editorialContact, role, named, recipientType: role ? "role" : "named_business", validationStatus } };
  }).filter((item) => item.eligibility.eligible);
  return candidates.sort((a, b) => b.score - a.score)[0] || null;
}
export async function runKeyword(keyword, { assertLease = async () => {}, singleInboxVersion = null, discover = serpOutreach,
  intelligenceContextProvider = null, persistLeads = null, env = process.env } = {}) {
  const result = await discover(keyword);
  await assertLease();
  const collection = Array.isArray(result?.acceptedDomains) ? result.acceptedDomains : [];
  const seenDomains = new Set();
  const sourceRows = [];
  const intelligenceContext = ["true", "1"].includes(String(env.COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED || "false").toLowerCase())
    ? await (intelligenceContextProvider
      ? intelligenceContextProvider()
      : import("../../comms-hub/runtime.js").then(({ getCommsHubContext }) => getCommsHubContext())).catch((error) => {
      warn("outreach.intelligenceLedger.contextUnavailable", { code: String(error?.code || error?.name || "context_unavailable").slice(0, 80) });
      return null;
    })
    : null;
  for (const entry of collection) {
    const domain = cleanDomain(entry?.domain);
    if (!domain || seenDomains.has(domain)) continue;
    const chosen = bestEmail(entry, env);
    const qualification = chosen ? scoreOpportunity({
      keyword,
      evidence: entry.editorialEvidence,
      contact: chosen.eligibility,
      validation: chosen.validation,
      authority: entry.authority,
    }) : null;
    if (intelligenceContext?.intelligenceLedger?.enabled) {
      const qualificationPassed = qualification?.qualified === true;
      const decisionId = stableId("outdec", "qualification", keyword, domain, "outreach-qualification-v1");
      try {
        const ledgerDecisionId = await intelligenceContext.intelligenceLedger.recordDecision({
          decisionKey: decisionId,
          service: "outreach_guest_article",
          channel: "email",
          decisionKind: "qualification",
          decisionVersion: "outreach-qualification-v1",
          policyVersion: qualification?.policyVersion || "outreach-qualification-v1",
          parameterSetVersion: qualificationParameterSetVersion(env),
          intent: "outreach_qualification",
          proposedAction: qualificationPassed ? "qualify" : "hold",
          confidence: typeof qualification?.total === "number" ? qualification.total / 100 : null,
          eligible: qualificationPassed,
          featureSnapshot: {
            evidencePresent: Boolean(entry.editorialEvidence),
            qualificationPassed,
            recipientEligible: Boolean(chosen?.eligibility?.eligible),
            policyMatched: true,
          },
          gatesEvaluated: {
            evidencePresent: Boolean(entry.editorialEvidence),
            recipientEligible: Boolean(chosen?.eligibility?.eligible),
            qualificationPassed,
          },
        });
        if (ledgerDecisionId) await intelligenceContext.intelligenceLedger.recordOutcome({ decisionId: ledgerDecisionId,
          eventType: qualificationPassed ? "qualification_passed" : "qualification_rejected", sourceType: "outreach_qualification",
          sourceRef: decisionId, trustClass: "system_observed" });
      } catch (error) {
        warn("outreach.intelligenceLedger.captureFailed", { code: String(error?.code || error?.name || "ledger_error").slice(0, 80) });
      }
    }
    if (!chosen) { seenDomains.add(domain); continue; }
    sourceRows.push({
      domain,
      da: entry?.authority?.totalScore ?? 0,
      serpPosition: entry?.authority?.serpPosition ?? null,
      email: chosen.email,
      emailScore: emailValidationScore(chosen.validation),
      validation: chosen.validation || {},
      contact: chosen.hunter || null,
      contactType: chosen.eligibility.recipientType,
      sourceUrl: entry.sourceUrl || null,
      sourceTitle: entry.sourceTitle || null,
      sourceSnippet: entry.sourceSnippet || null,
      editorialSurface: Boolean(entry?.authority?.editorialSurface),
      editorialEvidence: entry.editorialEvidence,
      opportunityScore: qualification.total,
      qualification,
    });
    seenDomains.add(domain);
  }
  const good = extractGoodLeads(sourceRows, keyword, env);
  const thresholds = resolveOutreachThresholds(env);
  await assertLease();
  const saveLeads = persistLeads || (async (input) => (await import("./leadStore.js")).saveLeadBatch(input));
  const storage = good.length ? await saveLeads({ keyword, leads: good, thresholds }) : null;
  let automation = null;
  if (good.length && String(env.OUTREACH_AUTOMATION_ENABLED || "true").toLowerCase() !== "false") {
    await assertLease();
    const { getCommsHubContext } = await import("../../comms-hub/runtime.js");
    automation = await getCommsHubContext().outreachAutomationService.automateLeads(good, { keyword, assertLease, singleInboxVersion });
  }
  return {
    keyword,
    savedLeads: good.length,
    totalDomains: Array.isArray(result?.domains) ? result.domains.length : 0,
    thresholds,
    storage,
    automation,
    qualificationPolicy: "outreach-qualification-v1",
  };
}
