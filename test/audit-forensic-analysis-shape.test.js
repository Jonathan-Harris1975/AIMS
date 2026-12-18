import test from "node:test";
import assert from "node:assert/strict";
import { __seoAeoGeoAnalysisTestHooks } from "../audits/utils/seoAeoGeoAnalysis.js";

const payload = {
  baseUrl: "https://jonathan-harris.online",
  sessionId: "test-session",
  generatedAt: "2026-05-03T00:00:00.000Z",
  priorityPages: [
    {
      url: "https://jonathan-harris.online/blog/",
      pageType: "blog archive",
      total: 69,
      grade: "D",
      title: "Blog",
      metaDescription: "Weekly AI briefing archive",
      canonical: "https://jonathan-harris.online/blog/",
      h1: "Blog",
      schemaCount: 1,
      scores: { aeo: 12, geo: 11, entity: 7, internalLinking: 7, conversion: 0 },
      coverageState: "Fully analysed",
    },
  ],
  allRoutes: [
    {
      url: "https://jonathan-harris.online/blog/",
      pageType: "blog archive",
      statusCode: 200,
      coverageState: "Fully analysed",
      total: 69,
      grade: "D",
      scores: { technicalSeo: 15, onPageIntent: 11, aeo: 12, geo: 11, entity: 7, internalLinking: 7, conversion: 0 },
    },
  ],
  coverageFamilies: [
    { pageType: "blog archive", discovered: 1, analysed: 1, excluded: 0, failed: 0, coveragePercent: 100, averageScore: 69 },
  ],
};

function validAnalysis(overrides = {}) {
  return {
    auditCompletionState: "Complete",
    aiAnalysisStatus: "valid",
    executiveSummary: "The dynamic estate is weaker than the static estate because blog governance relies on feed-derived output.",
    overallVerdict: "The estate is release-reviewable, but the dynamic blog family needs deterministic governance before it can be treated as fully hardened.",
    scoreTable: {
      seo: { score: 72, grade: "C", headline: "Static hygiene is stronger than dynamic governance." },
      aeo: { score: 74, grade: "C", headline: "Answer-first patterns are uneven." },
      geo: { score: 68, grade: "D", headline: "Generative retrieval is weakest in dynamic families." },
      entityAuthority: { score: 82, grade: "B", headline: "Entity signals are clear." },
      conversionSupport: { score: 78, grade: "C", headline: "Commercial paths are clear." },
    },
    topFivePriorities: ["Govern blog manifest output as a release gate."],
    quickWins: ["Add crawlable archive metadata to /blog/ before release."],
    majorRisks: ["Dynamic route drift can hide stale or missing pages."],
    estateLabels: ["partially ready", "template-constrained"],
    scopeInputsMethod: { inspected: ["repo", "coverage ledger"] },
    inventoryReconciliationSummary: { summary: "One blog archive URL was analysed." },
    findingsByAuditLens: { technicalSeo: "The /blog/ route is available but depends on dynamic feed inventory." },
    rankedIssueLedger: [
      {
        issueId: "JH-SEO-001",
        severity: "High",
        confidence: "Confirmed",
        auditLens: "SEO / Technical",
        rootCauseLevel: "system",
        affectedPagesTemplatesFilesOrRoutes: "/blog/ and scripts/generate-blog-from-rss.mjs",
        evidenceObserved: "The supplied coverage family contains /blog/ as a dynamic archive route.",
        whyItMatters: "Dynamic archive drift reduces crawl confidence and release predictability.",
        exactRemediation: "Persist the feed-derived blog URL inventory during build and fail CI when /blog/ archive URLs are absent from coverage.json.",
        expectedGain: "More reliable crawlable archive output and fewer repo-live mismatches.",
        estimatedEffort: "Medium",
        recommendedOwner: "Engineering",
        verificationMethod: "Rerun the audit and confirm /blog/ remains Fully analysed in coverage.json with a generated feed inventory entry.",
      },
    ],
    pageTypeFindings: [{ pageType: "blog archive", count: 1, coverageState: "Fully analysed", score: 69, grade: "D", judgement: "Needs governance hardening.", keyNote:
       "Dynamic output is the risk." }],
    priorityPageAnnex: [{ url: "https://jonathan-harris.online/blog/", pageType: "blog archive", templateSource: "blog/index.html", titleStatus: "Healthy", metaStatus:
       "Healthy", canonicalStatus: "Healthy", schemaStatus: "Healthy", aeoStatus: "Mixed", geoStatus: "Weak", score: 69, grade: "D", confirmedIssueIds: ["JH-SEO-001"], keyNote: "Governance issue." }],
    templateComponentGeneratorAnnex: [{ sourceFile: "scripts/generate-blog-from-rss.mjs", area: "Blog generation", observedLogic: "Feed-derived archive output", repeatedEffect:
       "Potential repo-live drift", fixPriority: "High" }],
    codeMarkupContentRemediationAppendix: [{ target: "scripts/generate-blog-from-rss.mjs", issueId: "JH-SEO-001", currentPattern:
       "Feed output is not treated as a release inventory.", correctedPattern: "Write deterministic blog inventory JSON and compare it to coverage.json during CI.", rationale:
          "Prevents hidden dynamic drift." }],
    bestPracticeGapMatrix: [{ pageType: "blog archive", seo: "Partial", aeo: "Partial", geo: "Weak", confidence: "Confirmed", topMissingElement:
       "Deterministic dynamic inventory", businessImpact: "High" }],
    finalVerdictAndImplementationOrder: { narrative: "Fix dynamic governance before polishing copy.", steps: ["Add deterministic blog inventory validation."], expectedGains: ["Reduced drift."] },
    fullUrlCoverageAppendix: [{ url: "https://jonathan-harris.online/blog/", pageType: "blog archive", coverageState: "Fully analysed", status: 200, risk: "Medium" }],
    limitations: ["No Search Console export was supplied."],
    verificationItems: ["Check coverage.json after rerun."],
    ...overrides,
  };
}

