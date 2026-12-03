import test from "node:test";
import assert from "node:assert/strict";

process.env.OPENROUTER_API_KEY = "test-key";
process.env.AI_MODEL_IMAGE = "test/primary";
process.env.OPENROUTER_ART = "test/primary";
process.env.OPENROUTER_ART_BACKUP = "test/backup";
process.env.AI_MODEL_HIGH_QUALITY = "test/reviewer";
process.env.ARTWORK_CAPABILITY_DISCOVERY_ENABLED = "false";
process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS = "0";
process.env.ARTWORK_PROVIDER_ATTEMPTS = "1";
process.env.SOCIAL_ARTWORK_PROVIDER_ATTEMPTS = "1";

test("second image provider uses pixel feedback while review remains anchored to the original story", async () => {
  const originalFetch = globalThis.fetch;
  const imageRequests = [];
  const reviewBriefs = [];
  let reviewCount = 0;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (String(url).endsWith("/images")) {
      imageRequests.push(body);
      return { ok: true, json: async () => ({ data: [{ b64_json: Buffer.from(`image-${imageRequests.length}`).toString("base64") }] }) };
    }
    reviewBriefs.push(body.messages[0].content[0].text);
    reviewCount += 1;
    const qa = reviewCount === 1
      ? { score: 40, relevance: 40, textSafety: 50, composition: 60, brandFit: 60,
        defects: ["Scanner scene misses the planning application"], hardDefects: ["Prominent invented text"], summary: "Rejected" }
      : { score: 95, relevance: 95, textSafety: 95, composition: 90, brandFit: 90, defects: [], hardDefects: [], summary: "Pass" };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(qa) } }] }) };
  };
  try {
    const { generateSocialArtwork } = await import("../services/artwork/utils/artwork.js");
    const image = await generateSocialArtwork("Topic: planning applications. Show a missing certificate being checked.", { generationKey: "provider-recovery-test" });
    assert.equal(image, Buffer.from("image-2").toString("base64"));
    assert.equal(imageRequests.length, 2);
    assert.match(imageRequests[1].prompt, /Scanner scene misses the planning application/);
    assert.match(reviewBriefs[1], /missing certificate being checked/);
    assert.doesNotMatch(reviewBriefs[1], /Scanner scene misses the planning application/);
  } finally { globalThis.fetch = originalFetch; }
});

test("daily Zernio keeps a reviewed advisory image without billing a regeneration", async () => {
  const originalFetch = globalThis.fetch;
  const savedRegens = process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS;
  process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS = "1";
  let images = 0;
  let reviews = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/images")) {
      images += 1;
      return { ok: true, json: async () => ({ data: [{ b64_json: Buffer.from("reviewed-advisory-image").toString("base64") }] }) };
    }
    reviews += 1;
    const qa = { score: 68, relevance: 73, textSafety: 100, composition: 61, brandFit: 65,
      defects: ["Composition feels staged"], hardDefects: [], summary: "Advisory only" };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(qa) } }] }) };
  };
  try {
    const { generateSocialArtwork } = await import("../services/artwork/utils/artwork.js");
    const image = await generateSocialArtwork("Review a lease obligation.", { generationKey: "daily-advisory-keep-first" });
    assert.equal(image, Buffer.from("reviewed-advisory-image").toString("base64"));
    assert.equal(images, 1);
    assert.equal(reviews, 1);
  } finally {
    globalThis.fetch = originalFetch;
    process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS = savedRegens;
  }
});

test("daily pixel QA has a shared bounded reserve even after copy recovery is exhausted", async () => {
  const { withDailyArtworkQaBudget } = await import("../services/artwork/utils/artwork.js");
  const { withTaskRepairBudget, claimRepairAction, currentTaskRepairBudget } =
    await import("../services/shared/utils/taskRepairBudget.js");
  withTaskRepairBudget(() => {
    const copyBudget = currentTaskRepairBudget();
    claimRepairAction("recoveries");
    withDailyArtworkQaBudget(() => {
      assert.notEqual(currentTaskRepairBudget(), copyBudget);
      claimRepairAction("recoveries");
      claimRepairAction("recoveries");
      assert.throws(() => claimRepairAction("recoveries"), { code: "AI_TASK_REPAIR_BUDGET_EXHAUSTED" });
    });
    assert.equal(currentTaskRepairBudget(), copyBudget);
    assert.equal(copyBudget.snapshot().used.recoveries, 1);
  }, { repairs: 0, recoveries: 1 });
});
