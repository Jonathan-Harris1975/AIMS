import test from "node:test";
import assert from "node:assert/strict";
import { assertApprovedBlotatoTheme, buildCreativeBrief, buildHookCandidates, buildStoryboard, selectBlotatoTheme } from "../services/blotato/utils/creativeDirection.js";
import { chooseImageModel, imageQualityScore, resolveImageProviderPlan, validateImageGovernance } from "../services/blotato/utils/imageQualityGovernance.js";

test("theme selection uses subject and only approved Blotato themes", () => {
  assert.equal(selectBlotatoTheme({ topic: "AI inference infrastructure costs" }).theme, "futuristic");
  assert.equal(selectBlotatoTheme({ topic: "AI workplace productivity" }).theme, "modern");
  assert.throws(() => assertApprovedBlotatoTheme("neon"), /Unsupported Blotato visual theme/);
});

test("creative brief and storyboard are topic-specific and safe-zone aware", () => {
  const brief = buildCreativeBrief({ topic: "AI inference costs", angle: "Compute economics", audience: "operators" });
  assert.equal(brief.theme, "futuristic");
  const storyboard = buildStoryboard({
    hook: "The cost is hidden in the infrastructure.",
    scenes: [{
      script: "The cost is hidden.",
      mediaSource: "Inference servers under load",
    }],
    creativeBrief: brief,
  });
  assert.equal(storyboard[0].theme, "futuristic");
  assert.match(storyboard[0].imagePrompt, /Inference servers/);
});

test("hooks are bounded and scored without extra model calls", () => {
  const candidates = buildHookCandidates({ topic: "AI inference costs", angle: "Compute economics" });
  assert.equal(candidates.length, 3);
  assert.ok(candidates[0].score >= candidates[1].score);
});

test("image governance rejects unauthorised and circular fallbacks", () => {
  assert.throws(() => validateImageGovernance({ model: "bad/model", allowedModels: ["good/model"] }), /Unauthorised/);
  assert.throws(() => validateImageGovernance({ model: "good/model" }), /allowlist/i);
  assert.throws(() => validateImageGovernance({ model: "good/model", fallback: "good/model", allowedModels: ["good/model"] }), /CIRCULAR|differ/);
  assert.equal(chooseImageModel({ primary: "good/model", fallback: "fallback/model", attempt: 2, fallbackEnabled: true, allowedModels: ["good/model", "fallback/model"] }), "fallback/model");
});

test("image-provider plans stay inside the central route and bound fallback attempts", () => {
  const providers = [
    { model: "route/primary", id: "p" },
    { model: "route/quality", id: "q" },
    { model: "route/backup", id: "b" },
  ];
  const standard = resolveImageProviderPlan({ providers, maxAttempts: 2 });
  assert.deepEqual(standard.models, ["route/primary", "route/quality"]);
  const qualityFirst = resolveImageProviderPlan({
    providers, primary: "route/primary", qualityTier: "route/quality", strategy: "quality-first", maxAttempts: 2,
  });
  assert.deepEqual(qualityFirst.models, ["route/quality", "route/primary"]);
  const escalated = resolveImageProviderPlan({
    providers,
    primary: "route/primary",
    qualityTier: "route/quality",
    escalationEnabled: true,
    maxAttempts: 3,
  });
  assert.deepEqual(escalated.models, ["route/primary", "route/quality", "route/backup"]);
  const independentlyCredentialed = resolveImageProviderPlan({ providers: [
    { model: "route/primary", id: "p-key-a" },
    { model: "route/primary", id: "p-key-b" },
    { model: "route/backup", id: "b-key-a" },
  ], maxAttempts: 2 });
  assert.deepEqual(independentlyCredentialed.providers.map((provider) => provider.id), ["p-key-a", "p-key-b", "b-key-a"]);
  const existingOnly = resolveImageProviderPlan({ providers, strategy: "existing-only" });
  assert.deepEqual(existingOnly.models, ["route/primary"]);

  const qualityAsFallbackWhenEscalationIsCapped = resolveImageProviderPlan({
    providers: [providers[0], providers[1]],
    primary: "route/primary",
    qualityTier: "route/quality",
    strategy: "existing-first",
    escalationEnabled: true,
    maxEscalations: 0,
  });
  assert.deepEqual(qualityAsFallbackWhenEscalationIsCapped.models, ["route/primary", "route/quality"]);
  const qualityFirstRetainsDistinctBackup = resolveImageProviderPlan({
    providers,
    primary: "route/primary",
    qualityTier: "route/quality",
    strategy: "quality-first",
    maxAttempts: 3,
  });
  assert.deepEqual(qualityFirstRetainsDistinctBackup.models, ["route/quality", "route/primary", "route/backup"]);
  const nullEscalationLimitUsesDefault = resolveImageProviderPlan({
    providers,
    primary: "route/primary",
    qualityTier: "route/quality",
    escalationEnabled: true,
    maxEscalations: null,
    maxAttempts: 3,
  });
  assert.deepEqual(nullEscalationLimitUsesDefault.models, ["route/primary", "route/quality", "route/backup"]);
  assert.throws(() => resolveImageProviderPlan({ providers, fallback: "unapproved/model" }), /central artwork route/);
  assert.throws(() => resolveImageProviderPlan({ providers: [] }), /No centrally configured image models/);
});

