import test from "node:test";
import assert from "node:assert/strict";
import { findRepeatedPodcastPassage } from "../services/script/utils/repeatedPassages.js";
import { sectionValidationFailures } from "../services/script/utils/mainChunker.js";
import { evaluatePodcastTranscriptGate } from "../services/script/utils/orchestrator.js";
import { getIntroPrompt, getMainPrompt, getOutroPromptFull, OUTRO_CLOSING_TAGLINE } from "../services/script/utils/promptTemplates.js";

const copied = "The second useful check is whether the night operator can see who changed the production record before the queue was released.";
const opening = "Picture a shift change with nobody quite sure why the queue is paused.";
const outro = "If this landed at the right moment, the daily briefing is there when you want it. The book is under eBooks. " + OUTRO_CLOSING_TAGLINE;

test("finds copied spoken material inside one paragraph and with changed paragraph boundaries", () => {
  const reflow = copied.toUpperCase().replace("NIGHT OPERATOR", "NIGHT\n\nOPERATOR").replace("RECORD BEFORE", "RECORD, BEFORE");
  const text = [opening, copied, "Separately, someone needs to own the next action.", reflow].join(" ");
  const repeat = findRepeatedPodcastPassage(text);
  assert.equal(repeat.wordCount, 21);
  assert.ok(repeat.repeatedWord > repeat.originalWord + 20);
  assert.ok(sectionValidationFailures(text, { minimumWords: 35, targetWords: 62 }, "stop").includes("repeated-passage"));
  assert.ok(sectionValidationFailures(reflow, { minimumWords: 20, targetWords: 22 }, "stop", copied).includes("repeated-passage"));
});

test("a repeat introduced in final assembly is a hard failure before delivery", () => {
  const episode = [opening, copied, "What would you do with the first report?", copied, outro].join("\n\n");
  const result = evaluatePodcastTranscriptGate(episode, { targetMinutes: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.hardFailure, true);
  assert.ok(result.defects.some((text) => text.startsWith("repeated spoken passage: 21 words")));
});

test("short callbacks and a branded sign-off used once per episode remain allowed", () => {
  const a = opening + "\n\n" + outro;
  const b = "Look at the queue again. Look at the queue again. This time the reviewer has fresh evidence.\n\n" + outro;
  assert.equal(findRepeatedPodcastPassage(a), null);
  assert.equal(findRepeatedPodcastPassage(b), null);
});

test("prompts use one real host, listener questions and dry wit without re-telling the story", () => {
  const meta = { targetMinutes: 60, date: "2026-12-18" };
  const prompt = getMainPrompt({ sessionMeta: meta, articles: [{ title: "A verified update", summary: "The change is documented." }] });
  assert.match(getIntroPrompt({ sessionMeta: meta }), /Save the answer and evidence for the main body/);
  assert.match(prompt, /Jonathan's single voice/);
  assert.match(getMainPrompt({ sessionMeta: meta, articles: [], batchIndex: 1 }), /no second opener/);
  assert.match(prompt, /the listener would genuinely ask/);
  assert.match(prompt, /No compulsory joke/);
  assert.match(prompt, /Never replay a previous setup/);
  assert.match(getOutroPromptFull({ title: "Example" }, meta), /Do not retell a story/);
});
