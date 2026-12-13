import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { __digitalGrowthAnalysisTestHooks } from "../audits/utils/digitalGrowthAnalysis.js";
import {
  __websiteAuditCouncilTestHooks,
  buildWebsiteAuditHtml,
  runWebsiteAuditCouncil,
  WEBSITE_AUDIT_COUNCIL_MEMBERS,
  evaluateWebsiteAuditStageHealth,
  enforceCouncilInvariants,
} from "../audits/utils/websiteAuditCouncil.js";
import { buildAuditCallbackDiagnostics } from "../audits/utils/auditCallbackDiagnostics.js";

const completedStages = {
  digitalGrowth: {
    status: "completed",
    reportJsonUrl: "https://example.test/digital/report.json",
    analysis: {
      auditCompletionState: "Complete",
      scorecard: { trafficGrowth: { score: 7 } },
      overallVerdict: "The evidence-led Digital Growth audit completed.",
      findings: [{ findingId: "DG-1", title: "Finding", exactRemediation: "Fix it" }],
    },
  },
  seoAeoGeo: {
    status: "completed",
    reportJsonUrl: "https://example.test/seo/report.json",
    auditCompletionState: "Complete",
    analysis: {
      auditCompletionState: "Complete",
      scoreTable: { technicalSeo: 7 },
      overallVerdict: "The evidence-led SEO audit completed.",
      rankedIssueLedger: [{ issueId: "SEO-1", issue: "Finding", exactRemediation: "Fix it" }],
    },
    coverage: { auditCompletionState: "Complete", pageFamilyCoverage: [{ pageType: "homepage", coveragePercent: 100 }] },
  },
  mobileUx: {
    status: "completed",
    reportJsonUrl: "https://example.test/mobile/report.json",
    hardGateBlocked: false,
    mobileQualityScore: 86,
    screenshotCount: 12,
    coverage: { auditCompletionState: "Complete", complete: true },
  },
};

test("three failed source stages can never produce a complete synthesis", () => {
  const stageReports = {
    digitalGrowth: { status: "failed", jobError: { message: "schema failure" }, workflowRunUrl: "https://example.test/digital" },
    seoAeoGeo: { status: "failed", jobError: { message: "exit code 1" }, workflowRunUrl: "https://example.test/seo" },
    mobileUx: { status: "failed", jobError: { message: "browser failed" }, workflowRunUrl: "https://example.test/mobile" },
  };
  const health = evaluateWebsiteAuditStageHealth(stageReports);
  assert.equal(health.ok, false);
  assert.equal(health.failures.length, 3);

  const council = enforceCouncilInvariants({
    synthesisState: "Complete",
    executiveSummary: "Everything is fine.",
    scorecard: {
      trafficGrowth: { score: 9, status: "Scored", basis: "partial" },
      technicalSeo: { score: 9, status: "Scored", basis: "partial" },
      mobileUx: { score: 9, status: "Scored", basis: "partial" },
      councilConfidence: { score: 9, status: "Scored", basis: "partial" },
    },
    blockers: [],
    unifiedFindings: [],
    masterIssueLedger: [],
    councilRecord: { unresolvedVerificationItems: [], rejectedAssumptions: [] },
    definitionOfDone: [],
  }, stageReports);

  assert.equal(council.synthesisState, "Incomplete");
  assert.equal(council.blockers.length, 3);
  assert.equal(council.scorecard.trafficGrowth.score, null);
  assert.equal(council.scorecard.technicalSeo.score, null);
  assert.equal(council.scorecard.mobileUx.score, null);
  assert.ok(council.scorecard.councilConfidence.score <= 3);
  assert.equal(council.councilRecord.unresolvedVerificationItems.length, 3);
});

test("all complete source stages satisfy the evidence contract", () => {
  const health = evaluateWebsiteAuditStageHealth(completedStages);
  assert.equal(health.ok, true);
  assert.equal(health.failures.length, 0);
});

