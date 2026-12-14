import test from "node:test";
import assert from "node:assert/strict";

import { runKeyword } from "../services/outreach/services/outreachService.js";

test("Outreach qualification decisions record eligible and rejected domains without recipient data", async () => {
  const decisions = [];
  const outcomes = [];
  const intelligenceLedger = {
    enabled: true,
    async recordDecision(input) { decisions.push(input); return `decision-${decisions.length}`; },
    async recordOutcome(input) { outcomes.push(input); return true; },
  };
  const qualified = {
    domain: "editorial.example",
    editorialEvidence: {
      classification: "confirmed", editorialRoute: true, recentActivity: true, paidOnly: false,
      evidenceUrl: "https://editorial.example/contribute", supportingExcerpt: "We publish artificial intelligence and technology features.",
    },
    emails: [{ email: "editor@editorial.example", validation: { status: "valid" }, hunter: { type: "generic" } }],
    authority: { openPageRank: 3, totalScore: 28, serpPosition: 1 },
    sourceUrl: "https://editorial.example/contribute",
  };
  const rejected = {
    domain: "personal-mail.example",
    editorialEvidence: { classification: "strong_probable", editorialRoute: false, recentActivity: false },
    emails: [{ email: "writer@gmail.com", validation: { status: "valid" }, hunter: { firstName: "Test" } }],
    authority: { openPageRank: 1, totalScore: 5, serpPosition: 18 },
  };
  const result = await runKeyword("artificial intelligence", {
    discover: async () => ({ acceptedDomains: [qualified, rejected], domains: [qualified, rejected] }),
    intelligenceContextProvider: async () => ({ intelligenceLedger }),
    persistLeads: async () => ({ stored: true }),
    env: { COMMS_HUB_INTELLIGENCE_LEDGER_ENABLED: "true", OUTREACH_AUTOMATION_ENABLED: "false" },
  });

  assert.equal(result.savedLeads, 1);
  assert.equal(decisions.length, 2);
  assert.deepEqual(decisions.map((item) => item.eligible), [true, false]);
  assert.deepEqual(decisions.map((item) => item.proposedAction), ["qualify", "hold"]);
  assert.deepEqual(outcomes.map((item) => item.eventType), ["qualification_passed", "qualification_rejected"]);
  assert.ok(decisions.every((item) => item.contactId === undefined && item.conversationId === undefined));
  assert.doesNotMatch(JSON.stringify(decisions), /editor@editorial\.example|writer@gmail\.com|supportingExcerpt|publish artificial/);
  assert.ok(decisions.every((item) => /^outdec_[a-z0-9]+$/i.test(item.decisionKey)));
});