test("valid forensic JSON is normalised with compatibility aliases", () => {
  const normalised = __seoAeoGeoAnalysisTestHooks.validateAndNormaliseAnalysisShape(validAnalysis(), payload);
  assert.equal(normalised.auditCompletionState, "Complete");
  assert.equal(normalised.scoreTable.seo.score, 72);
  assert.equal(normalised.executiveSummary.scores.seo.score, 72);
  assert.equal(normalised.issues[0].affected, "/blog/ and scripts/generate-blog-from-rss.mjs");
  assert.equal(normalised.templateAnnex[0].sourceFile, "scripts/generate-blog-from-rss.mjs");
});



test("deterministic remediation ledger only promotes exact supported code fixes", () => {
  const normalised = __seoAeoGeoAnalysisTestHooks.validateAndNormaliseAnalysisShape(
    validAnalysis({
      deterministicRemediationLedger: {
        findings: [
          {
            id: "SEO-001",
            classification: "code_fix",
            severity: "high",
            confidence: 0.9,
            affectedPaths: ["index.html"],
            allowedFixClass: "meta_fix",
            evidence: ["index.html meta description is absent in the supplied repo evidence."],
            requiredOutcome: "Add the deterministic homepage meta description.",
          },
          {
            id: "SEO-002",
            classification: "code_fix",
            severity: "high",
            confidence: 0.9,
            affectedPaths: ["podcast/episodes/example/index.html"],
            allowedFixClass: "meta_fix",
            evidence: ["Podcast episode metadata is thin."],
            requiredOutcome: "Update the episode metadata.",
          },
        ],
      },
    }),
    payload
  );

  assert.equal(normalised.deterministicRemediationLedger.findings[0].classification, "code_fix");
  assert.equal(normalised.deterministicRemediationLedger.findings[0].allowedFixClass, "meta_fix");
  assert.equal(normalised.deterministicRemediationLedger.findings[1].classification, "manual_review");
  assert.match(normalised.deterministicRemediationLedger.findings[1].evidence.join(" "), /R2-hosted podcast\/episodes/);
});


test("generic issue remediation is rejected", () => {
  const bad = validAnalysis({
    rankedIssueLedger: [
      {
        ...validAnalysis().rankedIssueLedger[0],
        exactRemediation: "Improve metadata.",
      },
    ],
  });
  assert.throws(() => __seoAeoGeoAnalysisTestHooks.validateAndNormaliseAnalysisShape(bad, payload), /too generic/);
});

