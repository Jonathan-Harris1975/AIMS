import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildDailyLaneArtworkPrompt } from "../services/zernio/utils/socialScheduler.js";
import { buildInstruction } from "../services/artwork/utils/artwork.js";
import { buildModelAwareArtworkPrompt } from "../services/artwork/utils/artworkModelPrompt.js";

const post = {
  topic: "AI mismatch detection in bank onboarding",
  content: "A bank onboarding reviewer checks the exception flagged by AI-assisted extraction before approving the case. " +
    "More source context for the artwork. ".repeat(30),
};

test("Thursday production recoveries carry the existing bounded operation attempt", async () => {
  const ops = await readFile(new URL("../services/ops/index.js", import.meta.url), "utf8");
  assert.match(ops, /if \(name === "zernio-thursday" \|\| name === "zernio-friday"\) \{\s+payload\.operationAttempt = Math\.min\(8, Math\.max\(1, Number\(job\?\.attempt \|\| 1\)\)\);/);
});

test("Thursday first brief and four existing recoveries target the artwork failure without changing the case", () => {
  const prompts = [1, 2, 3, 4, 5].map(operationAttempt =>
    buildDailyLaneArtworkPrompt({ laneKey: "thursday", post, operationAttempt }));
  assert.equal(new Set(prompts).size, 5);
  assert.doesNotMatch(prompts[0], /Alternate Thursday composition/);
  for (const prompt of prompts) {
    assert.match(prompt.slice(0, 700), /AI mismatch detection in bank onboarding/);
    assert.match(prompt, /specific visible decision or result/);
    assert.match(prompt, /only a defocused, textless state cue/);
    assert.match(prompt, /Do not invent equipment, steps, results or software capabilities/);
    assert.match(prompt, /exception flagged by AI-assisted extraction/);
    assert.match(prompt, /No visible words/);
    assert.doesNotMatch(prompt, /comparison composition is allowed/);
  }
  for (const prompt of prompts.slice(1)) {
    assert.match(prompt.slice(0, 400), /Alternate Thursday composition/);
    assert.match(prompt, /only to actions and outcomes supported by this post/);
  }
  for (const model of ["meta/muse-image", "black-forest-labs/flux-3-image-klein"]) {
    const instruction = buildModelAwareArtworkPrompt({
      model, mode: "social", creativeDirection: buildInstruction(prompts[1], "social", "2026-12-17"),
    });
    assert.match(instruction, /Alternate Thursday composition/);
    assert.match(instruction, /AI mismatch detection in bank onboarding/);
    assert.match(instruction, /defocused, textless state cue/);
    assert.match(instruction, /ABSOLUTE ZERO TYPOGRAPHY/);
  }
});
