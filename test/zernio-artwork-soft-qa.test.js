import test from "node:test";
import assert from "node:assert/strict";
import {
  artworkQaRegenerationLimit,
  selectPublishableSocialArtworkCandidate,
  selectRepairableSocialArtworkCandidate,
  buildFinalSocialArtworkRescuePrompt,
  buildQaRepairPrompt,
} from "../services/artwork/utils/artwork.js";
import { buildArtworkVisualQaPrompt } from "../services/artwork/utils/artworkVisualQa.js";
import { readFile } from "node:fs/promises";
import { getArtworkProviderAttempts } from "../services/artwork/utils/openrouterImagePayload.js";

const observedPrimary = {
  base64: "primary-generated-image",
  provider: { id: "image", model: "bytedance-seed/seedream-4.5" },
  qa: {
    pass: false,
    score: 62,
    threshold: 72,
    relevance: 72,
    textSafety: 72,
    composition: 60,
    brandFit: 65,
    defects: ["Soft composition concern"],
    hardDefects: [],
  },
};

const observedBackup = {
  base64: "backup-generated-image",
  provider: { id: "backup", model: "black-forest-labs/flux.2-pro" },
  qa: {
    pass: false,
    score: 62,
    threshold: 72,
    relevance: 72,
    textSafety: 78,
    composition: 55,
    brandFit: 65,
    defects: ["Soft physical-coherence concern"],
    hardDefects: [],
  },
};

test("Zernio may select the strongest advisory image after bounded recovery", () => {
  const selected = selectPublishableSocialArtworkCandidate([observedPrimary, observedBackup], {
    enabled: true,
    floors: { minScore: 55, minRelevance: 60, minTextSafety: 60 },
  });

  assert.equal(selected?.base64, "primary-generated-image");
});

test("Tuesday's relevance-68 near-miss receives one repair opportunity but remains below the publication floor", () => {
  const nearMiss = {
    ...observedPrimary,
    qa: { ...observedPrimary.qa, score: 66, relevance: 68, textSafety: 97,
      defects: ["Stock-photo man", "PC tower clutter", "Mosaic obscures semantic neighbourhoods"] },
  };
  assert.equal(selectPublishableSocialArtworkCandidate([nearMiss]), null);
  assert.equal(selectRepairableSocialArtworkCandidate([nearMiss]), nearMiss);
  const prompt = buildFinalSocialArtworkRescuePrompt("Semantic embeddings group similar meanings", nearMiss.qa);
  assert.match(prompt, /Mosaic obscures semantic neighbourhoods/);
  assert.match(prompt, /Semantic embeddings group similar meanings/);
  assert.match(prompt, /No unrelated stock-photo people/);
  assert.equal(selectRepairableSocialArtworkCandidate([{ ...nearMiss, qa: {
    ...nearMiss.qa, hardDefects: ["Prominent readable text"] } }]), null);
  assert.equal(selectRepairableSocialArtworkCandidate([{ ...nearMiss, qa: {
    ...nearMiss.qa, relevance: 42 } }]), null);
});

test("Zernio never soft-accepts generated artwork with a hard pixel defect", () => {
  const selected = selectPublishableSocialArtworkCandidate([
    {
      ...observedPrimary,
      qa: {
        ...observedPrimary.qa,
        score: 95,
        textSafety: 98,
        hardDefects: ["Prominent readable generated text"],
      },
    },
  ], { enabled: true, floors: { minScore: 55, minRelevance: 60, minTextSafety: 60 } });

  assert.equal(selected, null);
});

test("Zernio still rejects an off-topic or unsafe soft candidate below the advisory floors", () => {
  const selected = selectPublishableSocialArtworkCandidate([
    {
      ...observedPrimary,
      qa: { ...observedPrimary.qa, score: 40, relevance: 30, textSafety: 45 },
    },
  ], { enabled: true, floors: { minScore: 55, minRelevance: 60, minTextSafety: 60 } });

  assert.equal(selected, null);
});

