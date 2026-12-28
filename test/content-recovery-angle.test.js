import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { previousContentRecoveryContexts } from "../services/ops/operationWindowState.js";
import { buildDailyPrompt, buildEbookPostPrompt, buildQuizPrompt, recoveryAngleGuidance } from "../services/zernio/utils/prompts.js";

test("only terminal prepublication evidence permits changed editorial treatment", () => {
  const failed = (name, result, errorCode) => ({
    name, ok: false, asyncStatus: "failed", asyncJob: { job: { result, error: { code: errorCode } } },
  });
  const result = previousContentRecoveryContexts({ results: [
    failed("newsletter-generate", { ok: false, failureKind: "editorial-rejection", qa: { history: [{
      deterministicIssues: [{ code: "missing_actionable_takeaway" }, { code: "arbitrary-private-text" }],
    }] } }),
    failed("zernio-monday", {}, "zernio-daily-artwork-unavailable"),
    failed("zernio-tuesday", {}, "zernio-schedule-reconciliation-required"),
    { ...failed("zernio-wednesday", {}, "zernio-editorial-gate-rejected"), asyncStatus: "running" },
    { ...failed("zernio-thursday", {}, "zernio-editorial-gate-rejected"), nonRetryablePartialPublication: true },
    failed("zernio-ebooks", { posts: { tuesday: { scheduled: true },
      thursday: { failed: true, errorCode: "zernio-editorial-gate-rejected" } } }),
    failed("zernio-quiz", { partialFailure: true }, "zernio-quiz-artwork-structure-invalid"),
  ] });
  assert.deepEqual(result, {
    "newsletter-generate": { kind: "editorial-rejection", defectCodes: ["missing_actionable_takeaway"] },
    "zernio-monday": { kind: "editorial-rejection" }, "zernio-ebooks": { kind: "editorial-rejection" },
  });
  assert.deepEqual(previousContentRecoveryContexts({ results: [{
    name: "zernio-quiz", ok: false, asyncStatus: "failed", asyncJob: { error: { status: 422,
      message: "Quiz answer social gate blocked by 1 hard defect(s) (advisory quality score 68/86): private text" } },
  }] }), { "zernio-quiz": { kind: "editorial-rejection" } });
  assert.deepEqual(previousContentRecoveryContexts({ results: [{
    name: "newsletter-generate", ok: false, asyncStatus: "failed", error: "timeout",
  }] }), {});
  assert.deepEqual(previousContentRecoveryContexts({ results: [
    failed("zernio-ebooks", { posts: { tuesday: { failed: true, errorCode: "zernio-editorial-gate-rejected" },
      thursday: { failed: true, errorCode: "zernio-schedule-reconciliation-required" } } }),
  ] }), {});
});
test("daily, ebook and quiz recovery directions rotate without changing verified identity and constraints", () => {
  assert.equal(recoveryAngleGuidance(1, "monday"), "");
  assert.equal(recoveryAngleGuidance(9, "monday"), "");
  const variants = [2,3,4,5,6,7,8].map(a => recoveryAngleGuidance(a,"monday"));
  assert.equal(new Set(variants).size, 7);
  const dailyInput = { lane: { key: "monday", label: "Monday" }, publishDate: "2026-12-28",
    verifiedQuote: { quote: "Source fixture quote.", author: "Author" } };
  const daily = buildDailyPrompt({ ...dailyInput, operationAttempt: 2 });
  assert.match(daily.user, /Keep the exact verified quote and attribution/);
  assert.match(daily.user, /Source fixture quote/);
  assert.doesNotMatch(buildDailyPrompt(dailyInput).user, /Recovery angle/);
  const featuredBook = { title: "The Book", bookUrl: "https://example.org/book" };
  assert.match(buildEbookPostPrompt({ day: "tuesday", publishDate: "2026-12-29", featuredBook, operationAttempt: 3 }).user,
    /Keep the same featured book, day brief and verified catalogue facts/);
  assert.match(buildQuizPrompt({ questionDate: "2026-12-30", answerDate: "2026-12-31", operationAttempt: 4 }).user,
    /single coherent question and answer pair/);
});
test("partial quiz cannot generate new question or answer before reconciliation", () => {
  const scheduler = readFileSync(new URL("../services/zernio/utils/socialScheduler.js", import.meta.url), "utf8");
  const body = scheduler.slice(scheduler.indexOf("async function buildAndScheduleQuizSeriesImpl"));
  assert.ok(body.indexOf("questionSlotClaim.duplicatePrevented !== answerSlotClaim.duplicatePrevented") <
    body.indexOf("const generated = await requestStructuredZernioJson"));
  assert.match(body, /zernio-quiz-partial-pair-reconciliation-required/);
  assert.match(body, /err\.nonRetryable = true/);
});

test("interrupted recovery carries only untouched valid contexts, never uncertain or resumed work", () => {
  const context = { "newsletter-generate": { kind: "repair-service-unavailable",
    defectCodes: ["missing_actionable_takeaway", "unknown-private-code"] },
    "zernio-monday": { kind: "editorial-rejection" }, "zernio-thursday": { kind: "editorial-rejection" },
    "zernio-quiz": { kind: "editorial-rejection" }, "untrusted": { kind: "editorial-rejection" } };
  const recovered = previousContentRecoveryContexts({
    contentRecoveryContexts: context,
    currentTask: { name: "zernio-monday" },
    resumeResults: [{ name: "zernio-thursday", ok: true }],
    results: [{ name: "zernio-quiz", ok: false, error: "dispatch timeout" }],
  });
  assert.deepEqual(recovered, { "newsletter-generate": { kind: "repair-service-unavailable",
    defectCodes: ["missing_actionable_takeaway"] } });
  assert.deepEqual(previousContentRecoveryContexts({
    contentRecoveryContexts: context, results: [{ name: "newsletter-generate", ok: true }],
  })["newsletter-generate"], undefined);
});