test("a completed mobile audit with a blocked release gate remains complete and uses its source score", () => {
  const stageReports = {
    ...completedStages,
    mobileUx: {
      ...completedStages.mobileUx,
      hardGateBlocked: false,
      releaseVerdict: "BLOCKED",
      mobileQualityScore: 71.7,
    },
  };

  const health = evaluateWebsiteAuditStageHealth(stageReports);
  assert.equal(health.ok, true);

  const council = __websiteAuditCouncilTestHooks.normaliseCouncil({
    synthesisState: "Complete",
    executiveSummary: "Complete evidence.",
    scorecard: {
      mobileUx: { score: 10, status: "Scored", basis: "model guess" },
      councilConfidence: { score: 8, status: "Scored", basis: "complete" },
    },
    blockers: [],
    councilRecord: {},
  }, stageReports);

  assert.equal(council.synthesisState, "Complete");
  assert.equal(council.scorecard.mobileUx.score, 7.2);
  assert.equal(council.scorecard.mobileUx.status, "Scored - Release Hard Gate Blocked");
  assert.ok(council.blockers.some((item) => String(item.blocker || item).includes("Mobile UX release hard gate blocked")));
});


test("Council preserves December source scores, blocks release and excludes KDP", () => {
  const stages = {
    ...completedStages,
    seoAeoGeo: { ...completedStages.seoAeoGeo, analysis: { ...completedStages.seoAeoGeo.analysis,
      scoreTable: { seo: { score: 95 }, aeo: { score: 69 }, geo: { score: 95 }, entityAuthority: { score: 85 }, conversionSupport: { score: 100 } } } },
    mobileUx: { ...completedStages.mobileUx, mobileQualityScore: 92.5, releaseVerdict: "BLOCKED" },
  };
  const result = __websiteAuditCouncilTestHooks.normaliseCouncil({
    synthesisState: "Complete", executiveSummary: "Source evidence is complete.", scorecard: {
      technicalSeo: { score: 1 }, aeo: { score: 1 }, geo: { score: 1 }, entityAuthority: { score: 1 },
      internalLinkingIa: { score: 1 }, structuredData: { score: 1 }, ebookSalesPath: { score: 1 },
      linkConversionRouteIntegrity: { score: 1 }, councilConfidence: { score: 8.5 },
    }, topActions: [
      { actionId: "DG-008", exactChange: "Export KDP sales data" },
      { actionId: "DG-001", exactChange: "Install analytics tracking because the export was missing" },
      { actionId: "JH-DELIVERY-001", exactChange: "Remove noindex from /contact/thanks" },
      { actionId: "MUX-001", exactChange: "Fix hamburger navigation" },
    ], councilRecord: {},
  }, stages);
  assert.equal(result.scorecard.technicalSeo.score, 9.5);
  assert.equal(result.scorecard.aeo.score, 6.9);
  assert.equal(result.scorecard.geo.score, 9.5);
  assert.equal(result.scorecard.entityAuthority.score, 8.5);
  assert.equal(result.scorecard.mobileUx.score, 9.3);
  assert.equal(result.scorecard.councilConfidence.score, 8.5);
  assert.equal(result.scorecard.ebookSalesPath, undefined);
  assert.equal(result.scorecard.internalLinkingIa.score, null);
  assert.equal(result.scorecard.structuredData.score, null);
  assert.equal(result.scorecard.linkConversionRouteIntegrity.score, null);
  assert.equal(result.targetAssessment.areas.find(row => row.key === "mobileUx").meetsTarget, false);
  assert.equal(result.targetAssessment.overallMeetsTarget, false);
  assert.deepEqual(result.topActions.map(row => row.actionId), ["DG-001", "MUX-001"]);
  assert.equal(result.topActions[0].confidence, "Needs Verification");
  assert.match(result.topActions[0].exactChange, /Missing exports are not proof/);
});

