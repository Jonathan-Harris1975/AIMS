import test from "node:test";
import assert from "node:assert/strict";
import { runBookFeatureAssessment } from "../services/outreach/bookFeature/run.js";

function fixture({ unavailable = false, capped = false, mode = "controlled_test", hasPrior = false, recipients = ["test@example.org"] } = {}) {
  const now = new Date("2026-12-08T09:00:00.000Z");
  const recorded = { queue: [], finish: [], reports: [] };
  const organisations = ["first.example", "second.example"].map((officialDomain) => ({
    officialDomain, status: "verified", verifiedAt: now.toISOString(), evidence: [],
  }));
  const qualifications = organisations.map((identity, n) => ({
    candidateId: "candidate-" + n, name: "Public organisation", identity, gates: { evidence: true, campaign: true }, score: 85,
  }));
  const repository = {
    mode: async () => ({ effective: mode, testRecipients: recipients, perRunCap: 1, dailyCap: 1, approvalActor: "operator",
      version: 3, killSwitch: mode === "assessment" }),
    d1: { query: async (_sql, args) => {
      assert.deepEqual(args, [3]);
      return { results: hasPrior ? [{ existing: 1 }] : [] };
    } },
    campaign: async () => ({ id: "campaign" }), claimOccurrence: async () => ({ id: "occurrence" }),
    renewOccurrence: async () => true, assertOccurrenceOwned: async () => true,
    recordCandidateEvidence: async () => ({ recorded: 2 }), persistQualifications: async () => ({ persisted: 2 }),
    persistEligibleContacts: async () => ({ persisted: 1, contacts: [{ email: "editor@example.org" }] }),
    queueControlledTest: async (input) => {
      recorded.queue.push(input);
      if (capped) throw Object.assign(new Error("daily cap reached"), { code: "BOOK_FEATURE_DAILY_CAP" });
      return { duplicate: false, outbox: { id: "controlled-outbox" } };
    },
    finishOccurrence: async (_lease, status, meta) => recorded.finish.push({ status, ...meta }),
  };
  return { recorded, options: {
    now, repository, resolveBook: async () => ({ book: { title: "Fixture", ebookId: 1 }, selection: {} }),
    analyse: async () => ({ candidates: [], sourcePages: [], sha256: "fixture" }),
    analyseEntities: async () => ({ entities: [] }),
    researchOrganizations: async () => ({ sources: [{ status: unavailable ? "unavailable" : "source_leads_found_unverified" }] }),
    verifyOrganizations: async () => ({ organisations, verified: organisations.length }), qualifyOrganizations: () => qualifications,
    discoverContacts: async () => ({ contacts: [{}] }), draftAndReview: async () => ({ status: "qa_passed", version: 1 }),
    persist: async (_bucket, key, payload) => { if (key.includes("/campaigns/")) recorded.reports.push(payload); },
  } };
}

test("a scheduled Book Feature assessment in controlled-test mode skips without queueing", async () => {
  const { recorded, options } = fixture();
  const result = await runBookFeatureAssessment(options);
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(result.queued, 0);
  assert.equal(result.dispatched, 0);
  assert.equal(recorded.queue.length, 0);
  assert.equal(recorded.reports.length, 0);
});

test("Book Feature saves complete evidence without queueing above the authorised run cap", async () => {
  const { recorded, options } = fixture();
  const result = await runBookFeatureAssessment({ ...options, allowControlledTestQueue: true });
  assert.equal(result.ok, true);
  assert.equal(result.qaPassed, 2);
  assert.equal(result.queued, 1);
  assert.equal(result.status, "completed");
  assert.equal(recorded.finish[0].status, "completed");
  assert.equal(result.dispatched, 0);
  assert.equal(recorded.queue.length, 1);
  assert.equal(recorded.queue[0].expectedConfigurationVersion, 3);
  const report = recorded.reports[0];
  assert.equal(report.status, "controlled_test_queued");
  assert.equal(report.queueResults[1].reason, "BOOK_FEATURE_RUN_CAP");
  assert.doesNotMatch(JSON.stringify(report.queueResults), /test@example\.org/);
});

