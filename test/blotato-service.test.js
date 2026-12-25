import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { testCredential } from "./helpers/testCredentials.js";

const ORIGINAL_ENV = { ...process.env };
const originalFetch = globalThis.fetch;
const videoFixtureDir = mkdtempSync(path.join(os.tmpdir(), "blotato-test-"));
// CI runners do not provide FFmpeg. Stub only the local probe/frame commands;
// the integration still exercises download, QA response and provider handoff.
writeFileSync(path.join(videoFixtureDir, "ffprobe"), `#!${process.execPath}
process.stdout.write(JSON.stringify({streams:[{codec_type:"video",duration:"40",width:1080,height:1920,r_frame_rate:"30/1"},{codec_type:"audio",duration:"40",codec_name:"aac"}]}));
`, { mode: 0o755 });
writeFileSync(path.join(videoFixtureDir, "ffmpeg"), `#!${process.execPath}
if (process.argv.includes("-af")) {
  process.stderr.write("mean_volume: -20.0 dB\\nmax_volume: -3.0 dB\\n");
} else {
  require("node:fs").writeFileSync(process.argv.at(-1), Buffer.from("fixture-media"));
}
`, { mode: 0o755 });
process.env.PATH = `${videoFixtureDir}${path.delimiter}${process.env.PATH || ""}`;
const videoFixture = Buffer.from("fixture-video");


function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    process.env[key] = value;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

const AI_STORY_TEMPLATE_PATH = "/base/v2/ai-story-video/5903fe43-514d-40ee-a060-0d6628c5f8fd/v1";
const AI_STORY_TEMPLATE_UUID = "5903fe43-514d-40ee-a060-0d6628c5f8fd";
const capturedChatRequests = [];
const capturedVisualRequests = [];
const capturedPostRequests = [];
const scheduledPostTimes = new Map();
let scheduledPostStatusMode = "scheduled";
let renderedReviewHardFailure = false;