test("image score weights are calibrated to the requested 100-point framework", () => {
  assert.equal(imageQualityScore({ relevance: 100, visualQuality: 100, composition: 100, brand: 100, originality: 100, platform: 100, technical: 100 }).score, 100);
});

test("quality-first routing never falls back when fallback is disabled", () => {
  const providers = [{ model: "route/primary" }, { model: "route/quality" }, { model: "route/backup" }];
  const plan = resolveImageProviderPlan({ providers, qualityTier: "route/quality", strategy: "quality-first", fallbackEnabled: false });
  assert.deepEqual(plan.models, ["route/quality"]);
  assert.equal(plan.fallbackEnabled, false);
});

test("creative brief and video theme registry agree on content and recent history", async () => {
  const { selectBlotatoVisualTheme } = await import("../services/blotato/utils/blotatoVisualThemes.js");
  const topic = "AI inference infrastructure news";
  const recentThemes = ["futuristic", "futuristic", "futuristic", "modern"];
  const expected = selectBlotatoVisualTheme({ topic, history: [...recentThemes].reverse() });
  assert.equal(selectBlotatoTheme({ topic, recentThemes }).theme, expected.key);
  assert.equal(buildCreativeBrief({ topic, recentThemes }).version, expected.version);
});

test("image QA rejects malformed or inflated dimension evidence", () => {
  const good = { relevance: 100, visualQuality: 100, composition: 100, brand: 100, originality: 100, platform: 100, technical: 100 };
  for (const relevance of [101, -1, NaN, Infinity, "100"]) {
    assert.equal(imageQualityScore({ ...good, relevance }).pass, false);
  }
  assert.equal(imageQualityScore({ ...good, criticalDefects: null }).pass, false);
});

test("visual request preserves factual constraints with a separate directive", async () => {
  const { buildVisualCreationRequest } = await import("../services/blotato/utils/visualRequest.js");
  const request = buildVisualCreationRequest({
    candidateTemplateId: "template", visualPrompt: "Story", manualInputsConfigured: false,
    creativeBrief: { theme: "modern", factualConstraints: "Source only", subjectPlacement: "Centre" },
   });
  assert.ok(request.prompt.startsWith("Story\n\nCREATIVE BRIEF:"));
  assert.match(request.prompt, /factual-constraints=Source only/);
});

test("historical acceptance cannot replay a render with hard QA defects", async () => {
  const { isRetryableRenderedPublishFailure } = await import("../services/blotato/utils/autoPublishService.js");
  const job = { status: "failed", phase: "publish-failed", videoId: "paid-render", attempt: 1 };
  for (const qa of [{ hardDefects: ["off-topic"] }, { technical: { pass: false } }, { skipped: true }]) {
    assert.equal(isRetryableRenderedPublishFailure({ ...job, renderedVideoQa: { acceptedForScheduling: true, ...qa } }), false);
  }
});

test("storyboard retains supplied source and weights planned duration by narration", () => {
  const storyboard = buildStoryboard({
    article: { url: "https://example.com/source" }, durationSeconds: 40,
    scenes: [{ script: "One", onScreenText: "Title" }, { script: "Two three four" }],
  });
  assert.deepEqual(storyboard[0].factualSources, ["https://example.com/source"]);
  assert.equal(storyboard[0].onScreenText, "Title");
  assert.equal(storyboard[0].endSeconds, 10);
  assert.equal(storyboard[1].endSeconds, 40);
});

test("audio signal QA rejects inaudibility, excessive silence and missing evidence", async () => {
  const { evaluateAudioSignal } = await import("../services/blotato/utils/renderedVideoQa.js");
  const audible = "mean_volume: -20.0 dB\nmax_volume: -3.0 dB";
  assert.equal(evaluateAudioSignal(audible, 40).pass, true);
  assert.equal(evaluateAudioSignal(audible + "\nsilence_duration: 30", 40).pass, false);
  assert.equal(evaluateAudioSignal("mean_volume: -91.0 dB\nmax_volume: -91.0 dB", 40).pass, false);
  assert.equal(evaluateAudioSignal("", 40).pass, false);
});