test("Book Feature records a changed daily cap as a deferral, not a failed assessment or delivered email", async () => {
  const { recorded, options } = fixture({ capped: true });
  const result = await runBookFeatureAssessment({ ...options, allowControlledTestQueue: true });
  assert.equal(result.ok, true);
  assert.equal(result.queued, 0);
  assert.equal(result.dispatched, 0);
  assert.equal(recorded.queue.length, 1);
  assert.equal(recorded.reports[0].queueResults[0].reason, "BOOK_FEATURE_DAILY_CAP");
});

test("Book Feature stores an incomplete discovery report and does not queue a controlled send", async () => {
  const { recorded, options } = fixture({ unavailable: true });
  const result = await runBookFeatureAssessment({ ...options, allowControlledTestQueue: true });
  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(result.discoveryFailures, 1);
  assert.equal(result.reason, "book_feature_discovery_incomplete");
  assert.equal(recorded.queue.length, 0);
  assert.equal(recorded.reports[0].status, "assessment_discovery_incomplete");
  assert.equal(recorded.finish[0].status, "failed");
});

test("a regular Book Feature assessment cannot bypass a prior controlled item or malformed approval", async () => {
  for (const [fixtureOptions, reason] of [
    [{ hasPrior: true }, "controlled_item_already_recorded"],
    [{ recipients: ["first@example.org", "second@example.org"] }, "controlled_test_not_authorised"],
  ]) {
    const { recorded, options } = fixture(fixtureOptions);
    const result = await runBookFeatureAssessment({ ...options, allowControlledTestQueue: true });
    assert.equal(result.skipped, true);
    assert.equal(result.reason, reason);
    assert.equal(recorded.queue.length + recorded.reports.length, 0);
  }
});

test("assessment mode still prepares evidence without queueing or dispatching", async () => {
  const { recorded, options } = fixture({ mode: "assessment" });
  const result = await runBookFeatureAssessment(options);
  assert.equal(result.ok, true);
  assert.equal(result.dispatched, 0);
  assert.equal(result.queued, 0);
  assert.equal(recorded.reports[0].status, "assessment_qa_passed");
});

test("Book Feature retains complete extraction evidence and bounds entity analysis", async () => {
  const { recorded, options } = fixture({ mode: "assessment" });
  const candidates = Array.from({ length: 121 }, (_, index) => ({ name: `Candidate ${index}` }));
  options.analyse = async () => ({ candidates, sourcePages: [], sha256: "fixture" });
  options.analyseEntities = async (shortlist) => {
    assert.deepEqual(shortlist, candidates.slice(0, 120));
    return { entities: [] };
  };
  options.repository.recordCandidateEvidence = async (_id, _sha, extracted) => {
    assert.deepEqual(extracted, candidates);
    return { recorded: extracted.length };
  };

  const result = await runBookFeatureAssessment(options);
  assert.equal(result.ok, true);
  assert.deepEqual(result.candidateSelection, { extracted: 121, selected: 120, deferred: 1 });
  assert.deepEqual(recorded.reports[0].candidateSelection, result.candidateSelection);
  assert.deepEqual(recorded.reports[0].candidates, candidates);
  assert.equal(recorded.queue.length, 0);
});


test("Book Feature persists the failing assessment stage without retaining private error messages", async () => {
  const { recorded, options } = fixture({ mode: "assessment" });
  options.analyse = async () => { throw new Error("private manuscript diagnostic"); };
  await assert.rejects(runBookFeatureAssessment(options), /private manuscript diagnostic/);
  assert.equal(recorded.finish[0].status, "blocked");
  assert.equal(recorded.finish[0].errorCode, "assessment_failed_manuscript_analysis");
  assert.doesNotMatch(JSON.stringify(recorded.finish), /private manuscript diagnostic/);
  assert.equal(recorded.queue.length, 0);
});

test("Book Feature keeps a structured provider error code and records no dispatch", async () => {
  const { recorded, options } = fixture({ mode: "assessment" });
  options.researchOrganizations = async () => { throw Object.assign(new Error("private source detail"), { code: "PROVIDER_UNAVAILABLE" }); };
  await assert.rejects(runBookFeatureAssessment(options), /private source detail/);
  assert.equal(recorded.finish[0].status, "blocked");
  assert.equal(recorded.finish[0].errorCode, "PROVIDER_UNAVAILABLE");
  assert.equal(recorded.queue.length, 0);
});
