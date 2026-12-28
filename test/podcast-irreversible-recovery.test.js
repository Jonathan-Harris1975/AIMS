import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { confirmedPodcastRssReceipt, podcastTtsFailureOutcome } from "../services/podcast/pipelineOutcome.js";
import { assessAsyncTaskOutcome } from "../services/ops/asyncOperation.js";
import { operationTaskSucceeded, reusableOperationTaskResults } from "../services/ops/operationWindowState.js";

const sessionId = "TT-2026-12-25";
const partial = { ok: false, sessionId, partialFailure: true, retryable: false,
  rss: { ok: true, result: { ok: true, episode: { sessionId, guid: sessionId, url: "https://example.test/podcast/episode/" } } },
  rebuild: { ok: false }, issues: [{ stage: "website-rebuild" }] };

test("failed terminal exact RSS receipt is an irreversible warning, not completed publication", () => {
  assert.equal(confirmedPodcastRssReceipt(partial, sessionId), true);
  const outcome = assessAsyncTaskOutcome("/podcast/run", { ok: false, status: "failed", result: partial });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.warning, true);
  assert.equal(outcome.nonRetryablePartialPublication, true);
  const task = { name: "podcast", ok: outcome.ok, warning: outcome.warning,
    nonRetryablePartialPublication: outcome.nonRetryablePartialPublication, asyncJob: { result: partial } };
  assert.equal(operationTaskSucceeded(task), true);
  assert.deepEqual(reusableOperationTaskResults({ results: [task] }), [task]);
});
test("failed terminal unverified/mismatched GUID or prepublication problem is not acknowledged as successful", () => {
  for (const result of [
    { ...partial, rss: { ok: false } },
    { ...partial, rss: { ok: true, result: { ok: true, episode: { sessionId, guid: "wrong", url: "https://example.test" } } } },
    { ...partial, sessionId: "TT-2026-12-18" },
    { ...partial, issues: [{ stage: "artwork" }] },
  ]) {
    const outcome = assessAsyncTaskOutcome("/podcast/run", { ok: false, status: "failed", result });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.nonRetryablePartialPublication, false);
  }
});
test("direct run checks previous RSS result before readiness or startJob", () => {
  const file = readFileSync(new URL("../services/podcast/index.js", import.meta.url), "utf8");
  const begin = file.indexOf("const existingJob =");
  const hold = file.indexOf("existingJob?.result?.rss?.ok === true", begin);
  assert.ok(hold > begin && hold < file.indexOf("await getPodcastRuntimeReadiness()", begin));
  assert.ok(hold < file.indexOf('beginJob("podcast"', begin));
  assert.match(file.slice(hold), /retryable: false, reason: confirmed/);
});
test("fatal Polly and incomplete chunk classifications survive orchestration", () => {
  const orchestration = readFileSync(new URL("../services/tts/utils/orchestrator.js", import.meta.url), "utf8");
  const pipeline = readFileSync(new URL("../services/podcast/runPodcastPipeline.js", import.meta.url), "utf8");
  assert.match(orchestration, /code: err\.code \|\| null/);
  assert.match(orchestration, /retryable: err\.retryable/);
  assert.match(pipeline, /podcastTtsFailureOutcome\(tts, pipelineStage\)/);
  const fatal = podcastTtsFailureOutcome({ ok: false, code: "POLLY_ACCESS_DENIED", retryable: false });
  assert.equal(fatal.retryable, false);
  assert.equal(fatal.statusCode, 503);
  const incomplete = podcastTtsFailureOutcome({ ok: false, code: "TTS_INCOMPLETE", retryable: true });
  assert.equal(incomplete.retryable, true);
  assert.equal(podcastTtsFailureOutcome({ ok: false, code: "UNKNOWN" }), null);
  assert.match(pipeline, /summary\.partialFailure && rss\?\.ok === true/);
});