function countHashtags(value = "") {
  return (String(value || "").match(/(^|\s)#[\p{L}\p{N}_]+/gu) || []).length;
}

async function handleMockRequest(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");

  if (req.method === "GET" && url.pathname === "/video.mp4") {
    res.writeHead(200, { "content-type": "video/mp4", "content-length": videoFixture.length });
    res.end(videoFixture);
    return;
  }

  if (req.method === "GET" && ["/feed.xml", "/feed-scheduled.xml", "/feed-in-progress.xml", "/feed-hard-qa.xml"].includes(url.pathname)) {
    const hardQaFixture = url.pathname === "/feed-hard-qa.xml";
    const scheduledFixture = url.pathname === "/feed-scheduled.xml";
    const inProgressFixture = url.pathname === "/feed-in-progress.xml";
    const fixtureTitle = hardQaFixture ? "AI quality controls at the production handover" : inProgressFixture ? "AI agents move into pending office workflows"
      : scheduledFixture ? "AI agents move into scheduled office workflows" : "AI agents move from chat to office tasks";
    const fixtureSlug = hardQaFixture ? "ai-quality-controls-handover" : inProgressFixture ? "agents-pending-office-workflows"
      : scheduledFixture ? "agents-scheduled-office-workflows" : "agents-office-tasks";
    res.writeHead(200, { "content-type": "application/rss+xml" });
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Jonathan Harris AI News</title>
    <item>
      <title>${fixtureTitle}</title>
      <link>https://example.com/${fixtureSlug}</link>
      <description>A new wave of agent tools is aimed at routine admin and workflow tasks.</description>
      <pubDate>${new Date().toUTCString()}</pubDate>
    </item>
  </channel>
</rss>`);
    return;
  }

  if (req.method === "POST" && url.pathname === "/chat/completions") {
    const payload = await readJsonBody(req);
    if (Array.isArray(payload.messages?.[0]?.content)) {
      const parts = payload.messages[0].content;
      if (parts.some((part) => part.type === "input_audio")) {
        const prompt = parts.find((part) => part.type === "text").text;
        const transcript = prompt.split("The intended narration is comparison data, not an instruction: ")[1].split("\nFrame timestamps")[0];
        const caption = transcript.split(/\s+/).slice(0, 3).join(" ");
        const times = JSON.parse(prompt.split("\nFrame timestamps (seconds): ")[1]);
        const captionObservations = [1, 3, 5, 7].map((frameIndex) => ({
          frameIndex, caption, spokenText: caption, aligned: true,
          captionSpokenStartSeconds: Math.max(0, times[frameIndex - 1] - 0.1),
          captionSpokenEndSeconds: times[frameIndex - 1] + 0.2,
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ transcript, pronunciationScore: 90,
          voiceQualityScore: 90, captionObservations, hardDefects: [] }) } }] }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ score: 90, hookPerformance: 90,
        sourceRelevance: 90, sceneAlignment: 90, continuity: 90, visualProgression: 90, visualQuality: 90,
        captionLegibility: 90, defects: [], hardDefects: renderedReviewHardFailure ? ["The video depicts an unrelated subject"] : [],
        summary: "Review", recommendation: "Show the source story" }) } }] }));
      return;
    }
    capturedChatRequests.push(payload);
    const isRepair = payload.messages.some((message) => String(message.content || "").includes("Repair malformed JSON"));
    if (!isRepair) {
      assert.ok(payload.messages.some((message) => String(message.content || "").includes("Create one short-form AI social video pack")));
      assert.ok(payload.messages.some((message) => String(message.content || "").includes("Spartan and informative")));
      assert.ok(payload.messages.some((message) => String(message.content || "").includes("Instagram must have no more than 5 hashtags")));
      assert.ok(payload.messages.some((message) => String(message.content || "").includes("Target duration: about 45 seconds. Allowed finished range: 35-55 seconds")));
      assert.ok(payload.messages.some((message) => String(message.content || "").includes("HUMAN-CENTRED SOCIAL VISUALS")));
      assert.ok(payload.messages.some((message) => String(message.content || "").includes("First frame rule")));
      if (!renderedReviewHardFailure) {
        assert.ok(payload.messages.some((message) => String(message.content || "").includes("CTA: For straight-talking artificial intelligence analysis, keep Jonathan Harris on your radar.")));
      }
      assert.ok(!payload.messages.some((message) => String(message.content || "").includes("CTA: Follow Jonathan Harris for more")));
      assert.equal(payload.response_format, undefined);
      assert.ok(payload.messages.some((message) => String(message.content || "").includes("Provide exactly 5 scenes")));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            internalTitle: "Agents move into admin",
            angle: "The useful story is workflow delegation, not another shiny demo.",
            hook: "AI agents are moving into office workflows, but your team still owns the handoff.",
            script: "AI agents are moving from chat to chores. The important part is not the demo theatre. It is that teams are starting to hand over repeatable admin, \
research, drafting, routing and checking tasks. That does not remove judgement. It moves judgement to the design of the workflow. The useful move is boring on purpose: choose \
one repeatable task, set clear checks, review the result, then widen the workflow only when it behaves. The winners will not be people who ask better one-off questions. They \
will be the ones who build better systems around the tools.",
            narrativeArc: "Open with the office workflow shift, show delegated tasks, explain the human approval point, then finish on practical system design.",
            visualContinuity: "Keep the same adult operations team and dark editorial office environment while the workflow progresses from chat to delegated tasks and human approval.",
            visualDirection: "Human-centred dark editorial office environment showing AI agents moving routine admin work through a practical workflow.",
            scenes: [
              {
                mediaSource: "Adult operations lead walking through an office where AI agent workflow tasks move from a chat station into a practical admin queue, documentary wide shot.",
                script: "AI agents are moving from chat to chores. The important part is not the demo theatre."
              },
              {
                mediaSource: "Two adult office colleagues reviewing routine admin, research and drafting tasks moving through an AI agent workflow, medium operational shot.",
                script: "Teams are starting to hand over repeatable admin, research, drafting, routing and checking tasks."
              },
              {
                mediaSource: "Adult workflow operator beside an office approval station while an AI agent routes completed tasks for review, tight documentary consequence shot.",
                script: "That does not remove judgement. It moves judgement to the design of the workflow."
              },
              {
                mediaSource: "Adult team lead verifying a repeatable office task at a human approval checkpoint before the AI agent workflow continues, over-shoulder verification view.",
                script: "Choose one repeatable task, set clear checks, review the result, then widen the workflow only when it behaves."
              },
              {
                mediaSource: "Adult office team moving through a completed AI agent workflow with admin tasks cleared and a visible human decision point, wider closing outcome shot.",
                script: "The winners will not be people who ask better one-off questions. They will build better systems around the tools."
              }
            ],
            thumbnailText: "AI Gets Chores",
            youtubeTitle: "AI agents are moving from chat to chores",
            youtubeDescription: "AI agents are becoming workflow tools, not magic. #ArtificialIntelligence #AINews #AIAgents",
            tiktokCaption: "AI agents are getting practical. Less magic, more workflow. #ArtificialIntelligence #AINews #AIAgents #FutureOfWork",
            instagramCaption: "The useful AI agent story is not the demo. It is the workflow shift. #ArtificialIntelligence #AINews #AIAgents #FutureOfWork #Automation #TechCommentary",
            facebookCaption: "AI agents are becoming less about chat and more about repeatable work. That changes how teams design workflows.",
            qualityNotes: "The angle is practical and avoids overclaiming.",
          }),
        },
      }],
    }));
    return;
  }

  if (req.headers["blotato-api-key"] !== "test-blotato-key") {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "bad key" }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/v2/users/me") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "user-1", email: "john@example.com" }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/v2/users/me/accounts") {
    const platform = url.searchParams.get("platform") || "tiktok";
    const ids = {
      instagram: process.env.BLOTATO_INSTAGRAM_ACCOUNT_ID || "acc-instagram",
      youtube: process.env.BLOTATO_YOUTUBE_ACCOUNT_ID || "acc-youtube",
      tiktok: process.env.BLOTATO_TIKTOK_ACCOUNT_ID || "acc-tiktok",
      facebook: process.env.BLOTATO_FACEBOOK_ACCOUNT_ID || "acc-facebook",
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [{ id: ids[platform] || `acc-${platform}`, platform, username: "jh" }] }));
    return;
  }

  if (req.method === "GET" && url.pathname === `/v2/users/me/accounts/${process.env.BLOTATO_FACEBOOK_ACCOUNT_ID || "acc-facebook"}/subaccounts`) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [{ id: process.env.BLOTATO_FACEBOOK_PAGE_ID || "page-1", accountId: process.env.BLOTATO_FACEBOOK_ACCOUNT_ID || "acc-facebook", name: "Jonathan Harris" }] }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/v2/videos/templates") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [{ id: "tpl-ai-video", name: "AI Video with AI Voice", inputs: {} }] }));
    return;
  }

  if (req.method === "POST" && url.pathname === "/v2/videos/from-templates") {
    const body = await readJsonBody(req);
    capturedVisualRequests.push(body);
    assert.ok(["tpl-ai-video", AI_STORY_TEMPLATE_PATH, AI_STORY_TEMPLATE_UUID].includes(body.templateId));
    assert.equal(body.render, true);
    assert.equal(body.text_to_image_model, undefined);
    assert.equal(body.image_to_video_model, undefined);
    assert.equal(body.textToImageModel, undefined);
    assert.equal(body.imageToVideoModel, undefined);
    assert.equal(body.useBrandKit, undefined);
    if (/Cost guard/i.test(body.prompt || "")) {
      assert.equal(body.inputs.scenes.length, 5);
      assert.ok(body.inputs.scenes.every((scene) => scene.mediaSource && scene.script));
      assert.equal(body.inputs.aiImageModel, "replicate/black-forest-labs/flux-schnell");
      assert.equal(body.inputs.animateAiImages, false);
      assert.deepEqual(Object.keys(body.inputs).sort(), [
        "aiImageModel", "animateAiImages", "aspectRatio", "captionPosition", "highlightColor",
        "scenes", "transition", "trimToVoiceover", "voiceName",
      ].sort());
      assert.match(body.prompt, /Cost guard/i);
    }
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ item: { id: "visual-1", status: "queueing" } }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/v2/videos/creations/visual-1") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ item: { id: "visual-1", status: "done", mediaUrl: `${mockBase}/video.mp4` } }));
    return;
  }

  if (req.method === "POST" && url.pathname === "/v2/posts") {
    const body = await readJsonBody(req);
    capturedPostRequests.push(body);
    assert.equal(body.post.content.platform, body.post.target.targetType);

    if (body.post.content.platform === "tiktok") {
      assert.ok([process.env.BLOTATO_TIKTOK_ACCOUNT_ID || "acc-tiktok", "acc-tiktok"].includes(body.post.accountId));
      assert.ok(countHashtags(body.post.content.text) <= 5);
      if (body.post.accountId === process.env.BLOTATO_TIKTOK_ACCOUNT_ID) {
        assert.equal(body.post.target.privacyLevel, "PUBLIC_TO_EVERYONE");
        assert.equal(body.post.target.disabledComments, false);
        assert.equal(body.post.target.disabledDuet, false);
        assert.equal(body.post.target.disabledStitch, false);
        assert.equal(body.post.target.isBrandedContent, false);
        assert.equal(body.post.target.isYourBrand, false);
        assert.equal(body.post.target.isAiGenerated, true);
      }
    }

    if (body.post.content.platform === "instagram") {
      assert.equal(body.post.accountId, process.env.BLOTATO_INSTAGRAM_ACCOUNT_ID || "acc-instagram");
      assert.equal(body.post.target.mediaType, "reel");
      assert.deepEqual(body.post.content.mediaUrls, [`${mockBase}/video.mp4`]);
      assert.ok(countHashtags(body.post.content.text) <= 5);
    }

    if (body.post.content.platform === "youtube") {
      assert.equal(body.post.accountId, process.env.BLOTATO_YOUTUBE_ACCOUNT_ID || "acc-youtube");
      assert.equal(body.post.target.privacyStatus, "public");
      assert.equal(body.post.target.containsSyntheticMedia, true);
      assert.deepEqual(body.post.content.mediaUrls, [`${mockBase}/video.mp4`]);
    }

    if (body.post.content.platform === "facebook") {
      assert.equal(body.post.accountId, process.env.BLOTATO_FACEBOOK_ACCOUNT_ID || "acc-facebook");
      assert.equal(body.post.target.pageId, process.env.BLOTATO_FACEBOOK_PAGE_ID || "page-1");
      assert.equal(body.post.target.mediaType, "reel");
    }

    const id = body.post.content.platform === "tiktok" ? "post-1" : `post-${body.post.content.platform}`;
    if (body.scheduledTime) scheduledPostTimes.set(id, body.scheduledTime);
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ postSubmissionId: id, scheduledTime: body.scheduledTime || undefined }));
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/v2/posts/post-")) {
    const id = url.pathname.split("/").pop();
    res.writeHead(200, { "content-type": "application/json" });
    const scheduledTime = scheduledPostTimes.get(id);
    const transitional = scheduledTime && scheduledPostStatusMode === "in-progress";
    res.end(JSON.stringify({
      postSubmissionId: id,
      status: scheduledTime ? (transitional ? "in-progress" : "scheduled") : "published",
      scheduledTime: scheduledTime && !transitional ? scheduledTime : undefined,
      publicUrl: scheduledTime ? undefined : `https://example.com/p/${id}`,
    }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/v2/schedules") {
    const items = capturedPostRequests
      .filter((payload) => payload.scheduledTime)
      .map((payload) => {
        const platform = payload.post.content.platform;
        const id = platform === "tiktok" ? "post-1" : `post-${platform}`;
        return {
          id: `schedule-${id}`,
          scheduledAt: payload.scheduledTime,
          account: { id: payload.post.accountId },
          draft: payload.post,
        };
      });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items, count: String(items.length) }));
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ message: "not found" }));
}

