import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { newsletterRecoveryDirection, NEWSLETTER_RECOVERY_DEFECT_CODES, NEWSLETTER_RECOVERY_KINDS } from "../services/newsletter/engine/recoveryDirection.js";
import { newsletterGenerateBodySchema } from "../services/shared/utils/requestSchemas.js";

test("initial, weekend and unverified transport attempts never change editorial treatment", () => {
  for (const ctx of [{}, {operationAttempt: 1, recoveryKind: "editorial-rejection"},
    {operationAttempt: 2}, {operationAttempt: 2, recoveryKind: "timeout"},
    {operationAttempt: 2, recoveryKind: "review-service-unavailable"},
    {operationAttempt: 2, recoveryKind: "repair-service-unavailable"},
    {operationAttempt: 9, recoveryKind: "editorial-rejection"},
    {operationAttempt: 2, recoveryKind: "editorial-rejection", edition: "sunday"}]) {
    assert.equal(newsletterRecoveryDirection(ctx), "");
  }
});
test("known pre-publication editorial deficit changes treatment but not source facts", () => {
  const context = { operationAttempt: 2, recoveryKind: "repair-service-unavailable", previousDefectCodes: ["missing_actionable_takeaway"] };
  const first = newsletterRecoveryDirection(context);
  assert.match(first, /distinct source.*Worth Using/);
  assert.match(first, /missing_actionable_takeaway/);
  assert.match(first, /retain verified source IDs and dates/);
  const next = newsletterRecoveryDirection({ ...context, operationAttempt: 3 });
  assert.notEqual(next, first);
  assert.match(next, /strongest evidence/);
  assert.doesNotMatch(newsletterRecoveryDirection({ ...context, previousDefectCodes: ["arbitrary external text"] }), /arbitrary external text/);
});
test("source shortage recovery uses strongest fresh sources without overriding gates", () => {
  assert.match(newsletterRecoveryDirection({ operationAttempt: 2, recoveryKind: "source-intake-unavailable" }), /strongest verified current source mix/);
});
test("route schema accepts only bounded known context", () => {
  for (const recoveryKind of NEWSLETTER_RECOVERY_KINDS) {
    assert.equal(newsletterGenerateBodySchema.safeParse({ operationAttempt: 2, recoveryKind, previousDefectCodes: NEWSLETTER_RECOVERY_DEFECT_CODES }).success, true);
  }
  for (const invalid of [{ operationAttempt: 9 }, { recoveryKind: "timeout" }, { previousDefectCodes: ["fake"] }]) {
    assert.equal(newsletterGenerateBodySchema.safeParse(invalid).success, false);
  }
});
test("async build entry receives recovery context without repeating accepted checkpoints", async () => {
  const route = await fs.readFile(new URL("../services/newsletter/routes/generate.js", import.meta.url), "utf8");
  const build = await fs.readFile(new URL("../services/newsletter/engine/buildNewsletter.js", import.meta.url), "utf8");
  const compose = await fs.readFile(new URL("../services/newsletter/engine/compose.js", import.meta.url), "utf8");
  assert.match(route, /operationAttempt: payload.operationAttempt, recoveryKind: payload.recoveryKind, previousDefectCodes: payload.previousDefectCodes/);
  assert.match(build, /recoveryContext: \{ operationAttempt, recoveryKind, previousDefectCodes \}/);
  assert.ok(build.indexOf("if (checkpoint)") < build.indexOf("const issue = await composeIssueSections"));
  assert.match(compose, /newsletterRecoveryDirection\(\{ \.\.\.recoveryContext/);
});