test("rendered narration and sampled captions require real complete evidence", async () => {
  const { normaliseRenderedAudioQa } = await import("../services/blotato/utils/renderedAudioQa.js");
  const expectedNarration = "The model processes the documents and returns the result.";
  const sampleTimes = [1, 2, 3, 4, 5, 6];
  const observations = sampleTimes.slice(0, 4).map((time, i) => ({
    frameIndex: i + 1, caption: "the model", spokenText: "the model", aligned: true,
    captionSpokenStartSeconds: time - 0.1, captionSpokenEndSeconds: time + 0.2,
  }));
  const good = { transcript: expectedNarration, pronunciationScore: 90, voiceQualityScore: 90, captionObservations: observations, hardDefects: [] };
  const context = { expectedNarration, sampleTimes };
  assert.equal(normaliseRenderedAudioQa(good, context).pass, true);
  assert.equal(normaliseRenderedAudioQa({ ...good, transcript: "Unrelated words" }, context).pass, false);
  assert.equal(normaliseRenderedAudioQa({ ...good, pronunciationScore: 20 }, context).pass, false);
  assert.equal(normaliseRenderedAudioQa({ ...good, captionObservations: observations.slice(0, 1) }, context).available, false);
  const wrong = observations.map((item) => ({ ...item, spokenText: "different words" }));
  assert.equal(normaliseRenderedAudioQa({ ...good, captionObservations: wrong }, context).pass, false);
});

test("paid manual scene inputs preserve the actual source and scene-level narrative direction", async () => {
  const { buildBlotatoVideoInputs } = await import("../services/blotato/utils/newsShortsService.js");
  const { buildVisualCreationRequest } = await import("../services/blotato/utils/visualRequest.js");
  const topic = "Victoria election verification";
  const concepts = [
    "Ballot counting tables with sealed ballot boxes and electoral observers", "Sealed ballot boxes",
    "Election result tally sheets", "Electoral commission review", "Verified election outcome",
  ];
  const scenes = concepts.map((mediaSource) => ({ mediaSource, script: "The electoral commission verifies the reported result." }));
  const creativeDirection = buildCreativeBrief({ topic, lane: "ai-playbook" });
  const normalised = buildBlotatoVideoInputs({ scenes }).scenes;
  const storyboard = buildStoryboard({ scenes: normalised, creativeBrief: creativeDirection });
  const inputs = buildBlotatoVideoInputs({ scenes: normalised, creativeDirection, storyboard });
  const request = buildVisualCreationRequest({
    candidateTemplateId: "test-template", visualInputs: inputs,
    visualPrompt: "Source-specific storyboard", creativeBrief: creativeDirection,
  });
  assert.equal(request.inputs.scenes.length, 5);
  for (const scene of request.inputs.scenes) assert.match(scene.mediaSource, /Victoria election verification/i);
  assert.match(request.inputs.scenes[0].mediaSource, /Ballot counting tables with sealed ballot boxes and electoral observers/i);
  assert.match(request.inputs.scenes[0].mediaSource, /opening frame mid-action|clear of subtitles/i);
  assert.match(request.inputs.scenes[4].mediaSource, /practical outcome/i);
  assert.equal(new Set(request.inputs.scenes.map(scene => scene.mediaSource)).size, 5);
  assert.equal(request.inputs.scenes[0].script, scenes[0].script);
});

