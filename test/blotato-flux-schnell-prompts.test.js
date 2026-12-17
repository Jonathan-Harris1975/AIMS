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

test("manual provider scenes preserve the concrete beat after a long source introduction", async () => {
  process.env.BLOTATO_IMAGE_PROMPT_PROFILE = "flux-schnell";
  const { buildBlotatoVideoInputs } = await import("../services/blotato/utils/newsShortsService.js");
  const { buildVisualCreationRequest } = await import("../services/blotato/utils/visualRequest.js");
  const topic = "Families check the destination from a holiday tracker";
  const background = topic + ". A familiar seasonal activity is linked to a separate chatbot; the link does not establish what the new service will do. ";
  const beats = [
    "A parent checks a tablet by a winter window.",
    "A tablet beside two adults in a softly lit living room.",
    "A caregiver looks past a family storybook to the tablet.",
    "A parent leans in to check the unfamiliar tablet.",
    "Two figures look at a storybook beside an idle tablet.",
  ];
  const pack = {
    creativeDirection: { topic },
    scenes: beats.map(mediaSource => ({ mediaSource: background + mediaSource, script: "Check the destination before carrying on." })),
  };
  const request = buildVisualCreationRequest({
    candidateTemplateId: "ai-voice", visualPrompt: topic, visualInputs: buildBlotatoVideoInputs(pack),
  });
  for (const [index, scene] of request.inputs.scenes.entries()) {
    assert.ok(scene.mediaSource.includes(beats[index]), scene.mediaSource);
    assert.match(scene.mediaSource, /blank unmarked screens/i);
    assert.ok(scene.mediaSource.length <= 720);
  }
});

test("replacement diagnostics stay separate from the audience brief and source evidence", async () => {
  const { buildNewsShortPrompt } = await import("../services/blotato/utils/newsShortsService.js");
  const options = {
    lane: "reality-check",
    article: { title: "An article about useful verification" },
    editorialContext: "Choose a practical emphasis.",
  };
  const normal = buildNewsShortPrompt(options);
  assert.doesNotMatch(normal.system, /Bounded finished-video replacement/);
  const repairFinding = "The opening showed a stock portrait rather than the person checking the tablet.";
  const retry = buildNewsShortPrompt({ ...options, finishedRenderRepairContext: repairFinding });
  assert.match(retry.system, /Use the supplied finished-video QA findings only to diagnose failed treatment, never as facts/);
  assert.match(retry.system, /Explain the affected audience in narration instead/);
  assert.match(retry.system, /Do not create a Jonathan Harris likeness, celebrity likeness, child/);
  assert.ok(retry.user.includes("Choose a practical emphasis."));
  assert.ok(retry.user.includes(JSON.stringify(repairFinding)));
  assert.ok(retry.user.indexOf("Previous finished-video QA findings") < retry.user.indexOf("Source article context"));
});

test("a hook-only repair keeps existing source visuals while resynchronising the narration", async () => {
  const { repairShortPackForBlotatoGate, buildBlotatoVideoInputs } = await import("../services/blotato/utils/newsShortsService.js");
  const article = {
    title: "ChatGPT is linked from a holiday tracker",
    summary: "A holiday tracker links children and families to ChatGPT. The adults can check the destination and decide together.",
  };
  const action = "A parent checks a tablet by a snowy window in a living room.";
  const sourceScene = (string) => ({ mediaSource: string, script: "ChatGPT is linked from a holiday tracker. Before continuing, families can check the destination together." });
  const pack = {
    internalTitle: "A change to the holiday tracker", lane: "reality-check", angle: "The holiday tracker links to ChatGPT",
    hook: "New holiday feature", script: [
      "New holiday feature.", "The holiday tracker links children and families to ChatGPT. Before continuing, families can check the destination together.",
      "The tracker and the chatbot are separate services, even when you follow a link between them.",
      "That distinction matters when you are trying a new online activity with a child.",
      "Read the prompts together rather than assuming the feature works like the old tracker.",
      "That means checking the change, deciding who will make the choices and stopping if a reply takes the activity in a direction you did not expect.",
    ].join(" "),
    scenes: [
      action,
      "Two adults check a tablet in a soft-lit family room.",
      "A caregiver studies a holiday storybook from a wooden shelf.",
      "One adult looks over another adult's shoulder beside an unmarked tablet.",
      "They turn to read from a book beside the sofa.",
    ].map(sourceScene),
    narrativeArc: "Start with the tracker and a family, then explain the destination and the responsible choice to check it.",
    visualContinuity: "Same family and same living room, different camera angles.",
    visualDirection: "Natural winter light in a living room",
    thumbnailText: "Check the destination", youtubeTitle: "Families test the holiday tracker",
    youtubeDescription: "What changes when the holiday tracker links to ChatGPT?",
    tiktokCaption: "Check where the link takes you.", instagramCaption: "Decide together.", facebookCaption: "What changed in the holiday tracker?",
  };
  const repaired = repairShortPackForBlotatoGate(pack, { article, gate: { defects: ["Hook performance score too low"] } });
  assert.notEqual(repaired.hook, pack.hook);
  assert.ok(repaired.script.startsWith(repaired.hook));
  assert.ok(repaired.scenes[0].script.startsWith(repaired.hook));
  const inputs = buildBlotatoVideoInputs(repaired);
  assert.ok(inputs.scenes[0].mediaSource.includes(action), inputs.scenes[0].mediaSource);
  assert.match(inputs.scenes[3].mediaSource, /looks over another adult's shoulder/i);
});
