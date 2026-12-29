import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summariseAffiliateActivation } from "../scripts/verifyAffiliateProduction.js";
import { parseEnvLines, validateEnvEntries } from "../scripts/koyebEnvDoctor.js";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const expected = [
  "IMPACT_ACCOUNT_SID={{secret.Impact_Account_SID}}",
  "IMPACT_AUTH_TOKEN={{secret.Impact_Auth_Token}}",
];

test("activation release adds exactly the two existing secret references", () => {
  const workflow = read(".github/workflows/koyeb-deployment-watch.yml");
  const step = workflow.split("      - name: Bind the authorised Impact affiliate secrets")[1].split("      - name:")[0];
  assert.match(step, /github\.event_name == 'workflow_run'/);
  assert.match(step, /startsWith\(github\.event\.workflow_run\.head_commit\.message, 'Activate Impact affiliate secrets'\)/);
  assert.match(step, /git ls-remote origin refs\/heads\/main/);
  assert.match(step, /git rev-parse HEAD/);
  assert.deepEqual([...step.matchAll(/--env '([^']+)'/g)].map((match) => match[1]), expected);
  assert.match(step, /koyeb services update "\$KOYEB_SERVICE"/);
  assert.match(step, />\/dev\/null 2>&1/);
  assert.match(workflow, /scripts\/verifyAffiliateProduction\.js/);
});

test("both durable Koyeb templates preserve the case-sensitive secret bindings", () => {
  for (const file of ["config/koyeb.production.env.template", "config/koyeb.production.env.example"]) {
    const lines = read(file).split("\n").filter((line) => /^IMPACT_/.test(line));
    assert.deepEqual(lines.map((line) => line.replaceAll(" ", "")), expected);
    assert.deepEqual(validateEnvEntries(parseEnvLines(lines.join("\n")).entries), []);
  }
});

test("production probe proves runtime configuration but never exposes credentials or URLs", () => {
  const status = {
    configured: true, impactConfigured: true, enabled: true, websiteReleaseEnabled: false,
    courses: 42, pending_links: 42, generated_links: 0, uncertain_links: 0,
    programmes: [{ provider: "udemy", approval_status: "reported_approved", deep_link_status: "unverified",
      tracking_url: "https://example.invalid/private" }],
    token: "test-secret-not-for-logs",
  };
  const report = summariseAffiliateActivation(status);
  assert.equal(report.ok, true);
  assert.equal(report.programmeConfirmed, false);
  assert.equal(report.pendingLinks, 42);
  assert.doesNotMatch(JSON.stringify(report), /test-secret|example\.invalid/);
  assert.equal(summariseAffiliateActivation({ ...status, impactConfigured: false }).ok, false);
  assert.equal(summariseAffiliateActivation({ ...status, websiteReleaseEnabled: true }).ok, false);
  assert.equal(summariseAffiliateActivation({ ...status, courses: 0 }).ok, false);
  assert.equal(summariseAffiliateActivation({
    ...status, programmes: [{ provider: "udemy", approval_status: "active", deep_link_status: "allowed" }],
  }).programmeConfirmed, true);
});
