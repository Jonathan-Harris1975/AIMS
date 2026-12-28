import test from "node:test";
import assert from "node:assert/strict";
import { withTaskRepairBudget, claimRepairAction, currentTaskRepairBudget } from "../services/shared/utils/taskRepairBudget.js";
import { runReviewCouncilGate } from "../services/content-quality/reviewCouncil.js";
import { applyNewsletterEdits } from "../services/newsletter/engine/targetedRepair.js";

test("nested gates share one allowance and exhausted quality remains blocked", async () => {
  await withTaskRepairBudget(async () => {
    const repair = async (artifact) => ({ text: `${artifact.text}!` });
    const first = await runReviewCouncilGate({ councilKey: "quiz-logic", artifact: { text: "first" },
      gate: { ok: false, score: 0, defects: ["missing source"] }, repairArtifact: repair,
      validate: () => ({ ok: false, score: 0, defects: ["missing source"] }), logger() {} });
    assert.equal(first.reviewCouncil.attemptsUsed, 2);
    const second = await withTaskRepairBudget(() => runReviewCouncilGate({ councilKey: "quiz-logic", artifact: { text: "second" },
      gate: { ok: false, score: 84, threshold: 85, defects: ["minor polish"] },
      repairArtifact() { throw new Error("must not call a depleted repair"); }, logger() {} }));
    assert.equal(second.ok, false);
    assert.equal(second.reviewCouncil.budgetExhausted, true);
    assert.equal(second.reviewCouncil.attemptsUsed, 0);
  }, { repairs: 2, recoveries: 1 });
});

test("concurrent tasks have separate recovery budgets; failure cannot refill them", async () => {
  await Promise.all([1, 2].map(() => withTaskRepairBudget(async () => {
    claimRepairAction("recoveries");
    await Promise.resolve();
    assert.throws(() => claimRepairAction("recoveries"), { code: "AI_TASK_REPAIR_BUDGET_EXHAUSTED" });
    assert.equal(currentTaskRepairBudget().snapshot().used.recoveries, 1);
  }, { repairs: 1, recoveries: 1 })));
  assert.equal(currentTaskRepairBudget(), undefined);
});

test("newsletter repairs preserve untouched copy and immutable source fields", () => {
  const draft = { subject: "Original", heroImageUrl: "image", bigThree: [
    { title: "Source", sourceId: "S0", link: "https://source.example", whatHappened: "Before", whyItMatters: "Keep" },
  ] };
  const repaired = applyNewsletterEdits(draft, [{ path: "bigThree.0.whatHappened", value: "After" }]);
  assert.equal(repaired.bigThree[0].whatHappened, "After");
  assert.equal(repaired.bigThree[0].whyItMatters, "Keep");
  assert.equal(repaired.bigThree[0].link, draft.bigThree[0].link);
  assert.equal(repaired.subject, "Original");
  assert.equal(draft.bigThree[0].whatHappened, "Before");
  for (const path of ["bigThree.0.link", "bigThree.0.sourceId", "bigThree.0.title", "__proto__.polluted"]) {
    assert.throws(() => applyNewsletterEdits(draft, [{ path, value: "invalid" }]));
  }
});

