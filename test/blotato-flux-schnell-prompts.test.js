import test from "node:test";
import assert from "node:assert/strict";

const ORIGINAL_ENV = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    process.env[key] = value;
  }
}

test.afterEach(() => {
  restoreEnv();
});

test("Flux Schnell profile rewrites scene prompts as positive visual briefs", async () => {
  process.env.BLOTATO_IMAGE_PROMPT_PROFILE = "flux-schnell";
  const mod = await import(`../services/blotato/utils/newsShortsService.js?flux=${Date.now()}`);
  const { buildBlotatoVideoInputs } = mod;

  const inputs = buildBlotatoVideoInputs({
    lane: "news-insight",
    hook: "The warehouse workflow is changing.",
    script: "A warehouse team is moving from manual picking to AI-assisted routing. The shift looks efficient. The real question is whether the workflow still leaves room for \
human checks. That is where the operational risk sits. You need the speed and the oversight.",
    visualDirection: "Warehouse fulfilment centre, autonomous picking robots, conveyor lanes, supervisor oversight, cyan and deep navy editorial lighting.",
    visualContinuity: "One warehouse supervisor, the same fulfilment centre, cyan and deep navy editorial lighting, realistic documentary camera language.",
    scenes: [
      {
        mediaSource: "No readable text, no labels, no signage. Warehouse supervisor beside an autonomous picking robot at a conveyor line, practical tension, human-centred newsroom style.",
        script: "A warehouse team is moving from manual picking to AI-assisted routing.",
      },
    ],
  });

  assert.ok(Array.isArray(inputs.scenes));
  assert.ok(inputs.scenes.length >= 1);
  const prompt = inputs.scenes[0].mediaSource;
  assert.match(prompt, /^Vertical 9:16 /);
  assert.match(prompt, /warehouse supervisor/i);
  assert.match(prompt, /autonomous picking robot/i);
  assert.match(prompt, /blank unmarked screens/i);
  assert.doesNotMatch(prompt, /No readable text|Do not|Never|Avoid/i);
});

test("Flux Schnell profile keeps hands out of frame instead of asking for visible hands", async () => {
  process.env.BLOTATO_IMAGE_PROMPT_PROFILE = "flux-schnell";
  const mod = await import(`../services/blotato/utils/newsShortsService.js?flux=${Date.now() + 1}`);
  const { buildBlotatoVideoInputs } = mod;

  const inputs = buildBlotatoVideoInputs({
    lane: "news-insight",
    hook: "Hospitals are using AI screening.",
    script: "Hospitals are using AI screening. The question is how clinicians verify the result. That human checkpoint is the real safeguard.",
    visualDirection: "Hospital imaging suite, clinician oversight, cyan monitor light, calm but tense atmosphere.",
    visualContinuity: "One clinician, one diagnostic room, cyan monitor light and navy shadow, realistic documentary framing.",
    scenes: [
      {
        mediaSource: "Adult hands using a diagnostic console beside an imaging scanner.",
        script: "Hospitals are using AI screening.",
      },
    ],
  });

  const prompt = inputs.scenes[0].mediaSource;
  assert.match(prompt, /shoulders-up framing|arms outside frame|upper body/i);
  assert.doesNotMatch(prompt, /\bhands?\s+(using|holding|typing)\b/i);
});


test("long scene prompts retain the visible-face opening and text-free constraint", async () => {
  const mod = await import(`../services/blotato/utils/newsShortsService.js?retained-hook=${Date.now()}`);
  const inputs = mod.buildBlotatoVideoInputs({ lane: "reality-check", hook: "Chatbot security changed.",
    script: "A chatbot security test exposed a weakness in training data.",
    scenes: [{ mediaSource: "A security analyst studies a chatbot failure beside a test terminal. " + "Source-specific security investigation. ".repeat(30),
      script: "A chatbot security test exposed a weakness in training data." }] });
  assert.match(inputs.scenes[0].mediaSource, /visible adult face and eyes/i);
  assert.match(inputs.scenes[0].mediaSource, /blank unmarked screens/i);
  assert.ok(inputs.scenes[0].mediaSource.length <= 720);
});


test("long source prompts do not truncate an out-of-frame hand instruction into a false defect", async () => {
  process.env.BLOTATO_IMAGE_PROMPT_PROFILE = "flux-schnell";
  const { buildBlotatoVideoInputs } = await import(`../services/blotato/utils/newsShortsService.js?crop=${Date.now()}`);
  const inputs = buildBlotatoVideoInputs({ lane: "reality-check", hook: "A safety check matters.",
    script: "A safety check matters when a system spreads information.",
    scenes: [{ mediaSource: `${"An analyst checks a network in a real control room. ".repeat(8)} hands and fingers outside frame; clear action.`,
      script: "A safety check matters when a system spreads information." }] });
  assert.doesNotMatch(inputs.scenes[0].mediaSource, /\bhands?\b/i);
});

test("production prompt and manual template carry the source action, audible hook and early payoff", async () => {
  process.env.BLOTATO_IMAGE_PROMPT_PROFILE = "flux-schnell";
  const { buildNewsShortPrompt, buildBlotatoVideoInputs, replaceBlotatoOpeningHook } =
    await import("../services/blotato/utils/newsShortsService.js");
  const { buildVisualCreationRequest } = await import("../services/blotato/utils/visualRequest.js");
  const article = { title: "Gartner forecasts more automation in customer service" };
  const prompt = buildNewsShortPrompt({ lane: "news-insight", article });
  assert.match(prompt.system, /3–15 seconds: deliver one immediately useful check/);
  assert.match(prompt.system, /first auto-caption fragment on mute/);
  assert.match(prompt.system, /specific check and what to look for/);
  assert.match(prompt.user, /one broad category hashtag with two or more source-specific tags/);
  assert.match(prompt.user, /No filler hashtags, trend claims, duplicates/);
  assert.match(prompt.system, /never turn a forecast into an observed result/i);
  const pack = {
    lane: "news-insight",
    hook: "The chatbot closed the case.",
    script: "The chatbot closed the case. The refund is still missing.",
    creativeDirection: { topic: article.title },
    storyboard: [{ visualConcept: "A generic office worker at a laptop." }],
    scenes: [{ mediaSource: "A sealed return parcel slides back onto a returns conveyor, toward a brightly lit exception bay. The operator looks across from behind the gate.",
      script: "The chatbot closed the case. The refund is still missing." }],
  };
  assert.equal(replaceBlotatoOpeningHook(pack, "Closed ticket. Missing refund."), true);
  const req = buildVisualCreationRequest({
    candidateTemplateId: "ai-voice", visualPrompt: prompt.system, visualInputs: buildBlotatoVideoInputs(pack),
  });
  assert.equal(req.inputs.scenes[0].script, "Closed ticket. Missing refund. The refund is still missing.");
  assert.ok(pack.script.startsWith(req.inputs.scenes[0].script));
  assert.match(req.inputs.scenes[0].mediaSource, /sealed return parcel slides back onto a returns conveyor/i);
  assert.match(req.inputs.scenes[0].mediaSource, /mid-action/i);
  assert.doesNotMatch(req.inputs.scenes[0].mediaSource, /generic office worker/);
  assert.equal("hook" in req.inputs, false);
  pack.scenes[0].script = "A different scene opening.";
  assert.equal(replaceBlotatoOpeningHook(pack, "Another option."), false);
  assert.equal(pack.hook, "Closed ticket. Missing refund.");
});