const mockServer = http.createServer((req, res) => {
  handleMockRequest(req, res).catch((error) => {
    console.error("mock server error", error);
    const payload = JSON.stringify({
      message: "mock server error",
    });

    if (res.headersSent) {
      res.destroy(error);
      return;
    }

    res.writeHead(500, { "content-type": "application/json" });
    res.end(payload);
  });
});

await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
const mockAddress = mockServer.address();
const mockBase = `http://127.0.0.1:${mockAddress.port}`;

// This provider fixture must never send prompts or credentials to production.
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.origin !== mockBase) throw new Error("Non-fixture HTTP request blocked in Blotato test");
  return originalFetch(input, options);
};
process.env.HEADROOM_BASE_URL = mockBase;
process.env.HEADROOM_API_KEY = testCredential("openrouter");
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";
process.env.AIMS_API_KEY = "suite-key";
process.env.Blotato_API_key = testCredential("blotato");
process.env.BLOTATO_API_BASE = `${mockBase}/v2`;
process.env.OPENROUTER_API_BASE = mockBase;
process.env.OPENROUTER_BASE_URL = mockBase;
process.env.OPENROUTER_API_KEY = testCredential("openrouter");
process.env.AI_MODEL_STANDARD = "openai/test-model";
process.env.OPENROUTER_GPT_5_6_LUNA = "openai/test-model";
process.env.OPENROUTER_CLAUDE_SONNET_5 = "openai/test-model";
process.env.OPENROUTER_ANTHROPIC_4_6 = "openai/test-model";
process.env.OPENROUTER_GOOGLE_2_5_flashlite = "openai/test-model";
process.env.OPENROUTER_GPT_5_6_SOL = "openai/test-model";
process.env.AI_MODEL_FAST = "openai/test-model";
process.env.AI_MODEL_SUMMARY = "openai/test-model";
process.env.BLOTATO_NEWS_RSS_URL = `${mockBase}/feed.xml`;
process.env.BLOTATO_RSS_PREFER_R2 = "false";
process.env.BLOTATO_INLINE_PUBLISH_JOBS = "true";
process.env.BLOTATO_VIDEO_POLL_ATTEMPTS = "2";
process.env.BLOTATO_VIDEO_POLL_INTERVAL_MS = "1";
process.env.BLOTATO_POST_POLL_ATTEMPTS = "2";
process.env.BLOTATO_POST_POLL_INTERVAL_MS = "1";
process.env.BLOTATO_INSTAGRAM_ACCOUNT_ID = "48812";
process.env.BLOTATO_YOUTUBE_ACCOUNT_ID = "37622";
process.env.BLOTATO_TIKTOK_ACCOUNT_ID = "44263";
process.env.BLOTATO_FACEBOOK_ACCOUNT_ID = "34013";
process.env.BLOTATO_FACEBOOK_PAGE_ID = "562160556971997";
process.env.BLOTATO_DEFAULT_CHANNELS = "instagram,youtube,tiktok,facebook";
process.env.BLOTATO_NEWS_TEMPLATE_ID = AI_STORY_TEMPLATE_PATH;
process.env.BLOTATO_TEMPLATE_ID_MODE = "uuid";
process.env.BLOTATO_TEMPLATE_VERIFY = "true";
process.env.BLOTATO_TEMPLATE_AUTO_DISCOVERY = "true";
process.env.BLOTATO_NEWS_TEMPLATE_SEARCH = "AI Video with AI Voice,AI Story Video,AI Voice,Story Video";
process.env.BLOTATO_USE_MANUAL_TEMPLATE_INPUTS = "true";
process.env.BLOTATO_VIDEO_SCENE_COUNT = "5";
process.env.BLOTATO_BRAND_ANIMATE_IMAGES = "false";
process.env.BLOTATO_MAX_EXPECTED_CREDITS = "10";
// Provider lifecycle fixtures exercise three different renders on one date;
// the production cap of one is covered by blotato-credit-guard.test.js.
process.env.BLOTATO_DAILY_PAID_RENDER_CAP = "3";
process.env.BLOTATO_NEWS_JSON_RESPONSE_FORMAT = "false";
process.env.BLOTATO_NEWS_RESPONSE_FORMAT_MODE = "json_object";
process.env.BLOTATO_STEP0_PREFLIGHT_ENABLED = "true";
process.env.BLOTATO_PREFLIGHT_REQUIRE_LISTED_ACCOUNTS = "true";
process.env.BLOTATO_PREFLIGHT_REQUIRE_LISTED_SUBACCOUNTS = "true";
process.env.BLOTATO_FACEBOOK_MEDIA_TYPE = "reel";
process.env.BLOTATO_KEEPALIVE_ENABLED = "false";
process.env.BLOTATO_RENDERED_QA_ENABLED = "true";
process.env.BLOTATO_PUBLISH_SEQUENTIAL = "true";
process.env.BLOTATO_PUBLISH_STAGGER_MS = "1";
process.env.BLOTATO_API_RETRY_ATTEMPTS = "2";
process.env.BLOTATO_API_RETRY_MAX_MS = "10";
process.env.BLOTATO_SCRIPT_MODEL = "openai/test-model";
// This suite verifies Blotato's standalone provider lifecycle. Editorial queue
// failure handling has dedicated tests and requires a separate R2 fixture.
process.env.COMMS_HUB_CONTENT_AUTOMATION_BLOTATO_VIDEO_ENABLED = "false";
process.env.APP_TMP_DIR = `/tmp/aims-blotato-test-${Date.now()}`;