test("caption QA reconciles contradictory labels only with ordered local and transcript words", async () => {
  const { normaliseRenderedAudioQa, AUDIO_QA_VERSION } = await import("../services/blotato/utils/renderedAudioQa.js");
  const phrases = [
    "Check the answer", "Keep the original", "Compare the source", "Review the receipt",
    "Report the change", "Trace the evidence", "Confirm the outcome", "Record the decision",
  ];
  const expectedNarration = phrases.join(". ");
  const sampleTimes = [0.25, 1.15, 2.65, 7.5, 13.5, 23.5, 33.5, 43.5];
  const observations = phrases.map((caption, i) => ({
    frameIndex: i + 1, caption,
    spokenText: [1, 2].includes(i) ? phrases[i + 1] : caption,
    aligned: ![1, 2, 3, 4].includes(i),
    captionSpokenStartSeconds: Math.max(0, sampleTimes[i] - 0.1),
    captionSpokenEndSeconds: sampleTimes[i] + 0.3,
  }));
  const evidence = {
    transcript: expectedNarration, pronunciationScore: 95, voiceQualityScore: 96,
    captionObservations: observations, hardDefects: [],
  };
  const context = { expectedNarration, sampleTimes };
  const result = normaliseRenderedAudioQa(evidence, context);
  assert.equal(result.version, AUDIO_QA_VERSION);
  assert.equal(result.captionSyncScore, 75);
  assert.equal(result.pass, true);
  assert.equal(result.captionObservations[3].reviewerAligned, false);
  assert.equal(result.captionObservations[3].evidence, "contradictory-reviewer-label-ordered-words");
  // Words from another time or an unordered bag of the same words never clear QA.
  const mismatched = observations.map((o, i) => ({
    ...o, spokenText: i < 5 ? o.caption.split(" ").reverse().join(" ") : o.spokenText,
  }));
  assert.equal(normaliseRenderedAudioQa({ ...evidence, captionObservations: mismatched }, context).pass, false);
  const drifted = observations.map((o, i) => ({
    ...o, captionSpokenStartSeconds: sampleTimes[i] + 2, captionSpokenEndSeconds: sampleTimes[i] + 3,
  }));
  assert.equal(normaliseRenderedAudioQa({ ...evidence, captionObservations: drifted }, context).pass, false);
  const missingTiming = observations.map(o => ({ ...o, captionSpokenStartSeconds: null, captionSpokenEndSeconds: null }));
  const unverifiedResult = normaliseRenderedAudioQa({ ...evidence, captionObservations: missingTiming }, context);
  assert.equal(unverifiedResult.pass, false);
  assert.equal(unverifiedResult.available, false);
  const generic = "Sampled captions materially disagree with the spoken words.";
  const reconciled = normaliseRenderedAudioQa({ ...evidence, hardDefects: [generic] }, context);
  assert.equal(reconciled.pass, true);
  assert.deepEqual(reconciled.reconciledDefects, [generic]);
  assert.equal(normaliseRenderedAudioQa({ ...evidence, hardDefects: [generic], captionObservations: drifted }, context).pass, false);
  assert.equal(normaliseRenderedAudioQa({ ...evidence, hardDefects: ["Caption is consistently two seconds late."] }, context).pass, false);
  for (const [caption, spokenText] of [["Do not submit", "Do submit"], ["Model four", "Model five"], ["Check Alice", "Check Bob"]]) {
    const wrong = observations.map(o => ({ ...o, caption, spokenText }));
    assert.equal(normaliseRenderedAudioQa({ ...evidence, captionObservations: wrong }, context).pass, false);
  }
  assert.equal(normaliseRenderedAudioQa({ ...evidence, captionObservations: observations.slice(0, 2) }, context).available, false);
  assert.equal(normaliseRenderedAudioQa({
    ...evidence, hardDefects: ["Actual audio intermittently drops out."],
  }, context).pass, false);
});

test("Blotato provider and planning prompts preserve relevant software consequences and actual caption track", async () => {
  const { buildNewsShortPrompt, buildBlotatoVisualPrompt, buildBlotatoVideoInputs } = await import("../services/blotato/utils/newsShortsService.js");
  const article = { title: "Speech recognition dialect bias", summary: "Different accents receive different recognition results." };
  const planning = buildNewsShortPrompt({ article, lane: "ai-playbook" });
  assert.match(planning.system, /plausible illustrative human decision or consequence/);
  assert.match(planning.system, /Do not invent\s+equipment, cables, printers/);
  assert.match(planning.system, /Contemporary Gen X perspective/);
  const visual = buildBlotatoVisualPrompt({
    lane: "ai-playbook", hook: "Accent should not decide access.",
    scenes: [{ mediaSource: "A customer speaks into a headset at a support desk", script: "Accent should not decide access." }],
  });
  assert.match(visual, /A customer speaks into a headset/);
  assert.match(visual, /Generate timed captions from the actual\s+voiceover/);
  assert.match(visual, /no separate promotional subtitle or rewritten caption track/);
  const scenes = [
    { mediaSource: "Call centre customer wearing a headset during speech recognition review", script: "Accent should not decide access." },
    { mediaSource: "Support worker comparing two recorded customer interviews", script: "Compare equivalent questions and review different results." },
  ];
  const supplied = buildBlotatoVideoInputs({ lane: "ai-playbook", scenes,
    creativeDirection: { topic: "Speech recognition dialect bias", colourGuidance: "Natural muted blue" } });
  assert.match(supplied.scenes[0].mediaSource, /headset/);
  assert.match(supplied.scenes[0].mediaSource, /Gen X editorial photo/);
  assert.match(supplied.scenes[0].mediaSource, /source-specific context or consequence/);
  assert.match(supplied.scenes[1].mediaSource, /interviews/);
  assert.equal(supplied.scenes[0].script, scenes[0].script);
});