test("newsletter repair transport can fail over even when the parent recovery allowance is depleted", async () => {
  const values = { OPENROUTER_API_KEY: "test-key", AI_MODEL_FAST: "test/luna",
    OPENROUTER_GOOGLE_2_5_flashlite: "test/flash-lite", NEWSLETTER_MODEL_EDITORIAL: "test/terra" };
  const prior = Object.fromEntries([...Object.keys(values), "AI_MODEL_STANDARD", "AI_MODEL_FALLBACK"].map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  delete process.env.AI_MODEL_STANDARD;
  delete process.env.AI_MODEL_FALLBACK;
  const oldFetch = globalThis.fetch;
  const models = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    models.push(body.model);
    assert.ok(body.messages[0].content.includes('{"edits":[{"path":"subject","value":"repaired text"}]}'));
    const content = body.model !== "test/terra"
      ? JSON.stringify({ changes: [] })
      : JSON.stringify({ edits: [{ path: "subject", value: "Supported subject" }] });
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  try {
    const { repairNewsletterDraft } = await import(`../services/newsletter/engine/targetedRepair.js?repair-failover=${Date.now()}`);
    const result = await withTaskRepairBudget(() => repairNewsletterDraft({
      newsletter: { subject: "Old subject", bigThree: [], onRadar: [] },
      lead: { title: "Evidence", link: "https://example.test", summary: "A cited event" },
      stories: [], profile: { edition: "daily", brandVoice: "Clear" }, sessionId: "repair-contract-test",
      repairContext: ["Sharpen the subject"],
    }), { repairs: 1, recoveries: 0 });
    assert.equal(result.subject, "Supported subject");
    assert.deepEqual(models, ["test/luna", "test/luna", "test/flash-lite", "test/flash-lite", "test/terra"]);
  } finally {
    globalThis.fetch = oldFetch;
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("passing council seats are reused only with identical evidence and model policy", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.AI_MODEL_FAST = "test/luna";
  process.env.AI_MODEL_HIGH_QUALITY = "test/sonnet";
  process.env.AI_MODEL_AUDIT = "test/sol";
  const oldFetch = globalThis.fetch;
  const calls = [];
  let score = 95;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.model);
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({
      score, blocking: false, verdict: score >= 85 ? "pass" : "revise", issues: [], strengths: [], priorityFixes: [],
    }) } }] }) };
  };
  try {
    const { runNewsletterEditorialCouncil } = await import("../services/newsletter/engine/editorialCouncil.js");
    const input = { profile: { displayName: "Test", brandVoice: "Clear" }, newsletter: {
      subject: "Unique cache test", bigThree: [], onRadar: [],
    }, lead: { title: "Evidence", link: "https://example.test/source", summary: "Original source" }, stories: [], sessionId: "cache-test" };
    assert.equal((await runNewsletterEditorialCouncil(input)).ok, true);
    const firstCount = calls.length;
    assert.equal(firstCount, 14);
    const reused = await runNewsletterEditorialCouncil(input);
    assert.equal(reused.ok, true);
    assert.equal(calls.length, firstCount);
    assert.ok(reused.reviews.every(review => review.reviewReused));
    input.lead.summary = "Changed source evidence";
    await runNewsletterEditorialCouncil(input);
    assert.ok(calls.length > firstCount, "source-dependent reviewers must rerun");
    const afterEvidence = calls.length;
    process.env.AI_MODEL_HIGH_QUALITY = "test/sonnet-changed";
    await runNewsletterEditorialCouncil(input);
    assert.ok(calls.length > afterEvidence, "changed model policy invalidates reuse");
    input.newsletter.subject = "Failing cache test";
    score = 50;
    assert.equal((await runNewsletterEditorialCouncil(input)).ok, false);
    const failingCount = calls.length;
    assert.equal((await runNewsletterEditorialCouncil(input)).ok, false);
    assert.equal(calls.length - failingCount, 14, "failed reviews are never cached as approvals");
  } finally { globalThis.fetch = oldFetch; }
});

test("all fourteen council seats recover schema routing errors independently of the draft budget", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.AI_MODEL_FAST = "test/luna";
  process.env.AI_MODEL_HIGH_QUALITY = "test/sonnet";
  process.env.AI_MODEL_AUDIT = "test/sol";
  const oldFetch = globalThis.fetch;
  let compatibilityErrors = 0;
  let completed = 0;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    if (Object.hasOwn(body, "temperature")) {
      compatibilityErrors += 1;
      return { ok: false, status: 404, text: async () => "No endpoints found that can handle requested parameters" };
    }
    assert.deepEqual(body.reasoning, { effort: "none", exclude: true });
    completed += 1;
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({
      score: 95, blocking: false, verdict: "pass", issues: [], strengths: [], priorityFixes: [],
    }) } }] }) };
  };
  try {
    const { runNewsletterEditorialCouncil } = await import("../services/newsletter/engine/editorialCouncil.js");
    await withTaskRepairBudget(async () => {
      claimRepairAction("recoveries");
      const result = await runNewsletterEditorialCouncil({ profile: { displayName: "Isolated recovery", brandVoice: "Clear" },
        newsletter: { subject: "Independent transport allowances", bigThree: [], onRadar: [] },
        lead: { title: "Evidence", link: "https://example.test/independent", summary: "Source evidence" },
        stories: [], sessionId: "independent-recovery" });
      assert.equal(result.ok, true);
      assert.equal(result.attendance.complete, true);
      assert.equal(currentTaskRepairBudget().snapshot().used.recoveries, 1);
    }, { repairs: 0, recoveries: 1 });
    assert.equal(completed, 14);
    assert.equal(compatibilityErrors, 14);
  } finally { globalThis.fetch = oldFetch; }
});

test("a malformed council seat fails over to another configured model instead of repeating unusable JSON", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.AI_MODEL_FAST = "test/luna";
  process.env.AI_MODEL_HIGH_QUALITY = "test/sonnet";
  process.env.AI_MODEL_AUDIT = "test/sol";
  const oldFetch = globalThis.fetch;
  const factCheckModels = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const factCheck = body.messages[0].content.includes("seat 2,");
    if (factCheck) factCheckModels.push(body.model);
    const content = factCheck && body.model === "test/sonnet" ? '{"score":95,"issues":[' : JSON.stringify({
      score: 95, blocking: false, verdict: "pass", issues: [], strengths: [], priorityFixes: [],
    });
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  try {
    const { runNewsletterEditorialCouncil } = await import("../services/newsletter/engine/editorialCouncil.js");
    const result = await runNewsletterEditorialCouncil({ profile: { displayName: "Failover test", brandVoice: "Clear" },
      newsletter: { subject: "Malformed primary seat transport", bigThree: [], onRadar: [] },
      lead: { title: "Evidence", link: "https://example.test/failover", summary: "Original source evidence" }, stories: [], sessionId: "council-failover" });
    assert.equal(result.ok, true);
    assert.equal(result.attendance.complete, true);
    assert.deepEqual(factCheckModels, ["test/sonnet", "test/sol"]);
  } finally { globalThis.fetch = oldFetch; }
});

