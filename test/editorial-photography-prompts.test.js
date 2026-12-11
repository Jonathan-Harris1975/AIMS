import test from "node:test";
import assert from "node:assert/strict";
import { buildInstruction, buildShortInstruction } from "../services/artwork/utils/artwork.js";
import { buildModelAwareArtworkPrompt } from "../services/artwork/utils/artworkModelPrompt.js";
import { getPodcastFraming } from "../services/artwork/utils/artworkPromptPolicy.js";
import { getArtworkPrompt, isArtworkPromptGrounded } from "../services/script/utils/podcastHelper.js";

test("all editorial modes carry photo direction through each model's length limits", () => {
  for (const model of ["flux", "seedream", "recraft", "custom"]) {
    for (const mode of ["podcast", "blog", "social-blog", "newsletter", "social"]) {
      for (const brief of ["Analyst checks a returned sample.", "Very long lead-story detail. ".repeat(350)]) {
        const prompt = buildModelAwareArtworkPrompt({ model, mode, creativeDirection: buildInstruction(brief, mode, "TT-2026-12-18") });
        assert.match(prompt, /understated Gen X character/);
        assert.match(prompt, /available light/);
        assert.match(prompt, /natural skin tones/);
        assert.match(prompt, /no (?:visible text|letters|typography)/i);
      }
    }
    const quiz = buildModelAwareArtworkPrompt({ model, mode: "quiz", creativeDirection: "Select the correct answer." });
    assert.match(quiz, /exact supplied question and answer labels/);
    assert.doesNotMatch(quiz, /Gen X character/);
  }
});

test("consecutive episode dates get distinct framing, with a source-first brief even on fallback", () => {
  const dates = ["TT-2026-11-27", "TT-2026-12-04", "TT-2026-12-11", "TT-2026-12-18"];
  assert.equal(new Set(dates.map(getPodcastFraming)).size, dates.length);
  const brief = "An auditor checks who can approve a customer-data export.";
  const art = getArtworkPrompt(brief, dates[3]);
  assert.ok(art.indexOf(brief) < art.indexOf("Return one short"));
  assert.match(art, /different concrete consequence/);
  for (const prompt of [art, buildInstruction(art, "podcast", dates[3]), buildShortInstruction(art, "podcast", dates[3])]) {
    assert.match(prompt, /customer-data export/);
    assert.match(prompt, new RegExp(getPodcastFraming(dates[3])));
    assert.doesNotMatch(prompt, /silicon wafer|cleanroom|central and dominant|seventy per cent/);
  }
  assert.equal(isArtworkPromptGrounded("An auditor reviews customer-data exports in a cleanroom beside a silicon wafer.", brief), false);
  assert.equal(isArtworkPromptGrounded("An auditor checks a customer-data export in natural light.", brief), true);
  assert.equal(isArtworkPromptGrounded("A technician checks a silicon wafer under practical light.", "A technician checks a silicon wafer for surface defects."), true);
});