test("extractJson returns the first complete JSON object from fenced or trailing output", () => {
  assert.deepEqual(
    __seoAeoGeoAnalysisTestHooks.extractJson('```json\n{"ok":true,"items":[1,2,],}\n``` trailing commentary'),
    { ok: true, items: [1, 2] }
  );
  assert.deepEqual(
    __seoAeoGeoAnalysisTestHooks.extractJson('prefix {"outer":{"value":"brace } inside string"}} suffix'),
    { outer: { value: "brace } inside string" } }
  );
});

test("deterministic fallback produces a valid forensic payload when model JSON cannot be repaired", () => {
  const fallback = __seoAeoGeoAnalysisTestHooks.buildDeterministicFallback(
    payload,
    new SyntaxError("Unexpected end of JSON input"),
    new SyntaxError("Expected ',' or '}' after property value in JSON")
  );
  assert.equal(fallback.auditCompletionState, "Complete");
  assert.equal(fallback.aiAnalysisStatus, "valid-deterministic-fallback");
  assert.ok(fallback.rankedIssueLedger.length >= 1);
  assert.ok(fallback.fullUrlCoverageAppendix.length >= 1);
});

test("deterministic forensic fallback treats transcript pages as delegated R2 audit scope", () => {
  const transcriptPayload = {
    ...payload,
    allRoutes: [
      ...payload.allRoutes,
      { url: "https://jonathan-harris.online/transcripts/TT-2026-05-01.html", pageType: "podcast transcript", coverageState: "Excluded - delegated R2 audit", statusCode: 200,
         total: 68, scores: { technicalSeo: 16, onPageIntent: 10, aeo: 5, geo: 16, entity: 7, internalLinking: 6, conversion: 0 } },
    ],
    coverageFamilies: [
      ...payload.coverageFamilies,
      { pageType: "podcast transcript", discovered: 1, analysed: 0, excluded: 1, failed: 0, coveragePercent: 100, averageScore: 0 },
    ],
    familyDiagnostics: [
      {
        pageType: "podcast transcript",
        analysedUrls: 0,
        totalUrls: 1,
        averageScore: 0,
        observedTemplateEvidence: ["Delegated to dedicated R2 transcript audit pipeline."],
        sampleUrls: [{ url: "https://jonathan-harris.online/transcripts/TT-2026-05-01.html" }],
      },
    ],
  };

  const fallback = __seoAeoGeoAnalysisTestHooks.buildDeterministicFallback(
    transcriptPayload,
    new SyntaxError("bad json"),
    new SyntaxError("still bad")
  );

  const transcriptIssue = fallback.rankedIssueLedger.find((issue) => /transcript/i.test(issue.issueId) || /transcript/i.test(issue.affectedPagesTemplatesFilesOrRoutes));
  assert.equal(transcriptIssue, undefined);

  const gap = fallback.bestPracticeGapMatrix.find((row) => row.pageType === "podcast transcript");
  assert.equal(gap.topMissingElement, "Delegated to the dedicated R2 podcast/transcript audit pipeline");
});

test("weak executive fallback text is replaced with a forensic estate narrative", () => {
  const normalised = __seoAeoGeoAnalysisTestHooks.validateAndNormaliseAnalysisShape(
    validAnalysis({
      executiveSummary: "Implementation order derived from the ranked issue ledger.",
      overallVerdict: "Implementation order derived from the ranked issue ledger.",
      finalVerdictAndImplementationOrder: {
        narrative: "Implementation order derived from the ranked issue ledger.",
        steps: ["Fix dynamic governance."],
        expectedGains: ["Reduced drift."],
      },
    }),
    payload
  );

  assert.doesNotMatch(normalised.executiveSummary.summary, /Implementation order derived/);
  assert.match(normalised.executiveSummary.summary, /static estate|dynamic editorial estate|source-of-truth drift/i);
  assert.doesNotMatch(normalised.overallVerdict, /Implementation order derived/);
});

