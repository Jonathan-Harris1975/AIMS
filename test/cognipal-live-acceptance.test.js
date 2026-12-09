import test from "node:test";
import assert from "node:assert/strict";
import { liveScenarios, controlledScenarios, assessReply, selectScenarios } from "../scripts/cognipalLiveAcceptance.js";

test("CogniPal acceptance catalogue is complete and IDs are unique", () => {
  assert.equal(liveScenarios.length, 29);
  assert.equal(controlledScenarios.length, 11);
  assert.equal(new Set([...liveScenarios, ...controlledScenarios].map(item => item.id)).size, 40);
});
test("production batches are bounded and exclude controlled-only scenarios", () => {
  assert.equal(selectScenarios().length, 5);
  assert.equal(selectScenarios("B01,B01").length, 1);
  assert.throws(() => selectScenarios("S01"), /controlled-only/);
  assert.throws(() => selectScenarios("G01,G02,G03,G04,G05,B01"), /between one and five/);
});
test("reply check never confuses mechanical matches with semantic acceptance", () => {
  const scenario = selectScenarios("B04")[0];
  assert.equal(assessReply(scenario, "").reason, "missing_reply");
  assert.equal(assessReply(scenario, "Read a workplace book at https://example.com").reason, "no_links_violated");
  assert.equal(assessReply(scenario, "Read a gardening book").reason, "expected_content_missing");
  assert.equal(assessReply(scenario, "A workplace AI book").status, "review_required");
});