test("evergreen QA receives one bounded repair despite the zero shared regeneration setting", () => {
  const savedShared = process.env.ARTWORK_VISUAL_QA_MAX_REGENERATIONS;
  const savedSocial = process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS;
  try {
    process.env.ARTWORK_VISUAL_QA_MAX_REGENERATIONS = "0";
    delete process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS;
    assert.equal(artworkQaRegenerationLimit("social"), 1);
    assert.equal(artworkQaRegenerationLimit("blog"), 0);
    process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS = "9";
    assert.equal(artworkQaRegenerationLimit("social"), 2);
    process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS = "0";
    assert.equal(artworkQaRegenerationLimit("social"), 0);
  } finally {
    if (savedShared === undefined) delete process.env.ARTWORK_VISUAL_QA_MAX_REGENERATIONS;
    else process.env.ARTWORK_VISUAL_QA_MAX_REGENERATIONS = savedShared;
    if (savedSocial === undefined) delete process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS;
    else process.env.SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS = savedSocial;
  }
});

test("evergreen selector permits advisory QA while enforcing relevance and text-safety floors", () => {
  const passingCandidate = {
    ...observedPrimary,
    qa: { ...observedPrimary.qa, pass: true, score: 82, relevance: 82, textSafety: 88 },
  };
  const good = selectPublishableSocialArtworkCandidate([passingCandidate], { enabled: true });
  assert.equal(good?.base64, "primary-generated-image");

  const generic = {
    ...passingCandidate,
    qa: { ...passingCandidate.qa, relevance: 65 },
  };
  assert.equal(selectPublishableSocialArtworkCandidate([generic], { enabled: true }), null);

  const textRisk = {
    ...passingCandidate,
    qa: { ...passingCandidate.qa, textSafety: 65 },
  };
  assert.equal(selectPublishableSocialArtworkCandidate([textRisk], { enabled: true }), null);
});

test("evergreen QA assesses the actual post-specific decision and not generic tech wallpaper", () => {
  const prompt = buildArtworkVisualQaPrompt({
    mode: "social",
    creativePrompt: "Topic: quality checks in radiology AI; show a radiologist inspecting a scan.",
  });
  assert.match(prompt, /specific action, sector, contribution or consequence named in the post/);
  assert.match(prompt, /radiologist inspecting a scan/);
});

test("approved image upload is retried without another paid generation and failure is audited", async () => {
  const source = await readFile(new URL("../services/artwork/createSocialArtwork.js", import.meta.url), "utf8");
  const defaults = await readFile(new URL("../config/production.defaults.env", import.meta.url), "utf8");
  assert.match(source, /uploadApprovedSocialArtwork\(key, image, safeSession, safeLane\)/);
  assert.match(source, /upload\("blogImages", key, image\.buffer, image\.mimeType\)/);
  assert.match(source, /type: "fresh_artwork_required"/);
  const shared = await readFile(new URL("../services/artwork/utils/artwork.js", import.meta.url), "utf8");
  assert.match(shared, /maxQaRegenerations: 0, providerAttempts: 1/);
  assert.match(shared, /selectRepairableSocialArtworkCandidate\(qaCandidates\)/);
  assert.match(source, /persist: true/);
  assert.match(defaults, /^SOCIAL_ARTWORK_VISUAL_QA_MAX_REGENERATIONS=1$/m);
  assert.match(defaults, /^ZERNIO_ARTWORK_UPLOAD_ATTEMPTS=3$/m);
});

test("evergreen provider retry budget is independent and bounded to transient errors", () => {
  const originalProvider = process.env.ARTWORK_PROVIDER_ATTEMPTS;
  const originalSocial = process.env.SOCIAL_ARTWORK_PROVIDER_ATTEMPTS;
  try {
    process.env.ARTWORK_PROVIDER_ATTEMPTS = "1";
    process.env.SOCIAL_ARTWORK_PROVIDER_ATTEMPTS = "2";
    assert.equal(getArtworkProviderAttempts("social"), 2);
    assert.equal(getArtworkProviderAttempts("blog"), 1);
    process.env.SOCIAL_ARTWORK_PROVIDER_ATTEMPTS = "99";
    assert.equal(getArtworkProviderAttempts("social"), 6);
  } finally {
    if (originalProvider === undefined) delete process.env.ARTWORK_PROVIDER_ATTEMPTS;
    else process.env.ARTWORK_PROVIDER_ATTEMPTS = originalProvider;
    if (originalSocial === undefined) delete process.env.SOCIAL_ARTWORK_PROVIDER_ATTEMPTS;
    else process.env.SOCIAL_ARTWORK_PROVIDER_ATTEMPTS = originalSocial;
  }
});

