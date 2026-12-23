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

import { zernioImageDisclosure, adaptSocialCopy, quizMediaStatus } from "../services/content-quality/socialEditorial.js";
import { buildSocialEditorialFeedback, loadSocialEditorialFeedback } from "../services/content-quality/socialEditorialFeedback.js";
import { buildVerifiedQuoteCard } from "../services/artwork/utils/quoteCard.js";
test("only verified generated assets get documented native disclosure", () => {
  assert.deepEqual(zernioImageDisclosure("instagram", "generated"), {isAiGenerated:true});
  assert.deepEqual(zernioImageDisclosure("pinterest", "generated"), {isAiGenerated:true});
  assert.deepEqual(zernioImageDisclosure("facebook", "generated"), {});
  assert.deepEqual(zernioImageDisclosure("instagram", "deterministic-renderer"), {});
  assert.equal(quizMediaStatus({source:"deterministic-renderer"}), "deterministic-renderer");
  assert.equal(quizMediaStatus({source:"generated"}), "generated");
  assert.equal(quizMediaStatus({}), "unknown");
});
test("platform copy foregrounds an independent practical step without rewriting it", () => {
  const copy = "AI forecasts can be misleading.\n\nCompare forecasts with observed results.\n\n#AI";
  assert.equal(adaptSocialCopy(copy,{platform:"instagram",laneKey:"tuesday"}),"Compare forecasts with observed results.\n\nAI forecasts can be misleading.\n\n#AI");
  assert.equal(adaptSocialCopy(copy,{platform:"facebook",laneKey:"tuesday"}),copy);
  assert.equal(adaptSocialCopy(copy,{platform:"instagram",laneKey:"monday"}),copy);
});
test("qualified current performance evidence is advisory; stale and partial evidence ignored", async () => {
  const now=Date.parse("2026-12-23T00:00:00Z");
  const sample = {
    auditType: "social-performance", updatedAt: "2026-12-02",
    editorialQuality: { status: "measured", sourceComplete: true, period: { toDate: "2026-11-30" },
      socialAssociations: [{ platform: "instagram", format: "reel", sampleSize: 12, perCohort: 4,
        higherEngagement: { openingWordsMean: 5 }, lowerEngagement: { openingWordsMean: 12 } }] }
  };
  assert.match(buildSocialEditorialFeedback(sample,{kind:"video",now}),/more concise/);
  assert.equal(buildSocialEditorialFeedback(sample,{kind:"image",now}),"");
  assert.equal(buildSocialEditorialFeedback(sample,{kind:"video",now:Date.parse("2027-04-01")}),"");
  assert.equal(buildSocialEditorialFeedback({...sample,editorialQuality:{...sample.editorialQuality,status:"partial"}},{kind:"video",now}),"");
  assert.equal(await loadSocialEditorialFeedback("video",{read:async()=>{throw Error("unavailable")}}),"");
});
test("quote card preserves the exact verified words and escapes HTML", () => {
  const html=buildVerifiedQuoteCard({quote:"A < B & C",author:"A. Author"});
  assert.match(html, /A &lt; B &amp; C/);
  assert.match(html,/A\. Author/);
  assert.throws(()=>buildVerifiedQuoteCard({quote:"",author:"A"}));
});
