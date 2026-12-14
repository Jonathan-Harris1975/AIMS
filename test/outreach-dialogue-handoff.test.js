import test from "node:test";
import assert from "node:assert/strict";
import { describeOutreachInboundTurn, handleBookFeatureMailboxInbound, outreachInboundNeedsOperator } from "../services/outreach/bookFeature/inboundLifecycle.js";
import { outreachExactTurnKey, prepareOutreachOperatorReply, processAutomaticBookFeatureTurn } from "../services/outreach/services/operatorReply.js";

const now = () => new Date("2026-12-04T12:00:00Z");
const genuine = "editor@example.org";
const env = { OUTREACH_SEND_ENABLED: "true", BOOK_FEATURE_LAWFUL_BASIS_ASSESSMENT_KEY: "fixture" };
const verifiedOperator = { strategy: "delegated-hmac", role: "operator", actor: "verified-operator" };

function fixture({ mode = "pilot", workflow = "outreach_book_feature", bodyText = "Could you share a press kit?", recipient = genuine } = {}) {
  const conversation = { id: "conv", channel: "email", workflow, metadata_json: '{"opportunityId":"opp"}', contact: { primary_email: genuine },
    messages: [{ id: "pitch", direction: "outbound", provider_message_id: "<original-pitch>" },
      { id: "inbound", direction: "inbound", sender: genuine, provider_message_id: "<reply-event>", body_text: bodyText }] };
  const transport = [];
  const audits = [];
  const eventWrites = [];
  const intelligence = { decisions: [], outcomes: [] };
  const flags = { mode, version: 3, suppressed: false, changedBeforeSend: false };
  const context = {
    intelligenceLedger: { enabled: true,
      recordDecision: async (decision) => { intelligence.decisions.push(decision); return decision.decisionKey; },
      recordOutcome: async (outcome) => { intelligence.outcomes.push(outcome); } },
    repository: { getConversation: async () => conversation },
    operationsRepository: { recordAuditEvent: async (event) => {
      assert.ok(["success", "denied", "failed"].includes(event.outcome), "audit row must match the production schema");
      assert.ok(!audits.some((row) => row.id === event.id), "audit primary key must be unique");
      audits.push(event);
      if (flags.suppressDuringAudit) flags.suppressed = true;
    } },
    d1: { query: async (sql, params) => {
      if (sql.includes("FROM book_feature_configuration")) return { results: [{
        mode: flags.mode, kill_switch: 0, approval_actor: "owner", version: flags.version, test_recipients_json: "[]",
      }] };
      if (sql.includes("comms_hub_outreach_suppression")) return { results: flags.suppressed ? [{ reason: "opt_out" }] : [] };
      if (sql.includes("comms_hub_outreach_targets")) return { results: [{
        email: genuine, domain: "example.org", last_sent_at: "2026-12-02T09:00:00Z", recipient_type: "role",
      }] };
      if (sql.includes("FROM book_feature_outbox")) {
        assert.ok(params.includes("<original-pitch>"));
        assert.match(sql, /lower\(b.delivery_recipient\)=\? AND lower\(c.email\)=\?/);
        return { results: recipient === genuine ? [{ official_domain: "example.org", validation_result: "valid", eligibility_status: "eligible",
          validation_expires_at: "2026-12-07T00:00:00Z", recipient_type: "role_address", assessment_key: "fixture" }] : [] };
      }
      if (sql.includes("UPDATE outreach_inbound_events")) { eventWrites.push(params); return { meta: { changes: 1 } }; }
      assert.fail("Unexpected fixture query: " + sql);
    } },
    emailService: { send: async (message) => {
      if (flags.changedBeforeSend) flags.version += 1;
      if (!await message.beforeProviderHandoff()) throw new Error("provider handoff blocked");
      transport.push(message);
      return { providerMessageId: "<provider-accepted>" };
    } },
  };
  const checkAssessment = async ({ domain, email, assessmentKey }) => domain === "example.org" && email === genuine && assessmentKey === "fixture";
  return { conversation, context, flags, transport, audits, eventWrites, checkAssessment, intelligence };
}