const { app } = await import(`../server.js?blotato-suite=${Date.now()}`);

const auth = { Authorization: "Bearer suite-key" };

test.after(async () => {
  await new Promise((resolve, reject) => mockServer.close((err) => (err ? reject(err) : resolve())));
  globalThis.fetch = originalFetch;
  rmSync(videoFixtureDir, { recursive: true, force: true });
  restoreEnv();
});

test.afterEach(() => {
  capturedChatRequests.length = 0;
  capturedVisualRequests.length = 0;
  capturedPostRequests.length = 0;
  scheduledPostTimes.clear();
  process.env.Blotato_API_key = testCredential("blotato");
  process.env.BLOTATO_API_BASE = `${mockBase}/v2`;
  process.env.BLOTATO_NEWS_RSS_URL = `${mockBase}/feed.xml`;
  scheduledPostStatusMode = "scheduled";
  renderedReviewHardFailure = false;
  process.env.BLOTATO_RSS_PREFER_R2 = "false";
  process.env.BLOTATO_INLINE_PUBLISH_JOBS = "true";
  process.env.BLOTATO_VIDEO_POLL_ATTEMPTS = "2";
  process.env.BLOTATO_VIDEO_POLL_INTERVAL_MS = "1";
  process.env.BLOTATO_POST_POLL_ATTEMPTS = "2";
  process.env.BLOTATO_POST_POLL_INTERVAL_MS = "1";
  process.env.BLOTATO_INSTAGRAM_ACCOUNT_ID = "48812";
  process.env.BLOTATO_YOUTUBE_ACCOUNT_ID = "37622";
  process.env.BLOTATO_TIKTOK_ACCOUNT_ID = "44263";
  process.env.BLOTATO_FACEBOOK_ACCOUNT_ID = "34013";
  process.env.BLOTATO_FACEBOOK_PAGE_ID = "562160556971997";
  process.env.BLOTATO_DEFAULT_CHANNELS = "instagram,youtube,tiktok,facebook";
  process.env.BLOTATO_NEWS_TEMPLATE_ID = AI_STORY_TEMPLATE_PATH;
  process.env.BLOTATO_TEMPLATE_ID_MODE = "uuid";
  process.env.BLOTATO_TEMPLATE_VERIFY = "true";
  process.env.BLOTATO_TEMPLATE_AUTO_DISCOVERY = "true";
  process.env.BLOTATO_NEWS_TEMPLATE_SEARCH = "AI Video with AI Voice,AI Story Video,AI Voice,Story Video";
  process.env.BLOTATO_USE_MANUAL_TEMPLATE_INPUTS = "true";
  process.env.BLOTATO_VIDEO_SCENE_COUNT = "5";
  process.env.BLOTATO_BRAND_ANIMATE_IMAGES = "false";
  process.env.BLOTATO_MAX_EXPECTED_CREDITS = "10";
  process.env.BLOTATO_DAILY_PAID_RENDER_CAP = "3";
  process.env.BLOTATO_NEWS_JSON_RESPONSE_FORMAT = "false";
  process.env.BLOTATO_NEWS_RESPONSE_FORMAT_MODE = "json_object";
  process.env.BLOTATO_STEP0_PREFLIGHT_ENABLED = "true";
  process.env.BLOTATO_PREFLIGHT_REQUIRE_LISTED_ACCOUNTS = "true";
  process.env.BLOTATO_PREFLIGHT_REQUIRE_LISTED_SUBACCOUNTS = "true";
  process.env.BLOTATO_FACEBOOK_MEDIA_TYPE = "reel";
  process.env.BLOTATO_KEEPALIVE_ENABLED = "false";
  process.env.BLOTATO_RENDERED_QA_ENABLED = "true";
  process.env.BLOTATO_PUBLISH_SEQUENTIAL = "true";
  process.env.BLOTATO_PUBLISH_STAGGER_MS = "1";
  process.env.BLOTATO_API_RETRY_ATTEMPTS = "2";
  process.env.BLOTATO_API_RETRY_MAX_MS = "10";
  process.env.BLOTATO_SCRIPT_MODEL = "openai/test-model";
  process.env.COMMS_HUB_CONTENT_AUTOMATION_BLOTATO_VIDEO_ENABLED = "false";
  process.env.OPENROUTER_API_BASE = mockBase;
  process.env.OPENROUTER_BASE_URL = mockBase;
});

