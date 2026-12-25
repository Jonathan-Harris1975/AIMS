import test from "node:test";
import assert from "node:assert/strict";
import { improveTikTokCaption } from "../services/blotato/utils/tiktokEditorial.js";
import {
  buildNewsShortPrompt, buildBlotatoVisualPrompt, buildBlotatoVideoInputs,
  repairShortPackForBlotatoGate,
} from "../services/blotato/utils/newsShortsService.js";

const article = {
  title: "AI agents and manufacturing quality",
  summary: "AI agents are being evaluated for manufacturing quality and human review. A separate study concerns data privacy.",
};
const script = "AI agents change manufacturing quality checks. Use human review to decide whether a corrective action is safe.";
const caption = "How should factories verify AI agents? #AI #FYP #AIAgents #aiagents #ManufacturingQuality #DataPrivacy #Viral #AIWeekly #AIResearch";

test("TikTok caption prioritises exact, delivered topics; strips duplicates, bait and off-topic source-only tags", () => {
  assert.equal(improveTikTokCaption(caption, { article, script }),
    "How should factories verify AI agents? #AI #AIAgents #ManufacturingQuality #HumanOversight");
});

test("thin or missing source does not invent search topics or block the caption", () => {
  assert.equal(improveTikTokCaption("Verify the output. #FYP #UnknownTech #AI #AINews", {
    article: { title: "Check a claim" }, script: "Check a claim.",
  }), "Verify the output. #AI");
  assert.equal(improveTikTokCaption("Verify the output. #FYP #UnknownTech", { script }),
    "Verify the output. #ArtificialIntelligence");
});

test("whole phrases only, bounded five tags, idempotent treatment of fresh captions", () => {
  const specific = { title: "Smart manufacturing language models machine learning edge AI workplace safety data quality" };
  const spoken = specific.title + " matters.";
  const improved = improveTikTokCaption("A practical check. #Art #MachineLearning #LanguageModels #EdgeAI #WorkplaceSafety #DataQuality", {
    article: specific, script: spoken,
  });
  assert.equal(improved, "A practical check. #ArtificialIntelligence #MachineLearning #LanguageModels #EdgeAI #WorkplaceSafety");
  assert.equal(improveTikTokCaption(improved, { article: specific, script: spoken }), improved);
});

test("regular generation prompt and manual visual request carry TikTok search/retention guidance without extra scenes", () => {
  const prompt = buildNewsShortPrompt({ lane: "news-insight", article });
  assert.match(prompt.system, /before 6 seconds begin explaining/);
  assert.match(prompt.user, /words a person would naturally search for/);
  assert.match(prompt.user, /in both the verified article and narration/);
  assert.match(prompt.user, /use fewer rather than inventing relevance/);
  assert.match(prompt.user, /one honest discussion question/);
  const pack = {
    lane: "news-insight", hook: "AI agents change manufacturing quality checks.", script,
    scenes: [{ mediaSource: "A quality inspector observes a manufacturing production line.", script }],
  };
  assert.match(buildBlotatoVisualPrompt(pack), /begin the payoff before six seconds/);
  const inputs = buildBlotatoVideoInputs(pack);
  assert.equal(inputs.scenes[0].script, script);
  assert.match(inputs.scenes[0].mediaSource, /quality inspector observes a manufacturing production line/i);
});

test("fresh quality repair entry point normalises TikTok hashtags while other destination captions are retained", () => {
  const narration = [
    "AI agents change manufacturing quality checks.", "A team needs a proper quality check rather than a claim about a successful result.",
    "An independent person should decide what the evidence means and whether a corrective action is safe.",
    "Start with a bounded task, inspect the original evidence and compare the output.",
    "Use human review when assessing these claims about manufacturing quality and consider the evidence before letting a system change the workflow.",
    "That is where the real decision lies.",
  ].join(" ");
  const pack = {
    lane: "news-insight", internalTitle: article.title, hook: "AI agents change manufacturing quality checks.", script: narration,
    angle: "Manufacturing quality checks with human review", thumbnailText: "Quality checks still matter",
    visualDirection: "Manufacturing quality inspector at a production line", visualContinuity: "A manufacturing production line under practical light",
    narrativeArc: "The quality check and the evidence", youtubeTitle: article.title,
    tiktokCaption: caption, instagramCaption: "Manufacturing quality. #AI #AIAgents",
    youtubeDescription: "Manufacturing quality. #AIAgents", facebookCaption: "Manufacturing quality.",
    scenes: Array.from({ length: 5 }, () => ({
      mediaSource: "Manufacturing quality inspector at a production line.", script: narration,
    })),
  };
  const result = repairShortPackForBlotatoGate(pack, { article, lane: "news-insight", gate: { defects: [] } });
  assert.match(result.tiktokCaption, /#AIAgents/);
  assert.doesNotMatch(result.tiktokCaption, /#FYP|#Viral|#DataPrivacy|#AIResearch/);
  assert.equal(result.instagramCaption, pack.instagramCaption);
  assert.equal(result.youtubeDescription, pack.youtubeDescription);
  assert.equal(result.facebookCaption, pack.facebookCaption);
});

test("generic technology or artificial compound terms across sentences cannot replace a grounded AI tag", () => {
  assert.equal(improveTikTokCaption("A practical check. #Technology #QualityData #RiskPolicy", {
    article: { title: "Quality", summary: "Data matters. Risk. Policy" },
    script: "Quality. Data matters. Risk. Policy",
  }), "A practical check. #ArtificialIntelligence");
});

test("empty fresh caption falls back to the spoken opening rather than a hashtag-only post", () => {
  assert.equal(improveTikTokCaption("#FYP", { article, script: "AI agents change manufacturing quality checks." }),
    "AI agents change manufacturing quality checks. #ArtificialIntelligence #AIAgents #ManufacturingQuality");
  assert.equal(improveTikTokCaption("#FYP", {}), "");
});

test("malformed markup is bounded and cannot introduce an unverified hashtag", () => {
  assert.equal(improveTikTokCaption("Check the claim. #RiskPolicy", {
    article: { title: "<".repeat(200_000) + "Risk policy" },
    script: "Risk policy.",
  }), "Check the claim. #ArtificialIntelligence");
});

test("punctuation-adjacent tags cannot bypass dedupe or the cap; URL anchors are preserved", () => {
  const result = improveTikTokCaption("Check the evidence!#FYP #AI,#AIAgents #aiagents https://example.com/a#anchor", { article, script });
  assert.doesNotMatch(result, /#FYP|#aiagents/);
  assert.match(result, /https:\/\/example.com\/a#anchor/);
  assert.equal((result.replace(/https?:\/\/\S+/g, "").match(/#[\p{L}\p{N}_]+/gu) || []).length, 4);
});
