// Website-only evidence rules. Source facts are authoritative; the Council owns
// judgement, not arithmetic, KDP publication outcomes or provider configuration.
const scopePattern = new RegExp(
  String.raw`\b(?:KDP|Kindle Direct Publishing|ebook sales (?:maximisation|performance|data|exports?|revenue)|` +
  String.raw`sales (?:data|exports?|performance|reports?|metrics|revenue)|` +
  String.raw`(?:Amazon|book|ebook|print|paperback|hardback|Kindle) (?:sales (?:data|figures|exports?|performance|reports?|revenue|metrics|maximisation)|` +
  String.raw`royalties|orders|pricing|publication|publishing|edition availability|format availability)|royalties|salesDataSupplied|ebookSalesMaximisation|ebookSalesPath)\b`,
  "i",
 );
const text = value => typeof value === "string" ? value : "";
const array = value => Array.isArray(value) ? value : [];
const subject = row => typeof row === "string" ? row : [
  row?.title, row?.objective, row?.issue, row?.rootCause, row?.action, row?.exactChange,
  row?.exactRemediation, row?.metric, row?.area, row?.description, row?.blocker,
  row?.journey, row?.currentFriction, row?.evidenceObserved, row?.defectDescription,
  row?.whyItMatters, row?.affectedPagesTemplatesFilesOrRoutes, ...array(row?.evidence),
  ...array(row?.objectives),
].map(text).join(" ");

export function websiteOutOfScope(row) {
  return scopePattern.test(subject(row));
}

export function websiteScopedScorecard(rows) {
  const result = { ...(rows || {}) };
  for (const key of ["ebookSalesMaximisation", "ebookSalesPath", "ebookSales", "ebook_sales_maximisation", "sales", "salesRevenue", "kdpSales"]) delete result[key];
  return result;
}

export function websiteScopedMeasurementFlags(flags) {
  const result = { ...(flags || {}) };
  delete result.salesDataSupplied;
  return result;
}

export function authoritativeScore(value, scale) {
  const raw = value && typeof value === "object" ? value.score ?? value.value : value;
  if (typeof raw !== "number" && !(typeof raw === "string" && raw.trim())) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > scale) return null;
  return Math.round(n / scale * 100) / 10;
}

export function reconcileWebsiteScores(scorecard, input) {
  const scores = input?.seoAeoGeo?.scores || {};
  const mapping = {
    technicalSeo: scores.technicalSeo ?? scores.seo,
    aeo: scores.aeo, geo: scores.geo,
    entityAuthority: scores.entityAuthority ?? scores.entity,
    internalLinkingIa: scores.internalLinkingIa ?? scores.internalLinking,
    structuredData: scores.structuredData,
  };
  for (const [key, value] of Object.entries(mapping)) {
    const score = authoritativeScore(value, 100);
    scorecard[key] = score === null
      ? { score: null, status: "Not Scored - Source Metric Not Supplied", basis: "No authoritative SEO/AEO/GEO score for this exact lens was supplied; a neighbouring metric cannot substitute." }
      : { score, status: "Scored from authoritative source", 
        basis: "SEO/AEO/GEO source score " + (score * 10).toFixed(1).replace(/\.0$/, "") + "/100, converted to /10 without Council substitution." };
  }
  // Conversion support (content readiness) is not actual user conversion, nor
  // a proof that every website link and form works.
  const linkScore = authoritativeScore(input?.digitalGrowth?.scorecard?.linkConversionRouteIntegrity, 10);
  scorecard.linkConversionRouteIntegrity = linkScore === null
    ? { score: null, status: "Not Scored - Source Metric Not Supplied", 
        basis: "No exact source score for link and conversion route integrity; conversion support and measured conversions are different metrics." }
    : { score: linkScore, status: "Scored from authoritative source", basis: "Digital Growth source link and conversion route integrity score (out of ten)." };
  delete scorecard.ebookSalesPath;
  return scorecard;
}

