import test from "node:test";
import assert from "node:assert/strict";
import { buildFinishedRenderRepairContext } from "../services/blotato/utils/autoPublishService.js";
import { assessRenderedVideoQaPublication, buildRenderedVideoQaError } from "../services/blotato/utils/renderedVideoQa.js";
import { buildDailyLaneArtworkPrompt, buildZernioSemanticRepairPrompt, runZernioSocialGate } from "../services/zernio/utils/socialScheduler.js";

test("Blotato replaces the treatment using retained defects and never downgrades a hard finding", () => {
  const qa = {
    pass: false, technical: { pass: false, defects: ["Audio track missing."] },
    hardDefects: ["Captions materially disagree with speech."],
    defects: ["Opening did not illustrate the boundary comparison.", "Audio track missing."],
    recommendation: "Show the two building shadows.",
  };
  const context = buildFinishedRenderRepairContext(qa);
  assert.match(context, /not the source/);
  assert.match(context, /boundary comparison/);
  assert.match(context, /building shadows/);
  assert.equal(context.match(/Audio track missing/g).length, 1);
  assert.equal(assessRenderedVideoQaPublication(qa, { blockSoftFailures: false }).block, true);
  assert.equal(buildRenderedVideoQaError(qa).code, "blotato-rendered-quality-rejected");
});

test("Friday's existing attempts use distinct source-bound scenes without loosening artwork rules", () => {
  const post = { topic: "Workflow handoff", content: "The operator keeps the original queue when the retry response is uncertain." };
  const prompts = [1, 2, 3, 4, 5].map(operationAttempt => buildDailyLaneArtworkPrompt({ laneKey: "friday", post, operationAttempt }));
  assert.equal(new Set(prompts).size, 5);
  assert.doesNotMatch(prompts[0], /Alternate Friday composition/);
  for (const prompt of prompts.slice(1)) {
    assert.match(prompt, /original queue/);
    assert.match(prompt, /never depict servicing electronics/);
    assert.match(prompt, /No visible words/);
  }
  assert.equal(buildDailyLaneArtworkPrompt({ laneKey: "sunday", post, operationAttempt: 3 }),
    buildDailyLaneArtworkPrompt({ laneKey: "sunday", post }));
});

test("routine ebook style is advisory but topic mismatch still blocks and gets grounded repair evidence", () => {
  const gate = runZernioSocialGate({
    contentType: "zernio-ebook-conversion", laneKey: "ebook-saturday",
    post: { title: "Inventory review", topic: "Inventory review", content: "The revolution in climate modelling uses physical simulations." },
  });
  assert.ok(gate.warnings.some(message => message.includes("Generic abstraction")));
  assert.ok(gate.defects.some(message => message.includes("not clearly aligned")));
  assert.equal(gate.ok, false);
  const prompt = buildZernioSemanticRepairPrompt({ laneKey: "ebook-saturday", gate, semanticContext: {
    featuredBook: { title: "Inventory controls", summary: "Verifying stock changes before approval." },
  } });
  assert.match(prompt.user, /Verifying stock changes/);
  assert.match(prompt.system, /same specific subject phrase/);
});