test("completed SEO status is rejected when report.json contains no machine-readable analysis", () => {
  const health = evaluateWebsiteAuditStageHealth({
    ...completedStages,
    seoAeoGeo: {
      status: "completed",
      reportJsonUrl: "https://example.test/seo/report.json",
      auditCompletionState: "Complete",
      coverage: { auditCompletionState: "Complete", pageFamilyCoverage: [] },
    },
  });
  assert.equal(health.ok, false);
  assert.match(health.failures[0].reason, /coverage ledger is empty/i);
  assert.match(health.failures[0].reason, /machine-readable analysis is empty/i);
});

test("a completed callback cannot pass synthesis when the advertised report JSON was not readable", () => {
  const health = evaluateWebsiteAuditStageHealth({
    ...completedStages,
    digitalGrowth: {
      ...completedStages.digitalGrowth,
      artifactLoadDiagnostics: {
        artefacts: { reportJson: { loaded: false } },
        required: { ready: false },
      },
    },
  });
  assert.equal(health.ok, false);
  assert.match(health.failures[0].reason, /report\.json was not readable/i);
  assert.match(health.failures[0].reason, /artefact set was not fully readable/i);
});

test("Digital Growth summary metadata is retained for a precise controlled-failure report", () => {
  const compact = __websiteAuditCouncilTestHooks.compactDigital({
    status: "completed",
    reportJsonUrl: "https://example.test/report.json",
    summary: {
      auditCompletionState: "Complete",
      scorecard: { trafficGrowth: { score: 7 } },
      overallVerdict: "Evidence was produced.",
      topActions: ["Repair the hand-off."],
    },
  });
  assert.equal(compact.analysisCompletionState, "Complete");
  assert.equal(compact.scorecard.trafficGrowth.score, 7);
  assert.equal(compact.overallVerdict, "Evidence was produced.");
  assert.deepEqual(compact.topActions, ["Repair the hand-off."]);
});

test("empty council JSON is not substantive and cannot become a complete final report", () => {
  const normalised = __websiteAuditCouncilTestHooks.normaliseCouncil({}, completedStages);
  assert.equal(normalised.synthesisState, "Incomplete");
  assert.equal(__websiteAuditCouncilTestHooks.councilHasRequiredSubstance(normalised), false);
});

test("digital growth normaliser accepts nested and aliased model output", () => {
  const result = __digitalGrowthAnalysisTestHooks.normaliseAnalysis({
    result: {
      analysis: {
        completionState: "Complete",
        scores: { traffic: { score: 7, basis: "Observed routes" } },
        issues: [{ id: "DG-X", issue: "Weak CTA", action: "Add a CTA", route: "/" }],
        executiveSummary: { priorities: ["Add a CTA"] },
      },
    },
  });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].findingId, "DG-X");
  assert.equal(result.executiveSummary.top10Actions[0], "Add a CTA");
  assert.equal(result.scorecard.trafficGrowth.score, 7);
});

test("missing measurements remain unscored without promoting incomplete technical evidence", () => {
  const analysis = __digitalGrowthAnalysisTestHooks.normaliseAnalysis({
    auditCompletionState: "Incomplete",
    scorecard: { trafficGrowth: { score: 2, rationale: "Analytics absent" }, llmDiscoverability: { score: 7, rationale: "Observed markup" } },
    findings: [{ findingId: "DG-1", title: "Missing crawl" }],
  });
  const scoped = __digitalGrowthAnalysisTestHooks.applyMeasurementScope(analysis, {
    measurementAvailability: { analyticsExportSupplied: false, salesDataSupplied: false },
    coverage: [{ route: "/", status: "failed" }],
  });
  assert.equal(scoped.auditCompletionState, "Incomplete");
  for (const key of ["trafficGrowth", "newsletterSignUpRate", "podcastClickThroughs"]) assert.equal(scoped.scorecard[key].score, null);
  assert.equal(scoped.scorecard.ebookSalesMaximisation, undefined);
  assert.equal(scoped.assessmentScope.measurementAvailability.salesDataSupplied, undefined);
  assert.equal(scoped.scorecard.llmDiscoverability.score, 7);
  assert.equal(scoped.assessmentScope.coverage[0].status, "failed");
});

