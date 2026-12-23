// Shared social editorial integrity checks. These are not AI-authorship detectors.
export const SOCIAL_EDITORIAL_GUIDANCE = [
  "Add editorial value: a specific implication, limitation, comparison or decision grounded in the supplied evidence.",
  "Distinguish verified facts from examples, projections and editorial judgement. Never invent personal experiences, testimonials, quotations or results.",
  "Avoid recycled openings, slogan-like conclusions, engagement bait and superficial synonym swapping. Retain exact quotations, source links and factual qualifications.",
  "Choose a visual treatment that explains the subject. Synthetic scenes are illustrations, never evidence of an actual person or event.",
].join("\n");

export const GENERATED_IMAGE_DISCLOSURE = "AI-generated editorial illustration.";
export const GENERATED_VIDEO_DISCLOSURE = "AI-generated media; illustrative scenes and synthetic narration.";

// Idempotent for retries. Never truncate evidence or a link to fit a disclosure.
export function appendSocialDisclosure(content, disclosure, maxCharacters = Infinity) {
  const text = String(content ?? "").trim();
  if (!text || !disclosure) return text;
  const result = text.split(/\r?\n/).some(line => line.trim() === disclosure)
    ? text : text + "\n\n" + disclosure;
  if (result.length > maxCharacters) {
    const error = new Error("Social caption exceeds its character limit with the required media disclosure.");
    error.code = "social-disclosure-caption-limit";
    error.statusCode = 422;
    throw error;
  }
  return result;
}

// Phrase overlap, not a claim of semantic equivalence or automated authorship.
// Ignore URL/hashtag boilerplate and disclosure footers.
function shingles(content) {
  const text = String(content ?? "").normalize("NFKC").toLowerCase()
    .replaceAll(GENERATED_IMAGE_DISCLOSURE.toLowerCase(), "")
    .replaceAll(GENERATED_VIDEO_DISCLOSURE.toLowerCase(), "")
    .replace(/https?:\/\/\S+|#[\p{L}\p{N}_]+/gu, " ");
  const words = text.match(/[\p{L}\p{N}]+/gu) || [];
  if (words.length < 12) return new Set();
  return new Set(words.slice(0, -2).map((_, i) => words.slice(i, i + 3).join(" ")));
}

export function socialPhraseOverlap(left, right) {
  const a = shingles(left), b = shingles(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const phrase of a) if (b.has(phrase)) shared++;
  return shared / (a.size + b.size - shared);
}

export function zernioImageDisclosure(platform, imageStatus) {
  return imageStatus === "generated" && ["instagram", "pinterest"].includes(platform) ? { isAiGenerated: true } : {};
}

// Preserve every approved sentence; move only a standalone practical paragraph
// to the front for Instagram's action-led audience. Locked formats stay intact.
export function adaptSocialCopy(content, { platform, laneKey } = {}) {
  const text = String(content || "");
  if (platform !== "instagram" || !["tuesday", "wednesday", "thursday", "friday"].includes(laneKey)) return text;
  const paragraphs = text.split(/\n\s*\n/);
  const index = paragraphs.findIndex((p, i) => i > 0 &&
    /^(?:Check|Compare|Measure|Test|Review|Record|Ask|Verify)\s+[a-z]/.test(p) &&
    !/https?:|#|["“”]|\b(?:this|that|these|those|above|earlier|it|they|them|former|latter)\b/i.test(p) &&
    /^[^\n]+[.!?]$/.test(p));
  return index < 1 ? text : [paragraphs[index], ...paragraphs.filter((_, i) => i !== index)].join("\n\n");
}
export function quizMediaStatus(artwork = {}) {
  if (artwork.source === "deterministic-renderer") return "deterministic-renderer";
  return artwork.imageStatus || (artwork.source === "generated" ? "generated" : "unknown");
}
