import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  assessRenderedVideoQaPublication,
  buildRenderedVideoQaPrompt,
  evaluateRenderedVideoTechnical,
  evaluateRenderedVideoAudioTechnical,
  normaliseRenderedVideoQa,
  renderedVideoSampleTimes,
  reviewRenderedVideo,
} from "../services/blotato/utils/renderedVideoQa.js";

test("the observed 40.87 second vertical render passes technical duration QA", () => {
  const result = evaluateRenderedVideoTechnical({
    durationSeconds: 40.866667,
    width: 1080,
    height: 1920,
    fps: 30,
  });
  assert.equal(result.pass, true);
  assert.equal(result.aspectRatio, 0.5625);
});

test("finished-video audio integrity requires a present, duration-matched stream", () => {
  assert.equal(evaluateRenderedVideoAudioTechnical({
    durationSeconds: 40.8, audioStreamCount: 1, audioDurationSeconds: 40.9,
  }).pass, true);
  assert.equal(evaluateRenderedVideoAudioTechnical({ durationSeconds: 40.8, audioStreamCount: 0 }).pass, false);
  assert.equal(evaluateRenderedVideoAudioTechnical({
    durationSeconds: 40.8, audioStreamCount: 1, audioDurationSeconds: 35,
  }).pass, false);
});

test("finished-video hard defects always block publication", () => {
  const result = normaliseRenderedVideoQa({
    score: 36,
    hookPerformance: 7,
    sourceRelevance: 20,
    sceneAlignment: 30,
    continuity: 60,
    visualProgression: 25,
    visualQuality: 55,
    captionLegibility: 80,
    defects: ["Repeated generic desk scenes"],
    hardDefects: ["Visuals do not depict the construction safety source"],
    summary: "Polished but off-topic",
    recommendation: "Regenerate around the real site",
  }, { technical: { pass: true } });
  assert.equal(result.pass, false);
  assert.equal(result.score, 36);
  assert.equal(result.hookPerformance, 7);
  assert.deepEqual(assessRenderedVideoQaPublication(result), {
    block: true,
    hardFailure: true,
    softFailure: false,
  });
  assert.equal(assessRenderedVideoQaPublication(result).block, true);
});

test("finished-video performance scores fail the publication gate below threshold", () => {
  const result = normaliseRenderedVideoQa({
    score: 68,
    hookPerformance: 62,
    sourceRelevance: 78,
    sceneAlignment: 72,
    continuity: 76,
    visualProgression: 66,
    visualQuality: 74,
    captionLegibility: 82,
    defects: ["Opening movement could be stronger"],
    hardDefects: [],
    summary: "Relevant and usable, but not a top performance score",
    recommendation: "Strengthen the next opening",
  }, { technical: { pass: true } });

  assert.equal(result.pass, false);
  assert.deepEqual(assessRenderedVideoQaPublication(result), {
    block: false,
    hardFailure: false,
    softFailure: true,
  });
  assert.equal(assessRenderedVideoQaPublication(result, { blockSoftFailures: true }).block, true);
});

test("rendered-video prompt explicitly penalises generic metaphor props", () => {
  const prompt = buildRenderedVideoQaPrompt({
    article: { title: "Construction safety", summary: "AI cameras on a building site" },
    pack: { hook: "Safety cameras change the site", script: "A complete script", scenes: [] },
    technical: { durationSeconds: 40 },
  });
  assert.match(prompt, /cards\/board games\/miniatures/i);
  assert.match(prompt, /post-render quality control/i);
  assert.match(prompt, /hookPerformance/i);
  assert.match(prompt, /technically polished but off-topic/i);
});


test("finished-video contact sheet oversamples the first three seconds", () => {
  const times = renderedVideoSampleTimes(40.866667, 8);
  assert.deepEqual(times.slice(0, 3), [0.25, 1.15, 2.65]);
  assert.ok(times.at(-1) > 39);
});