test("echoed audit evidence request is rejected instead of being treated as analysis", () => {
  const echoedRequest = {
    ...payload,
    workflowRequirements: {
      requiredTopLevelKeys: ["auditCompletionState", "rankedIssueLedger"],
    },
  };

  assert.equal(__seoAeoGeoAnalysisTestHooks.looksLikeAuditEvidenceRequestPayload(echoedRequest), true);
  assert.throws(
    () => __seoAeoGeoAnalysisTestHooks.validateAndNormaliseAnalysisShape(echoedRequest, payload),
    /repeated the audit evidence request/
  );

  const fallback = __seoAeoGeoAnalysisTestHooks.buildDeterministicFallback(
    payload,
    new Error("AI forensic provider repeated the audit evidence request instead of returning forensic analysis JSON"),
    new Error("repair response also repeated the request")
  );
  assert.equal(fallback.auditCompletionState, "Complete");
  assert.equal(fallback.aiAnalysisStatus, "valid-deterministic-fallback");
  assert.notEqual(fallback.rankedIssueLedger.length, 0);
});

test("raw prompt/request echoes are detected before JSON repair is attempted", () => {
  const echoedText = [
    "FORENSIC SEO + AEO + GEO AUDIT - FULL ESTATE EVIDENCE PACKAGE",
    "Use the evidence payload only. Do not invent evidence.",
    JSON.stringify({ allRoutes: payload.allRoutes, repoSignals: {}, workflowRequirements: { rejectSilentSampling: true } }),
  ].join("\n");

  assert.equal(__seoAeoGeoAnalysisTestHooks.looksLikeAuditPromptEchoText(echoedText), true);
  assert.throws(
    () => __seoAeoGeoAnalysisTestHooks.rejectRawPromptEcho(echoedText),
    /repeated the prompt\/request text/
  );
});

test("economy final sections are sequential and rebuild full coverage without model duplication", async () => {
  const { collectForensicSections, FINAL_SECTIONS, validateAndNormaliseAnalysisShape } = __seoAeoGeoAnalysisTestHooks;
  const source = validAnalysis();
  source.deterministicRemediationLedger = { findings: [] };
  let active = 0;
  const calls = [];
  const draft = await collectForensicSections({ payload, userPrompt: "reviewed evidence", section: "regression",
    resilientRequest: async (route, options) => {
      assert.equal(++active, 1);
      assert.equal(route, "auditFinalReport");
      assert.deepEqual(options.reasoning, { effort: "none", exclude: true });
      assert.ok(options.max_tokens <= 10000);
      const [name, keys] = FINAL_SECTIONS[calls.length];
      const system = options.messages[0].content;
      assert.doesNotMatch(system, /MANDATORY TOP-LEVEL JSON KEYS|final JSON must support this report structure/);
      assert.ok(system.includes(`Return ONLY these keys in this call: ${keys.join(", ")}.`));
      if (name === "judgement") {
        assert.match(system, /at most two sentences for each summary/);
        assert.doesNotMatch(system, /Each ranked issue must include these keys/);
      } else if (name === "findings") {
        assert.match(system, /Each ranked issue must include these keys/);
      }
      calls.push(options);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      // An unsolicited model appendix must never replace the original ledger.
      return JSON.stringify({ ...Object.fromEntries(keys.map(key => [key, source[key]])), fullUrlCoverageAppendix: [{url:"invented"}] });
    } });
  assert.equal(calls.length, FINAL_SECTIONS.length);
  assert.match(calls[2].messages.at(-1).content, /JH-SEO-001/);
  assert.equal(Object.hasOwn(draft, "fullUrlCoverageAppendix"), false);
  const report = validateAndNormaliseAnalysisShape(draft, payload);
  assert.deepEqual(report.fullUrlCoverageAppendix.map(row => row.url), payload.allRoutes.map(row => row.url));
  assert.equal(report.fullIssueRecords.length, report.rankedIssueLedger.length);
  assert.ok(report.coverageAssurance);
  assert.ok(report.sourceReconciliation);
});

test("missing or truncated sections cannot be accepted as a completed final response", async () => {
  const { collectForensicSections } = __seoAeoGeoAnalysisTestHooks;
  await assert.rejects(collectForensicSections({ payload, userPrompt: "evidence", section: "regression",
    resilientRequest: async () => '{}' }), /section missing keys/);
  await assert.rejects(collectForensicSections({ payload, userPrompt: "evidence", section: "regression",
    resilientRequest: async () => { throw Object.assign(new Error("truncated"), {code:"AI_TRUNCATED_COMPLETION"}); } }), /truncated/);
});

