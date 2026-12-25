import test from "node:test";
import assert from "node:assert/strict";
import { LANE_CONFIG } from "../services/zernio/utils/config.js";
import { appendDailyHashtags, dailyCaptionBody, normaliseDailyHashtagCandidates, selectDailyHashtags }
  from "../services/zernio/utils/dailyHashtags.js";
import { appendSocialDisclosure, GENERATED_IMAGE_DISCLOSURE } from "../services/content-quality/socialEditorial.js";

const lane = LANE_CONFIG.thursday;

test("grounded hashtags use a single broad tag and an audience tag, with the actual source subject", () => {
  const selected = selectDailyHashtags({
    lane,
    post: {
      title: "Bank onboarding",
      topic: "Bank onboarding checks",
      content: "Human oversight and retrieval quality matter. Bank onboarding relies on matching entries against their original documents.",
    },
    candidates: ["#HumanOversight", "#BankOnboarding", "#UnrelatedTrend", "#FYP"],
    selectedSources: [{ title: "Bank onboarding and human oversight", summary: "The same entry is evaluated against its original documentation." }],
  });
  assert.deepEqual(selected, { tags: ["#ArtificialIntelligence", "#AIForWork", "#BankOnboarding"], strategy: "grounded-topic" });
});

test("unselected sources and old copy cannot ground unsupported candidates", () => {
  const input = {
    lane,
    post: { title: "Fraud review", topic: "Fraud review", content: "Fraud review uses flagged transactions. Reviewers may use storage." },
    candidates: ["#BankOnboarding", "#RAG", "#FlaggedTransactions"],
    selectedSources: [{ title: "Analysts in a fraud review", summary: "A reviewer confirms a transaction." }],
  };
  assert.deepEqual(selectDailyHashtags(input), { tags: ["#ArtificialIntelligence", "#AIForWork", "#PracticalAI"], strategy: "lane-fallback" });
  const revised = { ...input, candidates: ["#FraudReview"] };
  assert.equal(selectDailyHashtags(revised).tags[2], "#FraudReview");
});

test("advisory metadata is bounded and deduplicated across casing and underscore variants", () => {
  assert.deepEqual(normaliseDailyHashtagCandidates({ hashtag: "#Tool" }), []);
  assert.deepEqual(normaliseDailyHashtagCandidates(["#Foo", "#FOO", "#f_oo", {}, "#bad-url", "#Good", "#Ignored"]), ["#Foo", "#Good"]);
  assert.deepEqual(normaliseDailyHashtagCandidates(["#" + "a".repeat(80), "#2bad", "#ValidTag"]), ["#ValidTag"]);
});

test("caption boilerplate is removed but inline terms and URLs are not deleted", () => {
  assert.equal(dailyCaptionBody("Review #RAG and C# before use. https://example.com/a#anchor\n\n#FYP #RAG"),
    "Review RAG and C# before use. https://example.com/a#anchor");
});

test("optional hashtags yield to required disclosures and caption limits without altering the copy", () => {
  const body = "A real approved caption.";
  const tags = ["#ArtificialIntelligence", "#AIForWork", "#FraudReview"];
  const limit = body.length + 2 + GENERATED_IMAGE_DISCLOSURE.length;
  const tagged = appendDailyHashtags({ content: body, tags, limit, disclosure: GENERATED_IMAGE_DISCLOSURE });
  assert.equal(tagged.content, body);
  assert.deepEqual(tagged.tags, []);
  assert.equal(appendSocialDisclosure(tagged.content, GENERATED_IMAGE_DISCLOSURE, limit), body + "\n\n" + GENERATED_IMAGE_DISCLOSURE);
  const full = appendDailyHashtags({ content: body, tags, limit: 1800, disclosure: GENERATED_IMAGE_DISCLOSURE });
  assert.deepEqual(full.tags, tags);
});

test("every daily lane retains at most three safe fallback tags for absent model metadata", () => {
  for (const configured of Object.values(LANE_CONFIG)) {
    const result = selectDailyHashtags({ lane: configured, post: { content: "An approved evergreen caption." } });
    assert.equal(result.strategy, "lane-fallback");
    assert.equal(result.tags[0], "#ArtificialIntelligence");
    assert.equal(new Set(result.tags.map((tag) => tag.toLowerCase())).size, result.tags.length);
    assert.ok(result.tags.length <= 3);
  }
});

test("punctuation-adjacent model hashtags cannot survive behind the final daily tag cap", () => {
  const body = dailyCaptionBody("Check the evidence,#FraudReview;#FYP. https://example.com/a#anchor\n#AI,#Brand #PracticalAI");
  const final = appendDailyHashtags({ content: body, tags: ["#ArtificialIntelligence", "#AIForWork", "#FraudReview"], limit: 1800 });
  assert.equal((final.content.replace(/https?:\/\/\S+/g, "").match(/#[\p{L}\p{N}_]+/gu) || []).length, 3);
  assert.match(final.content, /https:\/\/example.com\/a#anchor/);
});