test("finished-video review calibrates early payoff to the source genre without inventing audio or motion", () => {
  const times = renderedVideoSampleTimes(47, 6);
  assert.deepEqual(times, [0.25, 1.15, 2.65, 7.5, 13.5, 46.8]);
  const prompt = buildRenderedVideoQaPrompt({ technical: { durationSeconds: 47 }, frameCount: 6 });
  assert.match(prompt, /Frame times in row-major order \(seconds\): 0.25, 1.15, 2.65, 7.5, 13.5, 46.8/);
  assert.match(prompt, /generic worker at a desk/);
  assert.match(prompt, /source-specific action, evidence or setting/);
  assert.match(prompt, /For foundational science, physics or theoretical research/);
  assert.match(prompt, /Do not require an immediate\s+practical use/);
  assert.match(prompt, /Do not infer actual motion between stills/);
});

test("finished-video QA times out when a media body stalls after headers", async (context) => {
  const originalTimeout = process.env.BLOTATO_RENDERED_QA_DOWNLOAD_TIMEOUT_MS;
  const originalFallback = process.env.BLOTATO_RENDERED_QA_INFRASTRUCTURE_FALLBACK;
  const originalEnabled = process.env.BLOTATO_RENDERED_QA_ENABLED;
  process.env.BLOTATO_RENDERED_QA_DOWNLOAD_TIMEOUT_MS = "350";
  process.env.BLOTATO_RENDERED_QA_INFRASTRUCTURE_FALLBACK = "true";
  process.env.BLOTATO_RENDERED_QA_ENABLED = "true";
  let requestReached = false;
  const server = createServer((_request, response) => {
    requestReached = true;
    response.writeHead(200, { "Content-Type": "video/mp4" });
    response.write(Buffer.from([0, 0, 0, 0]));
  });
  context.after(() => {
    server.closeAllConnections();
    server.close();
    for (const [key, original] of [
      ["BLOTATO_RENDERED_QA_DOWNLOAD_TIMEOUT_MS", originalTimeout],
      ["BLOTATO_RENDERED_QA_INFRASTRUCTURE_FALLBACK", originalFallback],
      ["BLOTATO_RENDERED_QA_ENABLED", originalEnabled],
    ]) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const result = await reviewRenderedVideo({ mediaUrl: `http://127.0.0.1:${server.address().port}/stalled.mp4` });
  assert.equal(requestReached, true);
  assert.equal(result.pass, false);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "qa_deadline_exceeded");
  assert.deepEqual(result.hardDefects, ["missing_rendered_video_qa_evidence"]);
});

test("finished-video QA requires the real decision, not a prohibited likeness or child", () => {
  const prompt = buildRenderedVideoQaPrompt({ article: { title: "Families check a chatbot link" } });
  assert.match(prompt, /relevant adult viewpoint with concrete, matching action/);
  assert.match(prompt, /Do not require a child or likeness in-frame/);
  assert.match(prompt, /Generic proxies and\\s+off-topic scenes\\s+(?:are still|remain) defects/);
  assert.match(prompt, /Hard defects include seriously off-topic visuals/);
});


test("science stories can earn a payoff from evidence and significance without an invented practical use", () => {
  const prompt = buildRenderedVideoQaPrompt({
    article: {
      title: "Fundamental physics result changes a model of the early universe",
      summary: "Researchers report new evidence that revises a theoretical prediction.",
    },
    pack: { hook: "The evidence changes the model", script: "Researchers observed a result and explain its significance.", scenes: [] },
    technical: { durationSeconds: 42 },
  });
  assert.match(prompt, /For foundational science, physics or theoretical research/);
  assert.match(prompt, /Require a named affected person and practical consequence only when the source establishes one/);
  assert.match(prompt, /do not invent a user, application or downstream impact/);
  assert.match(prompt, /Generic proxies and off-topic scenes\s+remain defects/);
  assert.match(prompt, /Hard defects include seriously off-topic visuals/);
});