test("malformed annex repair reuses the accepted judgement without paying for it again", async () => {
  const { collectForensicSections, FINAL_SECTIONS } = __seoAeoGeoAnalysisTestHooks;
  const source = {...validAnalysis(),deterministicRemediationLedger:{findings:[]}};
  let calls=0;
  let failure;
  try {
    await collectForensicSections({payload,userPrompt:'evidence',section:'initial',resilientRequest:async()=>{
      calls++;
      return calls<=2?JSON.stringify(Object.fromEntries(FINAL_SECTIONS[calls-1][1].map(key=>[key,source[key]]))):'{"broken":true}';
    }});
  } catch(error) { failure=error; }
  assert.ok(failure.forensicPartial.rankedIssueLedger);
  const repaired=await collectForensicSections({payload,userPrompt:'repair annex',section:'repair',previous:failure.forensicPartial,
    resilientRequest:async(_route,options)=>{
      calls++;
      const [name, keys]=FINAL_SECTIONS[calls-2];
      assert.ok(options.section.endsWith(name));
      return JSON.stringify(Object.fromEntries(keys.map(key=>[key,source[key]])));
    }});
  assert.equal(calls,FINAL_SECTIONS.length+1);
  assert.deepEqual(repaired.rankedIssueLedger,source.rankedIssueLedger);
});

test('provider truncation checkpoints accepted sections and identifies the failed section', async () => {
  const { collectForensicSections, FINAL_SECTIONS } = __seoAeoGeoAnalysisTestHooks;
  const source={...validAnalysis(),deterministicRemediationLedger:{findings:[]}};
  const saved=[];
  let count=0;
  await assert.rejects(collectForensicSections({payload,userPrompt:'evidence',section:'test',
    onSection:async value=>saved.push(structuredClone(value)),
    resilientRequest:async()=>{
      if(count===2)throw Object.assign(new Error('truncated'),{code:'AI_TRUNCATED_COMPLETION'});
      const keys=FINAL_SECTIONS[count++][1];return JSON.stringify(Object.fromEntries(keys.map(key=>[key,source[key]])));
    }}),error=>error.forensicProviderFailure && /section remediation/.test(error.message) && Boolean(error.forensicPartial.rankedIssueLedger));
  assert.equal(saved.length,2);
  assert.deepEqual(saved.at(-1).rankedIssueLedger,source.rankedIssueLedger);
  await assert.rejects(collectForensicSections({payload,userPrompt:'evidence',section:'test',
    onSection:async()=>{throw new Error('durability unavailable');},
    resilientRequest:async()=>JSON.stringify(Object.fromEntries(FINAL_SECTIONS[0][1].map(key=>[key,source[key]])))}),
    error=>error.forensicCheckpointFailure && /durability unavailable/.test(error.message));
});

test('volatile skill observation timestamps cannot invalidate identical retry evidence', async () => {
  const {forensicCheckpointDigest,__seoAeoGeoAnalysisTestHooks}=await import('../audits/utils/seoAeoGeoAnalysis.js');
  const first=__seoAeoGeoAnalysisTestHooks.buildSeoEvidence(payload);
  const second=structuredClone(first);
  second.skillsBaseline.generatedAt='2099-01-01T00:00:00.000Z';
  assert.equal(forensicCheckpointDigest(payload,first),forensicCheckpointDigest(payload,second));
});

test('forensic checkpoints invalidate when server-owned website policy changes', async () => {
  const { forensicCheckpointDigest, __seoAeoGeoAnalysisTestHooks } = await import('../audits/utils/seoAeoGeoAnalysis.js');
  const evidence = __seoAeoGeoAnalysisTestHooks.buildSeoEvidence(payload);
  const updated = structuredClone(evidence);
  updated.websiteAuditPolicy.minimumTargetScore = Number(evidence.websiteAuditPolicy.minimumTargetScore) + 0.5;
  assert.equal(forensicCheckpointDigest(payload, evidence), forensicCheckpointDigest(structuredClone(payload), evidence));
  assert.notEqual(forensicCheckpointDigest(payload, evidence), forensicCheckpointDigest(payload, updated));
});