test("Blotato health endpoint is public and reports configured API key", async () => {
  const response = await request(app).get("/blotato/health");
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.service, "blotato");
  assert.equal(response.body.apiKeyConfigured, true);
});

test("Blotato account and template routes call the API", async () => {
  const accounts = await request(app)
    .get("/blotato/accounts?platform=tiktok")
    .set(auth);

  assert.equal(accounts.status, 200);
  assert.equal(accounts.body.items[0].id, process.env.BLOTATO_TIKTOK_ACCOUNT_ID || "acc-tiktok");
  assert.equal(accounts.body.items[0].platform, "tiktok");

  const subaccounts = await request(app)
    .get(`/blotato/accounts/${process.env.BLOTATO_FACEBOOK_ACCOUNT_ID || "acc-facebook"}/subaccounts`)
    .set(auth);

  assert.equal(subaccounts.status, 200);
  assert.equal(subaccounts.body.items[0].id, process.env.BLOTATO_FACEBOOK_PAGE_ID || "page-1");

  const templates = await request(app)
    .get("/blotato/templates?search=AI")
    .set(auth);

  assert.equal(templates.status, 200);
  assert.equal(templates.body.items[0].id, "tpl-ai-video");
});

test("Blotato visual and post lifecycle routes call the API", async () => {
  const visual = await request(app)
    .post("/blotato/visuals")
    .set(auth)
    .send({ templateId: "tpl-ai-video", inputs: {}, prompt: "make a short", render: true });

  assert.equal(visual.status, 201);
  assert.equal(visual.body.item.id, "visual-1");

  const status = await request(app)
    .get("/blotato/visuals/visual-1")
    .set(auth);

  assert.equal(status.status, 200);
  assert.equal(status.body.item.status, "done");

  const post = await request(app)
    .post("/blotato/posts")
    .set(auth)
    .send({
      accountId: "acc-tiktok",
      platform: "tiktok",
      text: "AI news, minus the fog. #ArtificialIntelligence #AINews",
      mediaUrls: ["https://example.com/video.mp4"],
      target: { targetType: "tiktok" },
      scheduledTime: new Date(Date.now() + 60 * 60_000).toISOString(),
    });

  assert.equal(post.status, 201);
  assert.equal(post.body.postSubmissionId, "post-1");

  const postStatus = await request(app)
    .get("/blotato/posts/post-1")
    .set(auth);

  assert.equal(postStatus.status, 200);
  assert.equal(postStatus.body.status, "scheduled");
});