test("supplied measurements preserve model assessment while retaining source coverage", () => {
  const analysis = __digitalGrowthAnalysisTestHooks.normaliseAnalysis({
    auditCompletionState: "Complete", scorecard: { trafficGrowth: { score: 6, rationale: "Supplied metrics" } }, findings: [{ title: "CTA" }],
  });
  const scoped = __digitalGrowthAnalysisTestHooks.applyMeasurementScope(analysis, {
    measurementAvailability: { analyticsExportSupplied: true }, priorityPages: [{ route: "/" }],
  });
  assert.equal(scoped.scorecard.trafficGrowth.score, 6);
  assert.deepEqual(scoped.assessmentScope.reviewedPriorityRoutes, ["/"]);
  assert.equal(scoped.auditCompletionState, "Complete");
});

test("digital growth completes deterministically when AI JSON is unusable but retained crawl evidence is substantive", () => {
  const result = __digitalGrowthAnalysisTestHooks.normaliseAnalysis(
    { response: { prose: "No schema" } },
    {
      fallbackEvidence: {
        baseUrl: "https://example.test",
        inventory: { repoRouteCount: 1 },
        priorityPages: [{ route: "/" }],
        heuristicIssues: [{ id: "H-1", title: "CTA missing", remediation: "Add CTA" }],
      },
    }
  );
  assert.equal(result.auditCompletionState, "Complete");
  assert.equal(result.diagnostics.fallbackUsed, true);
  assert.equal(result.diagnostics.completionMode, "deterministic-evidence");
  assert.equal(result.findings[0].findingId, "H-1");
});

test("digital growth deterministic fallback remains incomplete when no site evidence exists", () => {
  const result = __digitalGrowthAnalysisTestHooks.deterministicAnalysisFallback(
    { baseUrl: "https://example.test", heuristicIssues: [] },
    "model unavailable"
  );
  assert.equal(result.auditCompletionState, "Incomplete");
  assert.equal(result.diagnostics.completionMode, "controlled-failure");
});

test("digital growth evidence bundle is bounded before model dispatch", () => {
  const payload = {
    allRoutes: Array.from({ length: 400 }, (_, index) => ({ route: `/route-${index}`, body: "x".repeat(3000) })),
    heuristicIssues: Array.from({ length: 200 }, (_, index) => ({ id: index, evidence: "y".repeat(4000) })),
    repoSignals: Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`key${index}`, Array.from({ length: 100 }, () => "z".repeat(500))])),
  };
  const compact = __digitalGrowthAnalysisTestHooks.compactPayload(payload);
  const bounded = __digitalGrowthAnalysisTestHooks.enforcePayloadBudget(compact, 30000);
  assert.ok(JSON.stringify(bounded).length < 50000);
  assert.ok(bounded.allRoutes.length <= 50);
});

test("authoritative crawl facts retain late newsletter links and schema through prompt compaction", () => {
  const payload = {
    priorityPages: [{route:"/",status:200,schemaTypes:["Person","Organization","WebSite"],
      ctas:[...Array.from({length:20},(_,i)=>({label:`Menu ${i}`,href:`/nav/${i}`})),
        {label:"Get the glossary",href:"https://example.test/newsletter/"}]}],
    repoSignals:{large:"x".repeat(10000)},
  };
  const compact = __digitalGrowthAnalysisTestHooks.compactPayload(payload);
  const bounded = __digitalGrowthAnalysisTestHooks.enforcePayloadBudget(compact, 2000);
  const context = __digitalGrowthAnalysisTestHooks.assessmentContext(bounded);
  assert.deepEqual(context.observedPageFacts[0].schemaTypes,["Person","Organization","WebSite"]);
  assert.equal(context.observedPageFacts[0].ctaCount,21);
  assert.deepEqual(context.observedPageFacts[0].journeyLinks,[{label:"Get the glossary",href:"https://example.test/newsletter/"}]);
  assert.ok(!JSON.stringify(context.observedPageFacts).includes("depth limit"));
  const council = __websiteAuditCouncilTestHooks.compactDigital({priorityPages:payload.priorityPages});
  assert.deepEqual(council.observedPageFacts,context.observedPageFacts);
});