test('forensic checkpoints are bound to the exact evidence and output contract', async () => {
  const {forensicCheckpointDigest}=await import('../audits/utils/seoAeoGeoAnalysis.js');
  assert.equal(forensicCheckpointDigest(payload),forensicCheckpointDigest(structuredClone(payload)));
  assert.notEqual(forensicCheckpointDigest(payload),forensicCheckpointDigest({...payload,generatedAt:'changed'}));
  assert.notEqual(forensicCheckpointDigest(payload),forensicCheckpointDigest({...payload,allRoutes:[]}));
});

test("website SEO audit retries only the truncated page annex and preserves the full local URL ledger", async () => {
  const { buildUserPrompt, collectForensicSections, FINAL_SECTIONS, validateAndNormaliseAnalysisShape } = __seoAeoGeoAnalysisTestHooks;
  const estate = {
    ...payload,
    allRoutes: Array.from({ length: 227 }, (_, index) => ({
      ...payload.allRoutes[0], url: `https://jonathan-harris.online/page-${index}/`,
    })),
  };
  const prompt = buildUserPrompt(estate, [{ source: "allRoutes", offset: 24000, status: "reviewed" }]);
  assert.match(prompt, /"totalDiscoveredUrls": 227/);
  assert.doesNotMatch(prompt, /"requiredTopLevelKeys"|"reportStructure"/);
  assert.match(prompt, /fragment starting or ending mid-record is not itself missing crawl evidence/);
  const source = { ...validAnalysis(), deterministicRemediationLedger: { findings: [] } };
  const calls = [];
  const checkpoints = [];
  const report = await collectForensicSections({ payload: estate, userPrompt: prompt, section: "regression",
    onSection: async draft => checkpoints.push(draft),
    resilientRequest: async (_route, options) => {
      calls.push(options.section);
      if (options.section === "regression-priority-page-annex") {
        throw Object.assign(new Error("truncated at 9000 completion tokens"), { code: "AI_TRUNCATED_COMPLETION" });
      }
      if (options.section.endsWith("retry-truncated")) assert.match(options.messages[0].content, /20 words/);
      const [, keys] = FINAL_SECTIONS.find(([name]) => options.section.startsWith(`regression-${name}`));
      return JSON.stringify(Object.fromEntries(keys.map(key => [key, source[key]])));
    } });
  assert.equal(calls.length, FINAL_SECTIONS.length + 1);
  assert.equal(calls.filter(name => name.includes("page-type-findings")).length, 1);
  assert.equal(checkpoints.length, FINAL_SECTIONS.length);
  assert.deepEqual(validateAndNormaliseAnalysisShape(report, estate).fullUrlCoverageAppendix.map(row => row.url),
    estate.allRoutes.map(row => row.url));
});

test("truncated findings get a compact retry with exact anchors without redoing judgement", async () => {
  const { collectForensicSections, FINAL_SECTIONS, validateAndNormaliseAnalysisShape } = __seoAeoGeoAnalysisTestHooks;
  const source = { ...validAnalysis(), deterministicRemediationLedger: { findings: [] } };
  const calls = [];
  const report = await collectForensicSections({ payload, userPrompt: "retained source evidence", section: "regression",
    resilientRequest: async (_route, options) => {
      calls.push({ section: options.section, budget: options.max_tokens });
      const sys = options.messages[0].content;
      if (options.section === "regression-findings") {
        assert.match(sys, /at most six distinct ranked issues/);
        throw Object.assign(new Error("truncated at 9000 completion tokens"), { code: "AI_TRUNCATED_COMPLETION" });
      }
      if (options.section === "regression-findings-retry-truncated") {
        assert.match(sys, /at most four aggregated root causes/);
        assert.match(sys, /one exact evidence reference, remediation and verification step/);
        assert.match(sys, /do not echo the route inventory/i);
      }
      const [, keys] = FINAL_SECTIONS.find(([name]) => options.section.startsWith(`regression-${name}`));
      return JSON.stringify(Object.fromEntries(keys.map(key => [key, source[key]])));
    } });
  assert.equal(calls.filter(call => call.section === "regression-judgement").length, 1);
  assert.equal(calls.filter(call => call.section === "regression-findings-retry-truncated").length, 1);
  assert.equal(new Set(calls.map(call => call.budget)).size, 1);
  const normalized = validateAndNormaliseAnalysisShape(report, payload);
  assert.ok(normalized.rankedIssueLedger[0].verificationMethod.includes("coverage.json"));
  assert.equal(normalized.fullUrlCoverageAppendix.length, payload.allRoutes.length);
});