test("social recovery changes the failed IT scene instead of repeating screens and pseudo-text", () => {
  const prompt = buildQaRepairPrompt("Agent supervision is about when a reviewer intervenes, not merely running jobs in a rack.",
    { defects: ["tiny unreadable labels", "generic server room", "no visible allow-versus-intervene decision"] }, "social");
  assert.match(prompt, /source-specific human decision/i);
  assert.match(prompt, /Reject generic server racks/i);
  assert.match(prompt, /never invent a stock-photo presenter/i);
  assert.match(prompt, /No visible text, pseudo-text/i);
  assert.match(prompt, /Agent supervision is about when a reviewer intervenes/i);
  assert.doesNotMatch(buildQaRepairPrompt("test artwork", {}, "podcast"), /Overrule any earlier staging/);
});

test("abstract software editorial context is admissible without a physical analogue while safety stays blocking", () => {
  const prompt = buildArtworkVisualQaPrompt({ mode: "social", creativePrompt: "AI support request routing and human escalation" });
  assert.match(prompt, /source-specific setting, human stake or plausible point of use counts as relevance/);
  assert.match(prompt, /caption explains the mechanism/);
  assert.match(prompt, /ordinary lighting, composition or originality are advisory findings/);
  assert.match(prompt, /composition and brand-fit scores honestly/);
  assert.match(prompt, /unmistakably unrelated subject matter/);
  assert.match(prompt, /prominent readable text/);
  const ordinary = { ...observedPrimary,
    qa: { ...observedPrimary.qa, score: 62, relevance: 85, textSafety: 94, defects: ["Ordinary lighting and composition"] } };
  assert.equal(selectPublishableSocialArtworkCandidate([ordinary], { enabled: true }), ordinary);
  const unrelated = { ...ordinary, qa: { ...ordinary.qa, score: 38, relevance: 25, hardDefects: ["Unrelated physical button box"] } };
  assert.equal(selectPublishableSocialArtworkCandidate([unrelated], { enabled: true }), null);
});

test("quiz shares capped upload retry for identical approved render bytes and rejects invalid URLs", async (t) => {
  const { uploadApprovedSocialArtwork } = await import("../services/artwork/createSocialArtwork.js");
  const original = process.env.ZERNIO_ARTWORK_UPLOAD_ATTEMPTS;
  process.env.ZERNIO_ARTWORK_UPLOAD_ATTEMPTS = "3";
  t.after(() => { if (original == null) delete process.env.ZERNIO_ARTWORK_UPLOAD_ATTEMPTS;
    else process.env.ZERNIO_ARTWORK_UPLOAD_ATTEMPTS = original; });
  const image = { buffer: Buffer.from("approved-png-fixture"), mimeType: "image/png" };
  const calls = [];
  const url = await uploadApprovedSocialArtwork("zernio/quiz/same.png", image, "same", "quiz-question", {
    upload: async (...args) => {
      calls.push(args);
      if (calls.length === 1) throw Error("temporary R2 failure");
      if (calls.length === 2) return "not-a-url";
      return "https://images.example.test/same.png";
    },
    wait: async () => {},
  });
  assert.equal(url, "https://images.example.test/same.png");
  assert.equal(calls.length, 3);
  assert.ok(calls.every(args => args[0] === "blogImages" && args[1] === "zernio/quiz/same.png" &&
    args[2] === image.buffer && args[3] === image.mimeType));
  let failures = 0;
  await assert.rejects(uploadApprovedSocialArtwork("zernio/quiz/same.png", image, "same", "quiz-answer", {
    upload: async () => { failures += 1; return "not-a-url"; },
    wait: async () => {},
  }), /usable HTTP/);
  assert.equal(failures, 3);
  const quiz = await readFile(new URL("../services/artwork/createQuizArtwork.js", import.meta.url), "utf8");
  assert.match(quiz, /await uploadApprovedSocialArtwork\(key, image, safeSession, `quiz-\$\{safeType\}`\)/);
});