test("Reality Check can repair a mismatched citation only from supplied canonical sources", () => {
  const draft = { realityCheck: { sourceId: "S9", sourceTitle: "Microservices", link: "https://example.test/microservices",
    claim: "Context matters", assessment: "Evidence from the context article" } };
  const sources = [{ sourceId: "S1", title: "Context engineering", link: "https://example.test/context" }];
  const result = applyNewsletterEdits(draft, [{ path: "realityCheck.sourceId", value: "S1" }], sources);
  assert.deepEqual(result.realityCheck, { ...draft.realityCheck, sourceId: "S1", sourceTitle: sources[0].title, link: sources[0].link });
  assert.equal(draft.realityCheck.sourceId, "S9");
  for (const value of ["S99", "https://attacker.test", "__proto__"]) {
    assert.throws(() => applyNewsletterEdits(draft, [{ path: "realityCheck.sourceId", value }], sources));
  }
  for (const path of ["realityCheck.link", "realityCheck.sourceTitle"]) {
    assert.throws(() => applyNewsletterEdits(draft, [{ path, value: "Invented" }], sources));
  }
});

test("targeted repair supplies composer source IDs and validates citation selection before accepting a response", async () => {
  const oldFetch = globalThis.fetch;
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.AI_MODEL_FAST = "test/luna";
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const input = JSON.parse(body.messages[1].content);
    assert.deepEqual(input.sources.map(source => source.sourceId), ["S0", "S1"]);
    assert.ok(input.allowedPaths.includes("realityCheck.sourceId"));
    calls++;
    // Invalid citations must follow bounded provider recovery, not enter a draft.
    const content = JSON.stringify({ edits: [{ path: "realityCheck.sourceId", value: calls === 1 ? "S99" : "S1" }] });
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  try {
    const { repairNewsletterDraft } = await import("../services/newsletter/engine/targetedRepair.js");
    const result = await repairNewsletterDraft({ newsletter: { realityCheck: { sourceId: "S0", claim: "Context", assessment: "Context evidence" } },
      lead: { title: "Lead", link: "https://example.test/lead" },
      stories: [{ title: "Context", link: "https://example.test/context" }],
      profile: { edition: "daily" }, sessionId: "citation-repair", repairContext: ["Correct Reality Check attribution"] });
    assert.ok(calls >= 2);
    assert.equal(result.realityCheck.sourceId, "S1");
    assert.equal(result.realityCheck.sourceTitle, "Context");
    assert.equal(result.realityCheck.link, "https://example.test/context");
  } finally { globalThis.fetch = oldFetch; }
});

test("chair retries malformed structured output with a larger completion allowance", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.AI_MODEL_FAST = "test/luna";
  process.env.AI_MODEL_HIGH_QUALITY = "test/sonnet";
  process.env.AI_MODEL_AUDIT = "test/sol";
  const oldFetch = globalThis.fetch;
  const chairTokens = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const chair = body.messages[0].content.includes("Review every specialist report before deciding");
    if (chair) chairTokens.push(body.max_completion_tokens);
    const content = chair && body.max_completion_tokens < 3200
      ? JSON.stringify({ score: 90, verdict: "pass", blocking: false, issues: [] })
      : JSON.stringify({ score: 95, verdict: "pass", blocking: false, issues: [], strengths: [], priorityFixes: [] });
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  try {
    const { runNewsletterEditorialCouncil } = await import("../services/newsletter/engine/editorialCouncil.js");
    const result = await runNewsletterEditorialCouncil({ profile: { displayName: "Chair recovery test", brandVoice: "Clear" },
      newsletter: { subject: "Chair structured output recovery", bigThree: [], onRadar: [] },
      lead: { title: "Evidence", link: "https://example.test/chair-retry", summary: "Source evidence" }, stories: [], sessionId: "chair-retry" });
    assert.equal(result.ok, true);
    assert.equal(result.attendance.complete, true);
    assert.ok(chairTokens.some((tokens) => tokens < 3200));
    assert.ok(chairTokens.some((tokens) => tokens >= 3200));
  } finally { globalThis.fetch = oldFetch; }
});
