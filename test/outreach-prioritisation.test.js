import test from "node:test";
import assert from "node:assert/strict";
import { sortEditorialOpportunities } from "../services/outreach/services/serp-OutreachService.js";

test("editorial relevance outranks authority when prioritising verified opportunities", () => {
  const largeButWeakFit = { domain: "large.example", editorialRelevanceScore: 15,
    editorialEvidence: { classification: "confirmed", recentActivity: true }, emails: [{}, {}],
    authority: { tier: "A", totalScore: 90 } };
  const smallStrongFit = { domain: "niche.example", editorialRelevanceScore: 25,
    editorialEvidence: { classification: "confirmed", recentActivity: true }, emails: [{}],
    authority: { tier: "C", totalScore: 10 } };
  assert.deepEqual(sortEditorialOpportunities([largeButWeakFit, smallStrongFit]).map((row) => row.domain),
    ["niche.example", "large.example"]);
});

test("legacy authority tiers and vendor scores cannot influence otherwise tied candidates", () => {
  const a = { domain: "a.example", editorialRelevanceScore: 25, editorialEvidence: { classification: "confirmed" },
    emails: [{}], authority: { tier: "A", totalScore: 200, openPageRank: 10 } };
  const b = { ...a, domain: "b.example", authority: { tier: "D", totalScore: 0 } };
  assert.deepEqual(sortEditorialOpportunities([b, a]).map(row => row.domain), ["b.example", "a.example"]);
});