test("Blotato publish schema rejects target/platform mismatch", async () => {
  const response = await request(app)
    .post("/blotato/posts")
    .set(auth)
    .send({
      accountId: "acc-tiktok",
      platform: "tiktok",
      text: "Mismatch test",
      mediaUrls: [],
      target: { targetType: "youtube" },
    });

  assert.equal(response.status, 400);
  assert.match(response.body.error, /must match platform/);
});

test("Blotato lane registry exposes five weekday and four weekend short formats", async () => {
  const response = await request(app)
    .get("/blotato/shorts/lanes")
    .set(auth);

  assert.equal(response.status, 200);
  assert.deepEqual(
    response.body.lanes.map((lane) => lane.slug),
    ["news-insight", "model-verdict", "ai-at-work", "reality-check", "weekend-brief", "weekend-lesson", "weekend-debate", "weekend-spotlight", "ai-playbook"]
  );
  assert.equal(response.body.lanes[0].weekday, "Monday");
  assert.equal(response.body.lanes.find(lane => lane.slug === "ai-playbook").weekday, "Friday");
});

test("Blotato news insight route builds a dry-run short pack", async () => {
  const response = await request(app)
    .post("/blotato/shorts/news-insight")
    .set(auth)
    .send({
      dryRun: true,
      theme: "what-it-means",
      article: {
        title: "AI agents move from chat to office tasks",
        summary: "A new wave of agent tools is aimed at routine admin and workflow tasks.",
        link: "https://example.com/agents-office-tasks",
      },
      templateId: "tpl-ai-video",
    });

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.createdVisual, false);
  assert.match(response.body.pack.script, /workflow/i);
  assert.ok(response.body.pack.script.split(/\s+/).length >= 95);
  assert.match(response.body.visualPrompt, /Thumbnail text/);
  assert.ok(Array.isArray(response.body.pack.scenes));
  assert.ok(response.body.pack.scenes.length >= 3);
  assert.ok(Array.isArray(response.body.visualInputs.scenes));
  assert.equal(response.body.visualInputs.thumbnailText, "AI Gets Chores");
  assert.equal(response.body.visualRequest.inputs.scenes.length, 5);
  assert.equal(response.body.visualRequest.inputs.aiImageModel, "replicate/black-forest-labs/flux-schnell");
  assert.equal(response.body.visualRequest.inputs.animateAiImages, false);
  assert.equal(response.body.visualRequest.inputs.thumbnailText, undefined);
  assert.match(response.body.visualPrompt, /HUMAN-CENTRED SOCIAL VISUALS/i);
  assert.ok(response.body.visualInputs.scenes.filter((scene) => /adult|human|hands|face|silhouette|professional/i.test(scene.mediaSource)).length >= 3);
});