test("Outreach current-turn disposition handles negation, planned publication, and ordinary compound intent", () => {
  for (const [text, category] of [
    ["We're interested. Could you send details?", "question"],
    ["We're interested, but could you revise the title?", "revision"],
    ["We are interested, but please unsubscribe me.", "opt_out"],
    ["Please remove me.", "opt_out"],
    ["I would like to opt out.", "opt_out"],
    ["Unsubscribe, thanks.", "opt_out"],
    ["Could you please remove me?", "opt_out"],
    ["No need to remove me.", "uncertain"],
    ["Please do not unsubscribe me.", "uncertain"],
    ["How do I opt out?", "question"],
    ["No placement fee applies. Could you send the synopsis?", "question"],
    ["We do not accept paid placements.", "decline"],
    ["There is no publishing fee.", "uncertain"],
    ["We haven't published the article yet.", "uncertain"],
    ["The feature is scheduled to be published next week.", "uncertain"],
    ["If the feature is live next week, we'll share a link.", "uncertain"],
    ["Our feature is now live.", "publication"],
    ["Thanks!\nOn Monday, John wrote:\n> You can unsubscribe.", "uncertain"],
  ]) assert.equal(describeOutreachInboundTurn(text).category, category, text);
  assert.equal(outreachInboundNeedsOperator(describeOutreachInboundTurn("Thanks!")), false);
  assert.equal(outreachInboundNeedsOperator(describeOutreachInboundTurn("We’re interested")), false);
  assert.equal(outreachInboundNeedsOperator(describeOutreachInboundTurn("Can you explain?")), true);
  assert.equal(outreachInboundNeedsOperator(describeOutreachInboundTurn("Thanks!"), true), true);
  assert.equal(outreachInboundNeedsOperator(describeOutreachInboundTurn("Do not contact me"), true), false);
});

test("authenticated mailbox matches a later turn to an original provider reference only for the exact recipient", async () => {
  const processed = [];
  const repository = { findOpportunityByProviderMessage: async (id) => id === "<original-pitch>" ?
    { opportunity_id: "opp", contact_id: "contact", status: "delivered", delivery_recipient: genuine } : null,
  processInboundEvent: async (event) => { processed.push(event); return { action: "operator_review" }; } };
  const later = { providerMessageId: "<latest-reply>", eventId: "<later>", sender: genuine, text: "Could you send more information?",
    referenceMessageIds: ["<original-pitch>", "<latest-reply>"] };
  const matchedScope = { establishedOpportunityId: "opp", knownOutboundProviderIds: new Set(["<original-pitch>"]) };
  assert.equal((await handleBookFeatureMailboxInbound({ ...later, ...matchedScope }, { repository })).matched, true);
  assert.equal((await handleBookFeatureMailboxInbound({ ...later, ...matchedScope, establishedOpportunityId: "another-book" }, { repository })).matched, false);
  assert.equal((await handleBookFeatureMailboxInbound({ ...later, ...matchedScope, knownOutboundProviderIds: new Set() }, { repository })).matched, false);
  assert.equal(processed[0].providerMessageId, "<original-pitch>");
  assert.equal((await handleBookFeatureMailboxInbound({ ...later, sender: "other@example.org" }, { repository })).matched, false);
  assert.equal(processed.length, 1);
});

test("pilot Book Feature auto-reply answers only the exact routine current turn and records provider acceptance", async () => {
  const { context, transport, audits, eventWrites, checkAssessment, intelligence } = fixture();
  const result = await processAutomaticBookFeatureTurn({ context, conversationId: "conv", messageId: "inbound", eventId: "<reply-event>",
    env, now, checkAssessment });
  assert.deepEqual(result, { sent: true, duplicate: false, accepted: true });
  assert.equal(transport.length, 1);
  assert.match(transport[0].bodyText, /cover image.*short synopsis.*author bio/);
  assert.equal(transport[0].idempotencyKey, outreachExactTurnKey("conv", "inbound"));
  assert.deepEqual(transport[0].recipients, [genuine]);
  assert.equal(audits[0].action, "outreach_automatic_reply_handoff");
  assert.equal(JSON.parse(eventWrites[0][0]).action, "automatic_reply_provider_accepted");
  assert.equal(intelligence.decisions[0].service, "outreach_book_feature");
  assert.equal(intelligence.decisions[0].proposedAction, "outreach_reply");
  assert.equal(intelligence.outcomes[0].eventType, "auto_sent");
});