test("pipeline source enforces RAMS-before-cleanup and retains evidence on failure", () => {
  const source = fs.readFileSync("audits/utils/websiteAuditPipeline.js", "utf8");
  const dispatchAt = source.indexOf("ramsDispatch = await dispatchWebsiteAuditToRams");
  const completedGateAt = source.indexOf('if (ramsDispatch.status !== "completed")', dispatchAt);
  const cleanupAt = source.indexOf("cleanupResult = await cleanupWebsiteSources", dispatchAt);
  assert.ok(dispatchAt > 0);
  assert.ok(completedGateAt > dispatchAt);
  assert.ok(cleanupAt > completedGateAt);
  assert.match(source, /if \(parent.linkedRecovery\) return \{ deleted: \[\], remaining: \[\], attempts: 0, retained: true \}/);
  assert.match(source, /return strictTemporaryCleanup\(parent.tempPrefix \|\| websitePipelineTempPrefix\(parent.sessionId\)\)/);
  assert.match(source, /RAMS dispatch is prohibited until all required source audit stages complete/);
  assert.match(source, /retained-for-diagnosis-and-rerun/);
  assert.match(source, /phase: "controlled-audit-failure"/);
  assert.match(source, /failJob\(WEBSITE_PIPELINE_JOB_TYPE, parentSessionId, incompleteError/);
});

test("fallback council itself is invariant-safe", () => {
  const result = __websiteAuditCouncilTestHooks.deterministicFallback({
    digitalGrowth: { status: "failed", jobError: "failed" },
    seoAeoGeo: { status: "failed", jobError: "failed" },
    mobileUx: { status: "failed", jobError: "failed" },
  }, "council unavailable");
  assert.equal(result.synthesisState, "Incomplete");
  assert.equal(result.blockers.length, 3);
});


test("deterministic fallback converts SEO scores from 0-100 into the unified 1-10 scale", () => {
  const result = __websiteAuditCouncilTestHooks.deterministicFallback({
    digitalGrowth: completedStages.digitalGrowth,
    seoAeoGeo: {
      ...completedStages.seoAeoGeo,
      analysis: {
        ...completedStages.seoAeoGeo.analysis,
        scoreTable: { technicalSeo: { score: 72 }, aeo: { score: 64 }, geo: { score: 81 } },
      },
    },
    mobileUx: completedStages.mobileUx,
  }, "council unavailable");
  assert.equal(result.synthesisState, "Incomplete");
  assert.equal(result.synthesisMode, "deterministic-fallback");
  assert.equal(result.scorecard.technicalSeo.score, 7.2);
  assert.equal(result.scorecard.aeo.score, 6.4);
  assert.equal(result.scorecard.geo.score, 8.1);
});


test("callback diagnostics retain the exact failing step, exit code and workflow log tail", () => {
  const diagnostics = buildAuditCallbackDiagnostics({
    status: "failed",
    message: "workflow failed",
    failedStep: "Run forensic audit",
    exitCode: 1,
    sourceRevisionSha: "abcdef123456",
    workflowLogTail: "Traceback: exact failure",
  }, { workflowRunUrl: "https://example.test/run/1" });

  assert.equal(diagnostics.workflowRunUrl, "https://example.test/run/1");
  assert.equal(diagnostics.failedStep, "Run forensic audit");
  assert.equal(diagnostics.exitCode, 1);
  assert.equal(diagnostics.workflowLogTail, "Traceback: exact failure");
});

test("stage health uses retained callback diagnostics when the job error is absent", () => {
  const health = evaluateWebsiteAuditStageHealth({
    ...completedStages,
    seoAeoGeo: {
      status: "failed",
      callbackDiagnostics: {
        failedStep: "Run SEO audit",
        exitCode: 1,
        workflowRunUrl: "https://example.test/seo-run",
      },
    },
  });
  assert.equal(health.ok, false);
  assert.match(health.failures[0].reason, /Run SEO audit/);
  assert.match(health.failures[0].reason, /Exit code: 1/);
  assert.equal(health.failures[0].workflowRunUrl, "https://example.test/seo-run");
});

test("raw AI responses are retained with an explicit truncation signal", () => {
  const old = process.env.DIGITAL_GROWTH_RAW_RESPONSE_MAX_CHARS;
  process.env.DIGITAL_GROWTH_RAW_RESPONSE_MAX_CHARS = "10";
  try {
    const retained = __digitalGrowthAnalysisTestHooks.retainedRawResponse("1234567890ABC");
    assert.equal(retained.value, "1234567890");
    assert.equal(retained.originalCharacters, 13);
    assert.equal(retained.truncated, true);
  } finally {
    if (old === undefined) delete process.env.DIGITAL_GROWTH_RAW_RESPONSE_MAX_CHARS;
    else process.env.DIGITAL_GROWTH_RAW_RESPONSE_MAX_CHARS = old;
  }
});

function websiteCouncilAi({ errorCode, failures = 0, tweak = () => {} } = {}) {
  const calls = [];
  const response = {
    synthesisState: "Complete",
    executiveSummary: "All three evidence stages were reconciled into a release-aware website audit and prioritised action programme.",
    scorecard: { technicalSeo: { score: 7, basis: "Observed URL evidence" } },
    councilVerdict: { overallDiagnosis: "The website has evidence-backed improvement priorities." },
    councilRecord: {
      seats: WEBSITE_AUDIT_COUNCIL_MEMBERS.map(({ seat, role }) => ({
        seat, role, reviewNote: `Evidence ${seat}: confirmed audit finding with a concrete verification method.`,
        evidenceStatus: "verified", evidenceRefs: ["seoAeoGeo"],
      })),
      majorVotes: [{ decision: "Prioritise fix SEO-1", outcome: "Adopted" }],
    },
    masterIssueLedger: [{ findingId: "COUNCIL-1", title: "Audit finding", sourceFindingIds: ["SEO-1"] }],
    topActions: [], blockers: [], definitionOfDone: [], quickWins: [], conflicts: [], funnelMap: [],
    keywordOpportunities: [], implementationProgramme: {}, measurementPlan: [], gapMatrix: [],
  };
  tweak(response);
  return {
    calls,
    loadAi: async () => ({
      getProviderDiagnosticsForRoute: () => ({ configuredProviders: [{ configured: true }] }),
      resilientRequest: async (route, options) => {
        if (options.section === "audit-council-red-team-website") {
          return { content: JSON.stringify({ verdict: "pass", reason: "Original observations support the bounded website verdict.", approvedFindingIds: [] }) };
        }
        if (route === "auditEvidenceReview") {
          return { content: JSON.stringify({ summary: "Source evidence", findings: [], limitations: [] }) };
        }
        calls.push(options);
        if (options.section.includes("council-record") && failures-- > 0) {
          throw Object.assign(new Error("Council provider rejected the response"), { code: errorCode });
        }
        return JSON.stringify(response);
      },
    }),
  };
}

test("website Council retries only the truncated record once and renders all validated seats", async () => {
  const { calls, loadAi } = websiteCouncilAi({ errorCode: "AI_TRUNCATED_COMPLETION", failures: 1 });
  const council = await runWebsiteAuditCouncil(completedStages, { loadAi });
  assert.equal(council.synthesisState, "Complete");
  assert.equal(council.synthesisMode, "ai-council");
  assert.equal(council.councilRecord.seats.length, 27);
  assert.equal(calls.filter(({ section }) => section.endsWith("-verdict")).length, 1);
  assert.equal(calls.filter(({ section }) => section.includes("-council-record")).length, 2);
  const retry = calls.find(({ section }) => section.endsWith("-retry-truncated"));
  assert.match(retry.messages[0].content, /at most 20 words/);
  assert.equal(retry.maxRetries, 0);
  const html = buildWebsiteAuditHtml({ websiteUrl: "https://example.test", sessionId: "test", council, stageReports: completedStages });
  assert.match(html, /Synthesis state:<\/strong> Complete/);
  assert.match(html, /Evidence 24: confirmed audit finding/);
});

test("website Council retains diagnostic evidence but never passes exhausted truncation or non-truncation errors", async () => {
  for (const [errorCode, attempts] of [["AI_TRUNCATED_COMPLETION", 2], ["AI_PROVIDER_RATE_LIMIT", 1]]) {
    const { calls, loadAi } = websiteCouncilAi({ errorCode, failures: 3 });
    const council = await runWebsiteAuditCouncil(completedStages, { loadAi });
    assert.equal(council.synthesisState, "Incomplete");
    assert.equal(council.synthesisMode, "deterministic-fallback");
    assert.equal(calls.filter(({ section }) => section.includes("-council-record")).length, attempts);
    assert.equal(council.councilRecord.seats.length, 27);
    assert.equal(council.councilRecord.majorVotes.length, 0);
    assert.ok(council.councilRecord.unresolvedVerificationItems.some(item => item.includes("fallback used")));
  }
});

test("website Council cannot become complete on placeholder seats, duplicate seats, missing votes or null scores", async () => {
  for (const tweak of [
    (report) => report.councilRecord.seats.pop(),
    (report) => { report.councilRecord.seats[1].seat = 1; },
    (report) => { report.councilRecord.seats[0].reviewNote = "Seat represented in the council synthesis; no separate note was returned."; },
    (report) => { report.councilRecord.majorVotes = []; },
    (report) => { report.scorecard.technicalSeo.score = null; },
    (report) => { report.synthesisState = "Incomplete"; },
  ]) {
    const { loadAi } = websiteCouncilAi({ tweak });
    const council = await runWebsiteAuditCouncil(completedStages, { loadAi });
    assert.equal(council.synthesisState, "Incomplete");
    assert.equal(council.synthesisMode, "deterministic-fallback");
  }
});

test("website Council gives each paid section only its own output shape and keeps omitted source findings", async () => {
  const { calls, loadAi } = websiteCouncilAi();
  const council = await runWebsiteAuditCouncil(completedStages, { loadAi });
  assert.equal(council.synthesisMode, "ai-council");
  assert.equal(council.councilRecord.seats.length, 27);
  assert.ok(council.councilRecord.majorVotes.length);
  assert.equal(calls.length, 8);
  for (const call of calls) {
    const prompt = call.messages[0].content;
    const json = prompt.split("Required JSON shape for this section only:\n")[1]?.split("\n")[0];
    const declared = prompt.match(/SECTION OUTPUT CONTRACT: Produce ONLY these keys for this call: ([^.]+)\./)[1].split(", ");
    assert.deepEqual(Object.keys(JSON.parse(json)), declared);
  }
  const remediation = calls.find(({ section }) => section.endsWith("-remediation"));
  assert.match(remediation.messages[0].content, /at most 8 prioritised root-cause rows/);
  assert.ok(council.masterIssueLedger.some(row => row.findingId === "COUNCIL-1"));
  assert.ok(council.masterIssueLedger.some(row => row.findingId !== "COUNCIL-1"));
});
