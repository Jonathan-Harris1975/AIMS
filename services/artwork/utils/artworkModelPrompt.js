import { EDITORIAL_PHOTO_DIRECTION } from "./artworkPromptPolicy.js";

// Model-aware artwork prompt shaping.
// Each image family receives the prompt structure its own documentation favours.

const MODE_SPECS = {
  podcast: {
    format: "square 1:1 podcast episode artwork",
    composition: "one episode-specific focal subject, composed for the actual subject rather than a fixed crop",
    style: "independent technology reportage with natural colour and a contemporary, sceptical eye",
    textRule: "Render only the visual scene. Every surface is clean and unmarked; there is no typography, lettering, numbering, logo, interface copy or watermark.",
  },
  blog: {
    format: "wide 16:9 website article hero",
    composition: "one article-specific focal scene with useful negative space and strong left-to-right depth",
    style: "independent magazine-feature photography, composed but not promotional",
    textRule: "Render only the visual scene. Every surface is clean and unmarked; there is no typography, lettering, numbering, logo, interface copy or watermark.",
  },
  newsletter: {
    format: "wide 16:9 AI-news newsletter hero",
    surfaceRule: "Stage one relevant action, point of use or human consequence in a source-supported environment. Keep equipment surfaces plain and unmarked, screens facing away or out of frame, " +
      "and the background quiet. Communicate software and security through plausible context or human consequences, not invented hardware, diagrams or interface panels.",
    composition: "one concrete lead-story scene with a decisive focal subject and no banner, cover or template layout",
    style: "serious technology journalism with believable physical detail and natural colour",
    textRule: "Render only the visual scene. Every surface is clean and unmarked; there is no typography, lettering, numbering, logo, interface copy or watermark.",
  },
  "social-blog": {
    format: "wide 16:9 social-distributed article image",
    composition: "one source-specific consequence, decision or technical action that reads immediately at phone-feed size",
    style: "editorial photography with visible human or physical stakes",
    textRule: "Render only the visual scene. Every surface is clean and unmarked; there is no typography, lettering, numbering, logo, interface copy or watermark.",
  },
  social: {
    format: "square 1:1 social-media editorial image",
    composition: "one uninterrupted photographic scene with one unmistakable focal idea, readable at thumbnail size, and no split-panel, poster, card or infographic layout",
    style: "intelligent modern editorial photography and natural human or physical context",
    surfaceRule: "Use text-resistant staging. For software-led stories only, a small, naturally defocused unbranded monitor or device may show the relevant state " +
      "change as simple, unlabelled light/colour. Make the actual topic clear through its supported setting, point of use or human consequence. " +
      "An invisible software state need not be depicted. No signs, dashboards, labelled diagrams or readable screens.",
    textRule: "Render only the visual scene. Every surface is clean and unmarked; there is no typography, lettering, numbering, logo, interface copy or watermark.",
  },
  quiz: {
    format: "square 1:1 interactive quiz card",
    composition: "clear phone-first hierarchy with the question and exactly four answer choices in distinct balanced panels",
    style: "polished editorial information design, high contrast, generous spacing and highly legible type",
    textRule: "Render the supplied wording exactly. Do not invent, paraphrase, repeat or omit any visible text.",
  },
};

// Hard production constraints shared by every editorial image family. Quiz artwork
// deliberately uses exact supplied text, so it has a separate contract.
const EDITORIAL_SCENE_GUARD = [
  "FIRST-RENDER ACCEPTANCE: depict one unmistakable source-supported subject and one coherent, physically possible action or plausible contextual scene.",
  "No decorative laptops, USB sticks, cables, server racks, badges, ID cards, papers or monitor screens unless essential to the stated story.",
  "When collaboration is the subject, show a credible shared task or consequence; merely sharing a desk does not establish the topic.",
  "Every visible hand has natural finger count, joints, grip, scale and contact with the object; remove hands if not necessary.",
  "Objects must be supported, correctly oriented, connected and resting on believable surfaces; no floating cards, misplaced plugs or impossible hardware.",
  "Use a clean photographic scene, not a cover mock-up, thumbnail template, banner, infographic, caption panel or stock office tableau.",
  "No invented claims, technical results, fabricated events or unrelated background props.",
].join(" ");

const EDITORIAL_TEXT_GUARD = [
  "ABSOLUTE ZERO-TYPOGRAPHY IMAGE: no visible text or text-shaped marks anywhere, including tiny equipment labels.",
  "No letters, numerals, handwriting, pseudo-writing, gibberish, captions, monitor copy, logos, badges, watermarks, signs, stamps or symbols that resemble type.",
  "Prevent text by staging blank unmarked surfaces and screens turned away, dark or out of frame; do not show paper, cards or interfaces with markings.",
].join(" ");