test("a partial judgement is retried once without turning genuinely missing evidence into success", async () => {
  const { collectForensicSections, FINAL_SECTIONS } = __seoAeoGeoAnalysisTestHooks;
  const source = { ...validAnalysis(), deterministicRemediationLedger: { findings: [] } };
  for (const recoverable of [true, false]) {
    const calls = [];
    const checkpoints = [];
    const collect = collectForensicSections({ payload, userPrompt: "source evidence", section: "regression",
      onSection: async draft => checkpoints.push(draft),
      resilientRequest: async (_route, options) => {
        calls.push(options.section);
        const [name, keys] = FINAL_SECTIONS.find(([name]) => options.section.startsWith(`regression-${name}`));
        const value = Object.fromEntries(keys.map(key => [key, source[key]]));
        if (name === "judgement" && (calls.length === 1 || !recoverable)) {
          value.auditCompletionState = "Partial - Evidence fragments truncated or incomplete";
        }
        if (calls.length === 2) {
          assert.equal(options.section, "regression-judgement-retry-incomplete");
          assert.match(options.messages[0].content, /Do not hide a real gap/);
        }
        return JSON.stringify(value);
      } });
    if (recoverable) {
      assert.equal((await collect).auditCompletionState, "Complete");
      assert.equal(calls.length, FINAL_SECTIONS.length + 1);
    } else {
      await assert.rejects(collect, { code: "AUDIT_INCOMPLETE_EVIDENCE" });
      assert.equal(calls.length, 2);
      assert.equal(checkpoints.length, 0);
    }
  }
});

test("a truncated judgement is retried with the scoreTable location guidance", async () => {
  const { collectForensicSections, FINAL_SECTIONS } = __seoAeoGeoAnalysisTestHooks;
  const source = { ...validAnalysis(), deterministicRemediationLedger: { findings: [] } };
  const calls = [];
  const checkpoints = [];
  let truncated = false;
  const report = await collectForensicSections({ payload, userPrompt: "source evidence", section: "regression",
    onSection: async draft => checkpoints.push(draft),
    resilientRequest: async (_route, options) => {
      calls.push(options.section);
      const [name, keys] = FINAL_SECTIONS.find(([sectionName]) => options.section.startsWith(`regression-${sectionName}`));
      if (name === "judgement" && !truncated) {
        truncated = true;
        throw Object.assign(new Error("truncated at 9000 completion tokens"), { code: "AI_TRUNCATED_COMPLETION" });
      }
      if (options.section.endsWith("retry-truncated")) {
        assert.equal(options.section, "regression-judgement-retry-truncated");
        assert.match(options.messages[0].content, /exactly five aggregate score blocks inside scoreTable/);
      }
      return JSON.stringify(Object.fromEntries(keys.map(key => [key, source[key]])));
    } });
  assert.equal(report.auditCompletionState, "Complete");
  assert.equal(calls.length, FINAL_SECTIONS.length + 1);
  assert.equal(checkpoints.length, FINAL_SECTIONS.length);
});

test("permanent provider failures are not retried and a second truncation cannot pass", async () => {
  const { collectForensicSections } = __seoAeoGeoAnalysisTestHooks;
  for (const [code, expectedCalls] of [["AI_TRUNCATED_COMPLETION", 2], ["AI_UNAUTHORIZED", 1]]) {
    let calls = 0;
    await assert.rejects(collectForensicSections({ payload, userPrompt: "evidence", section: "regression",
      resilientRequest: async () => {
        calls++;
        throw Object.assign(new Error("provider failure"), { code });
      } }), error => error.code === code && error.forensicProviderFailure);
    assert.equal(calls, expectedCalls);
  }
});