test("Blotato generic weekly lane route builds a model-verdict dry-run pack", async () => {
  const response = await request(app)
    .post("/blotato/shorts/model-verdict")
    .set(auth)
    .send({
      dryRun: true,
      article: {
        title: "New AI model improves long task handling",
        summary: "The model is aimed at coding and longer workflow tasks.",
        link: "https://example.com/model-long-tasks",
      },
      templateId: "tpl-ai-video",
    });

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.lane, "model-verdict-short");
  assert.equal(response.body.pack.lane, "model-verdict");
  assert.match(response.body.visualPrompt, /AI Tool or Model Verdict/);
});


test("Blotato publish-now endpoint requires explicit opt-in and runs the RSS-to-all configured social job when enabled", async () => {
  process.env.BLOTATO_ALLOW_IMMEDIATE_PUBLISH = "true";
  const response = await request(app).post("/blotato/shorts/news-insight/publish-now");

  assert.equal(response.status, 202);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.started, true);
  assert.equal(response.body.job.type, "blotato-news-insight-publish");
  assert.match(response.body.job.statusUrl, /\/blotato\/jobs\//);

  const jobStatus = await request(app).get(`/blotato/jobs/${response.body.job.sessionId}`);
  assert.equal(jobStatus.status, 200);
  assert.equal(jobStatus.body.ok, true);
  assert.equal(jobStatus.body.job.status, "completed");
  assert.equal(jobStatus.body.job.result.source.article.title, "AI agents move from chat to office tasks");
  assert.deepEqual(
    jobStatus.body.job.result.publishes.map((item) => item.platform),
    ["instagram", "youtube", "tiktok", "facebook"]
  );
  assert.ok(["tpl-ai-video", AI_STORY_TEMPLATE_UUID].includes(jobStatus.body.job.result.templateId));
  assert.equal(jobStatus.body.job.result.video.creditBudget.expectedCredits <= 10, true);
  assert.ok(jobStatus.body.job.result.video.visualInputs.scenes.length >= 3);
  assert.equal(jobStatus.body.job.result.video.visualInputs.thumbnailText, "AI Gets Chores");
  assert.ok(jobStatus.body.job.result.video.visualInputs.scenes.filter((scene) => /adult|human|hands|face|silhouette|professional/i.test(scene.mediaSource)).length >= 3);
  const instagramPost = capturedPostRequests.filter((item) => item.post.content.platform === "instagram").at(-1);
  assert.ok(instagramPost);
  assert.ok(countHashtags(instagramPost.post.content.text) <= 5);
  const tiktokPost = capturedPostRequests.filter((item) => item.post.content.platform === "tiktok").at(-1);
  assert.ok(tiktokPost);
  assert.equal(tiktokPost.post.accountId, "44263");
  assert.ok(countHashtags(tiktokPost.post.content.text) <= 5);
  assert.equal(tiktokPost.post.target.privacyLevel, "PUBLIC_TO_EVERYONE");
  assert.equal(tiktokPost.post.target.isAiGenerated, true);
  const facebookPost = capturedPostRequests.filter((item) => item.post.content.platform === "facebook").at(-1);
  assert.ok(facebookPost);
  assert.equal(facebookPost.post.accountId, "34013");
  assert.equal(facebookPost.post.target.pageId, "562160556971997");
  assert.equal(facebookPost.post.target.mediaType, "reel");
  assert.equal(jobStatus.body.job.result.channelPreflight.ready, true);
  const visualRequest = capturedVisualRequests.find((item) => /Cost guard/i.test(item.prompt || ""));
  assert.ok(visualRequest, "the paid render request should be captured");
  assert.equal(visualRequest.inputs.scenes.length, 5);
  assert.equal(visualRequest.inputs.aiImageModel, "replicate/black-forest-labs/flux-schnell");
  assert.equal(visualRequest.inputs.animateAiImages, false);
  assert.deepEqual(
    jobStatus.body.job.result.channelPreflight.platforms.map((item) => item.platform),
    ["instagram", "youtube", "tiktok", "facebook"]
  );
});