// Narrow, evidence-safe rejection of known misleading recommendation patterns.
// Preserve uncertain defects as verification tasks, never executable code fixes.
export function reviewWebsiteFinding(row) {
  if (row && typeof row === "object" && row.objective === "Ebook Sales Maximisation" &&
      /\b(?:cta|website journey|internal link|navigation|discovery)\b/i.test(
        [row.title, row.exactChange, row.exactRemediation].join(" "))) {
    row = { ...row, objective: "Website ebook discovery and CTA continuity" };
  }
  if (websiteOutOfScope(row)) return null;
  const s = subject(row);
  if (/\bnoindex\b/i.test(s) && /(?:\/thanks\b|thank[- ]you|confirmation page)/i.test(s) &&
      /(?:remove|indexable|indexing|indexability)/i.test(s)) return null;
  if (/\bconversion\b/i.test(s) && /\b2\s*\/\s*20\b/.test(s)) {
    if (typeof row === "string") return "Verify conversion-support evidence using its actual five-point route rubric; it does not measure conversion outcomes.";
    return { ...row, title: "Conversion support denominator requires verification", 
      classification: "manual_review", fixClass: "", affectedPaths: [], severity: "Medium", confidence: "Needs Verification", 
      exactChange: "Verify the five-point conversion-support rubric against actual website routes.", 
      exactRemediation: "Verify the five-point conversion-support rubric against actual website routes.", 
      verificationMethod: "Compare original route scores and observed CTA/link evidence; do not infer conversion outcomes." };
  }
  if (/(?:analytics|search console)/i.test(s) && /(?:missing|not supplied|not provided|absent|unavailable)/i.test(s) &&
      /(?:export|measurement|data|tracking)/i.test(s)) {
    if (typeof row === "string") return "Verify existing consent-aware analytics or Search Console evidence; missing exports do not establish a configuration defect.";
    const verification = "Verify existing consent-aware analytics and Search Console measurement evidence." +
      " Missing exports are not proof that tracking or accounts are absent;" +
      " do not install tracking or change settings without independently verified need.";
    return { ...row, title: "Measurement evidence requires verification", confidence: "Needs Verification", severity: "Medium",
      classification: "manual_review", fixClass: "", affectedPaths: [], exactChange: verification, exactRemediation: verification,
      acceptanceCriterion: "Record actual available measurement evidence or an explicit limitation.", verificationMethod: "Inspect existing provider evidence and consent-aware browser behaviour." };
  }
  return row;
}

export function reviewWebsiteRows(rows) {
  return array(rows).map(reviewWebsiteFinding).filter(Boolean);
}

export function reconcileWebsiteRecommendations(report) {
  const result = { ...report };
  result.scorecard = websiteScopedScorecard(result.scorecard);
  for (const key of ["topActions", "quickWins", "blockers", "unifiedFindings", "masterIssueLedger", "funnelMap", "keywordOpportunities", "measurementPlan", "gapMatrix", "definitionOfDone"]) {
    if (Array.isArray(result[key])) result[key] = reviewWebsiteRows(result[key]);
  }
  if (result.implementationProgramme && typeof result.implementationProgramme === "object") {
    result.implementationProgramme = Object.fromEntries(Object.entries(result.implementationProgramme).map(([key, value]) => [key, reviewWebsiteRows(value)]));
  }
  return result;
}

// Reference original source rows, not a model's rewritten summary. This
// protects the handover even when separate synthesis sections paraphrase IDs.
function originalFindings(stages) {
  const byId = new Map();
  const visit = value => {
    if (!value || typeof value !== "object") return;
    const id = value.findingId || value.issueId;
    if (typeof id === "string" && !byId.has(id)) byId.set(id, value);
    for (const child of Object.values(value)) visit(child);
  };
  for (const stage of Object.values(stages || {})) visit(stage);
  return byId;
}

function explicitPaths(row) {
  return [row?.affectedFilePath, row?.filePath, row?.sourceFile, row?.file, ...array(row?.affectedPaths)]
    .filter(value => typeof value === "string" && value.length > 0 && !value.startsWith("/") && !value.includes("://"));
}

function manual(row, reason) {
  return { ...row, classification: "manual_review", fixClass: "", affectedPaths: [], confidence: "Needs Verification",
    evidenceIntegrityNote: reason };
}