function finalSceneGuard(mode) {
  return mode === "quiz"
    ? "QUIZ EXCEPTION: only the exact supplied question and answer labels may appear; no extra wording, pseudo-text, logos or watermark. Preserve all four choices."
    : `${EDITORIAL_PHOTO_DIRECTION} ${EDITORIAL_SCENE_GUARD} ${mode === "social"
      ? "ABSOLUTE ZERO TYPOGRAPHY: no letters, numbers, pseudo-writing, logos, signs, UI copy or watermarks. If an essential software monitor is visible, show only blurred unmarked colours."
      : EDITORIAL_TEXT_GUARD}`;
}

function compact(value = "", max = 3000) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max).trim()}…` : text;
}

export function getArtworkModelFamily(model = "") {
  const id = String(model || "").toLowerCase();
  if (id.includes("seedream")) return "seedream";
  if (id.includes("recraft")) return "recraft";
  if (id.includes("flux")) return "flux";
  return "generic";
}

function removeNegativePromptSentences(value = "") {
  return String(value || "")
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !/^\s*(?:avoid|do not|don't|never|no\b|without\b|exclude\b|final compliance check)/i.test(sentence))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function specFor(mode) {
  return MODE_SPECS[mode] || MODE_SPECS.podcast;
}

export function buildModelAwareArtworkPrompt({ model, mode = "podcast", creativeDirection = "" } = {}) {
  const family = getArtworkModelFamily(model);
  const spec = specFor(mode);
  const direction = compact(creativeDirection, family === "seedream" ? 2600 : 2200);

  if (family === "flux") {
    const positiveDirection = compact(removeNegativePromptSentences(direction), 1800);
    return [
      `Subject: ${positiveDirection || "a concrete, source-specific artificial-intelligence editorial scene"}`,
      `Action: show a source-specific consequence, decision or credible setting rather than decorative symbolism.`,
      spec.surfaceRule ? `Scene discipline: ${spec.surfaceRule}` : "",
      `Style: ${spec.style}.`,
      `Context: ${spec.format}; ${spec.composition}.`,
      `Output discipline: ${spec.textRule}`,
      `Non-negotiable visual exclusions: ${finalSceneGuard(mode)}`,
    ].filter(Boolean).join("\n");
  }

  if (family === "recraft") {
    return [
      `CORE CONCEPT: ${direction || "a concrete, source-specific artificial-intelligence editorial scene"}`,
      `BACKGROUND AND ENVIRONMENT: use only the real environment supported by the subject; keep it quiet enough for a clear silhouette.`,
      `PRIMARY FRAMING: ${spec.composition}.`,
      spec.surfaceRule ? `SCENE DISCIPLINE: ${spec.surfaceRule}` : "",
      `PHYSICAL DETAIL: believable materials, objects and relationships; avoid generic symbolic filler.`,
      mode === "quiz" ? "LIGHTING: prioritise legibility and contrast." : "LIGHTING: use plausible practical or available light with readable depth.",
      `CAMERA AND FORMAT: ${spec.format}; editorial framing with strong hierarchy.`,
      `MOOD AND STYLE: ${spec.style}.`,
      `OUTPUT: ${spec.textRule}`,
      `NON-NEGOTIABLE EXCLUSIONS: ${finalSceneGuard(mode)}`,
    ].join("\n");
  }

  if (family === "seedream") {
    return [
      `FORMAT: ${spec.format}.`,
      spec.surfaceRule ? `SURFACE AND LAYOUT DISCIPLINE: ${spec.surfaceRule}` : "",
      `MAIN SUBJECT: ${direction || "a concrete, source-specific artificial-intelligence editorial scene"}`,
      `SPATIAL COMPOSITION: ${spec.composition}.`,
      `SUBJECT DETAIL: preserve realistic object identity, materials, proportions and physical relationships.`,
      `LIGHTING AND COLOUR: ${spec.style}; coherent light direction and controlled colour continuity across the whole frame.`,
      `STORY PRIORITY: communicate one clear editorial idea, not a collage of unrelated technology motifs.`,
      `OUTPUT CONSTRAINT: ${spec.textRule}`,
      `NON-NEGOTIABLE EXCLUSIONS: ${finalSceneGuard(mode)}`,
    ].filter(Boolean).join("\n");
  }

  return [
    `${spec.format}.`,
    direction,
    spec.surfaceRule || "",
    spec.composition,
    spec.style,
    spec.textRule,
    finalSceneGuard(mode),
  ].filter(Boolean).join("\n");
}

export function getDefaultArtworkAspectRatio(mode = "podcast") {
  return ["blog", "newsletter", "social-blog"].includes(mode) ? "16:9" : "1:1";
}

export default { buildModelAwareArtworkPrompt, getArtworkModelFamily, getDefaultArtworkAspectRatio };