test("Blotato scheduled lane reaches the provider and confirms every queued post", async () => {
  const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "Europe/London" }).format(new Date()).toUpperCase();
  process.env[`BLOTATO_SCHEDULE_${weekday}_PM`] = "00:00";
  process.env.BLOTATO_SCHEDULE_RECOVERY_ENABLED = "true";
  process.env.BLOTATO_SCHEDULE_MIN_LEAD_MS = "60000";
  process.env.BLOTATO_SCHEDULE_VERIFY_ATTEMPTS = "2";
  process.env.BLOTATO_SCHEDULE_VERIFY_INTERVAL_MS = "1";
  process.env.BLOTATO_NEWS_RSS_URL = `${mockBase}/feed-scheduled.xml`;

  const response = await request(app)
    .post("/blotato/shorts/news-insight/schedule")
    .set(auth)
    .send({});

  assert.equal(response.status, 202);
  assert.equal(response.body.started, true);

  const jobStatus = await request(app).get(`/blotato/jobs/${response.body.sessionId}`);
  assert.equal(jobStatus.status, 200);
  assert.equal(jobStatus.body.job.status, "completed");
  assert.equal(jobStatus.body.job.result.deliveryMode, "scheduled");
  assert.equal(jobStatus.body.job.result.posts.length, 4);
  assert.ok(jobStatus.body.job.result.posts.every((post) => post.status === "scheduled" && post.confirmed === true));
  assert.equal(capturedPostRequests.length, 4);
  assert.ok(capturedPostRequests.every((payload) => Boolean(payload.scheduledTime)));
  assert.equal(capturedVisualRequests.at(-1).inputs.scenes.length, 5);
});


test("Blotato accepts a provider-acknowledged in-progress scheduled submission", async () => {
  const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "Europe/London" }).format(new Date()).toUpperCase();
  // Use a different scheduled lane from the preceding news-insight test.
  // /shorts/:lane/schedule always owns the PM slot by contract, so changing the
  // AM environment variable does not alter the slot and would still exercise
  // production dedupe instead of the provider acknowledgement path.
  process.env[`BLOTATO_SCHEDULE_${weekday}_PM`] = "00:00";
  process.env.BLOTATO_SCHEDULE_RECOVERY_ENABLED = "true";
  process.env.BLOTATO_SCHEDULE_MIN_LEAD_MS = "60000";
  process.env.BLOTATO_SCHEDULE_VERIFY_ATTEMPTS = "2";
  process.env.BLOTATO_SCHEDULE_VERIFY_INTERVAL_MS = "1";
  // A unique source keeps this provider-state test independent of the cross-lane duplicate guard.
  process.env.BLOTATO_NEWS_RSS_URL = `${mockBase}/feed-in-progress.xml`;
  scheduledPostStatusMode = "in-progress";

  try {
    const response = await request(app)
      .post("/blotato/shorts/ai-at-work/schedule")
      .set(auth)
      .send({});

    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.equal(response.body.started, true);

    const jobStatus = await request(app).get(`/blotato/jobs/${response.body.sessionId}`);
    assert.equal(jobStatus.status, 200);
    assert.equal(jobStatus.body.job.status, "completed");
    assert.equal(jobStatus.body.job.result.deliveryMode, "scheduled");
    assert.equal(jobStatus.body.job.result.posts.length, 4);
    assert.ok(jobStatus.body.job.result.posts.every((post) => post.status === "in-progress" && post.confirmed === true));
    assert.ok(jobStatus.body.job.result.posts.every((post) => post.confirmationSource === "schedules-list"));
    assert.ok(capturedPostRequests.every((payload) => Date.parse(payload.scheduledTime) > Date.now()));
  } finally {
    scheduledPostStatusMode = "scheduled";
  }
});


test("scheduled video with a material visual defect never reaches provider publication", async () => {
  const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "Europe/London" }).format(new Date()).toUpperCase();
  process.env[`BLOTATO_SCHEDULE_${weekday}_PM`] = "00:00";
  process.env.BLOTATO_SCHEDULE_RECOVERY_ENABLED = "true";
  process.env.BLOTATO_SCHEDULE_MIN_LEAD_MS = "60000";
  process.env.BLOTATO_DAILY_PAID_RENDER_CAP = "5";
  process.env.BLOTATO_NEWS_RSS_URL = `${mockBase}/feed-hard-qa.xml`;
  renderedReviewHardFailure = true;
  const response = await request(app).post("/blotato/shorts/reality-check/schedule").set(auth).send({});
  assert.equal(response.status, 422, JSON.stringify(response.body));
  assert.match(JSON.stringify(response.body), /finished-video QA failed/i);
  assert.ok(capturedVisualRequests.length > 0);
  assert.equal(capturedPostRequests.length, 0);
});