export function finaliseWebsiteEvidence(report, stages) {
  const sources = originalFindings(stages);
  const excludedIds = new Set();
  const reviewIds = new Map();
  for (const [id, original] of sources) {
    const reviewed = reviewWebsiteFinding(original);
    if (!reviewed) excludedIds.add(id);
    else if (reviewed !== original && reviewed.classification === "manual_review") reviewIds.set(id, reviewed);
  }

  const validate = row => {
    const ids = array(row?.sourceFindingIds);
    if (ids.length && ids.every(id => excludedIds.has(id))) return null;
    let checked = reviewWebsiteFinding(row);
    if (!checked || typeof checked !== "object") return checked;
    const guarded = ids.map(id => reviewIds.get(id)).find(Boolean);
    if (guarded) {
      checked = { ...manual(checked, "The original source identifies an evidence limitation, not a verified code defect."),
        title: guarded.title, exactChange: guarded.exactChange, exactRemediation: guarded.exactRemediation,
        verificationMethod: guarded.verificationMethod, severity: guarded.severity, acceptanceCriterion: guarded.acceptanceCriterion || checked.acceptanceCriterion };
    }
    if (checked.classification !== "code_fix") return checked;
    const observed = ids.map(id => sources.get(id)).filter(Boolean);
    const paths = new Set(observed.flatMap(explicitPaths));
    const affected = array(checked.affectedPaths);
    if (ids.some(id => excludedIds.has(id) || !sources.has(id)) || !observed.length ||
        checked.confidence !== "Confirmed" || !affected.length || affected.some(path => !paths.has(path)) ||
        !array(checked.evidence).length || !text(checked.exactRemediation).trim() ||
        /^(?:verify|review|inspect|investigate|check|test|rerun)\b/i.test(text(checked.exactRemediation).trim())) {
      return manual(checked, "Executable change lacks an exact source-backed path, confirmed diagnosis or deterministic repair.");
    }
    return checked;
  };

  const result = reconcileWebsiteRecommendations(report);
  for (const key of ["topActions", "quickWins", "blockers", "unifiedFindings", "masterIssueLedger", "funnelMap", "keywordOpportunities", "measurementPlan", "gapMatrix", "definitionOfDone"]) {
    if (Array.isArray(result[key])) result[key] = result[key].map(validate).filter(Boolean);
  }
  if (result.implementationProgramme && typeof result.implementationProgramme === "object") {
    result.implementationProgramme = Object.fromEntries(Object.entries(result.implementationProgramme).map(([key, rows]) => [key, array(rows).map(validate).filter(Boolean)]));
  }

  // Combine repeated non-executable mobile symptoms by their original group ID.
  // Do not combine independently confirmed code changes with different paths.
  const grouped = new Map();
  const rows = [];
  for (const row of array(result.masterIssueLedger)) {
    const ids = array(row?.sourceFindingIds);
    const originals = ids.map(id => sources.get(id));
    const groupIds = new Set(originals.map(item => item?.groupId).filter(Boolean));
    if (row.classification === "code_fix" || !ids.length || originals.some(item => !item?.groupId) || groupIds.size !== 1) {
      rows.push(row);
      continue;
    }
    const group = [...groupIds][0];
    if (!grouped.has(group)) {
      const groupedRow = { ...row, classification: "manual_review", fixClass: "", affectedPaths: [],
        title: "Verify rendered mobile " + (originals[0].check || "root-cause group"),
        sourceFindingIds: [...ids], affected: [], evidence: [], groupId: group };
      grouped.set(group, groupedRow);
      rows.push(groupedRow);
    }
    const existing = grouped.get(group);
    existing.sourceFindingIds = [...new Set([...existing.sourceFindingIds, ...ids])];
    existing.affected = [...new Set([...existing.affected, ...originals.map(item => [item.route, item.viewport].filter(Boolean).join(" at "))])].filter(Boolean);
    existing.evidence = [...new Set([...existing.evidence, ...originals.map(item => text(item.defectDescription || item.evidenceLabel)), ...array(row.evidence)])].filter(Boolean);
  }
  result.masterIssueLedger = rows;
  result.evidenceIntegrity = {
    excludedSourceFindingIds: [...excludedIds],
    verificationOnlySourceFindingIds: [...reviewIds.keys()],
    groupedMobileSymptoms: grouped.size,
    executableFindings: rows.filter(row => row.classification === "code_fix").length,
    sourceScorePolicy: "Authoritative source scales, no KDP business metrics, no unverified code fixes",
  };
  return result;
}