test("the Book Feature automatic path refuses test recipients, stale turns and broader questions", async () => {
  for (const options of [{ mode: "controlled_test" }, { mode: "assessment" }, { recipient: "test@example.net" },
    { bodyText: "Can you share your press kit and promise to promote our publication?" }, { bodyText: "Could you not share a press kit?" }]) {
    const { context, transport, checkAssessment } = fixture(options);
    const result = await processAutomaticBookFeatureTurn({ context, conversationId: "conv", messageId: "inbound", eventId: "<reply-event>",
      env, now, checkAssessment });
    assert.equal(result.sent, false, JSON.stringify(options));
    assert.equal(transport.length, 0);
  }
  const { context, transport, checkAssessment, flags } = fixture();
  flags.changedBeforeSend = true;
  await assert.rejects(processAutomaticBookFeatureTurn({ context, conversationId: "conv", messageId: "inbound", eventId: "<reply-event>",
    env, now, checkAssessment }), /provider handoff blocked/);
  assert.equal(transport.length, 0);
});

test("operator path requires verified identity, exact inbound and mode; rechecks suppression for both campaigns", async () => {
  for (const workflow of ["outreach_guest_article", "outreach_book_feature"]) {
    const { context, conversation, flags, audits, checkAssessment } = fixture({ workflow });
    const options = { context, conversation, messageId: "inbound", env, now, checkAssessment, verifiedOperator };
    await assert.rejects(prepareOutreachOperatorReply({ ...options, verifiedOperator: { ...verifiedOperator, strategy: "suite" } }),
      { code: "outreach_operator_identity_required" });
    await assert.rejects(prepareOutreachOperatorReply({ ...options, messageId: "pitch" }), { code: "outreach_operator_reply_ineligible" });
    flags.mode = "controlled_test";
    await assert.rejects(prepareOutreachOperatorReply(options), { code: "outreach_operator_dispatch_disabled" });
    flags.mode = "pilot";
    const admission = await prepareOutreachOperatorReply(options);
    flags.suppressed = true;
    assert.equal(await admission.beforeProviderHandoff(), false);
    flags.suppressed = false;
    assert.equal(await admission.beforeProviderHandoff(), true);
    assert.equal(audits[0].actor, verifiedOperator.actor);
  }
});

test("a suppression arriving during the audit write still blocks handoff", async () => {
  const { context, conversation, flags, checkAssessment } = fixture();
  const admission = await prepareOutreachOperatorReply({ context, conversation, verifiedOperator, messageId: "inbound",
    env, now, checkAssessment });
  flags.suppressDuringAudit = true;
  assert.equal(await admission.beforeProviderHandoff(), false);
});

test("a definite pre-delivery failure permits a fresh audit on a safe retry of the same turn", async () => {
  const { context, audits, transport, checkAssessment } = fixture();
  const originalSend = context.emailService.send;
  let first = true;
  let firstKey;
  context.emailService.send = async (message) => {
    if (!first) {
      assert.equal(message.idempotencyKey, firstKey);
      return originalSend(message);
    }
    first = false;
    firstKey = message.idempotencyKey;
    assert.equal(await message.beforeProviderHandoff(), true);
    throw new Error("SMTP connection refused before delivery");
  };
  const options = { context, conversationId: "conv", messageId: "inbound", eventId: "<reply-event>", env, now, checkAssessment };
  await assert.rejects(processAutomaticBookFeatureTurn(options), /SMTP connection refused/);
  assert.equal(transport.length, 0);
  assert.equal((await processAutomaticBookFeatureTurn(options)).accepted, true);
  assert.equal(transport.length, 1);
  assert.equal(audits.length, 2);
  assert.notEqual(audits[0].id, audits[1].id);
  assert.ok(audits.every(({ objectId, conversationId }) => objectId === "inbound" && conversationId === "conv"));
});
