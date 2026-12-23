import test from "node:test";
import assert from "node:assert/strict";
import { appendSocialDisclosure, GENERATED_IMAGE_DISCLOSURE, GENERATED_VIDEO_DISCLOSURE, socialPhraseOverlap, SOCIAL_EDITORIAL_GUIDANCE } from "../services/content-quality/socialEditorial.js";

test("disclosure preserves source links and is idempotent", () => {
  const copy = "A verified result. https://example.com/report";
  const actual = appendSocialDisclosure(copy, GENERATED_IMAGE_DISCLOSURE);
  assert.equal(actual, copy + "\n\n" + GENERATED_IMAGE_DISCLOSURE);
  assert.equal(appendSocialDisclosure(actual, GENERATED_IMAGE_DISCLOSURE), actual);
  assert.equal(appendSocialDisclosure(copy, ""), copy);
  assert.throws(() => appendSocialDisclosure(copy, GENERATED_IMAGE_DISCLOSURE, copy.length), { code: "social-disclosure-caption-limit" });
  assert.match(appendSocialDisclosure(copy, GENERATED_VIDEO_DISCLOSURE), /synthetic narration/);
});

test("phrase overlap ignores hashtags, links and provenance footer", () => {
  const body = "A useful test checks whether an automated decision can be reversed by a person before an irreversible outcome arrives.";
  assert.equal(socialPhraseOverlap(body + " #AI https://example.com/a", body + " #Testing https://example.com/b\n\n" + GENERATED_IMAGE_DISCLOSURE), 1);
  assert.equal(socialPhraseOverlap(body, "Short caption"), 0);
  assert.equal(socialPhraseOverlap(body, "An electricity tariff can change the economics of running a compute cluster during periods of high demand."), 0);
  assert.match(SOCIAL_EDITORIAL_GUIDANCE, /Never invent personal experiences/);
});
