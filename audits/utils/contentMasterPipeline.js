import { collectContentCommercialEvidence, renderContentCommercialEvidence } from "./contentMasterCommercialEvidence.js";
import { collectRenderedContentQa, renderRenderedContentQa } from "./renderedContent/index.js";
import { actionableReport, loadPriorActionableEvidence, measureActionableEvidence, renderActionableEvidence } from "./contentActionableEvidence.js";
import { renderNewsletterIntelligence } from "../../services/newsletter/intelligence/index.js";
import { renderEditorialQuality } from "./editorialQuality.js";
import { contentCommsAdvisoryEntries, readContentCommsAdvisory } from "./contentMasterCommsAdvisory.js";
import { auditKeyFromPublicUrl, headAuditArtifact, readAuditJson, publishAuditBuffer, publishAuditJson, publishAuditLatest, publishAuditText } from "./publishAuditArtifacts.js";
import { CONTENT_MASTER_COUNCIL_MEMBERS, buildContentMasterHtml, loadContentMasterSources,
  renderContentMasterPdf, runContentMasterCouncil, validateContentMasterSynthesis } from "./contentMasterCouncil.js";
import { CONTENT_FINALISATION_POLICY, contentFinalisationKeys, contentFinalisationStore, contentEvidenceDigest,
  makeContentSourceSnapshot, persistContentSourceSnapshot, loadContentSourceSnapshot, claimContentFinalisation,
  updateContentFinalisation, budgetContentCouncilRequest } from "./contentMasterCheckpoint.js";
import { flushJobStoreWrites, getPublicJobFresh, updateJob, failJob } from "../../services/shared/utils/jobStore.js";
import { runOnBrandAudit } from "./onBrandAudit.js";
import { runZernioSocialPerformanceReport } from "./zernioSocialPerformance.js";
import { runNewsletterAudit } from "./newsletterAudit.js";
import { collectMonthlyGrowthEvidence, normaliseMonthlyGrowthEvidence, renderMonthlyGrowthAppendix } from "../../services/podcast-growth/monthlyEvidence.js";
import { dispatchContentAuditToRams } from "./ramsContentDispatch.js";
import { info } from "../../logger.js";
import { buildMonthlyMediaEvidence } from "./contentMasterMediaEvidence.js";
import { collectVisualQualityEvidence, renderVisualQualityAppendix } from "../../services/blotato/utils/visualQualityEvidence.js";
import { getObjectAsBuffer } from "../../services/shared/utils/r2-client.js";

const AUDIT_TYPE = "content-master";

function requireOk(result, label) {
  if (!result?.ok) {
    throw new Error(`${label} refresh failed: ${result?.error || "unknown failure"}`);
  }
  return result;
}

async function refreshMonthlySources(sessionId) {
  const onBrand = requireOk(await runOnBrandAudit({
    sessionId: `${sessionId}-on-brand`,
    runPodcastWebsiteReports: true,
    lookbackDays: 31,
    monthlyReview: true,
  }), "On-Brand audit");

  const podcastWebsite = requireOk(onBrand.podcastWebsiteReports, "Podcast website reports");

  const socialPerformance = requireOk(await runZernioSocialPerformanceReport({
    sessionId: `${sessionId}-social-performance`,
    runCouncil: true,
  }), "Social Performance audit");
  const brandSocialCouncil = requireOk(socialPerformance.council, "Brand/Social Council");

  const newsletter = requireOk(await runNewsletterAudit({
    sessionId: `${sessionId}-newsletter`,
  }), "Newsletter audit");

  return {
    onBrand,
    podcastEpisode: requireOk(podcastWebsite.podcastEpisode, "Podcast Episode audit"),
    podcastTranscript: requireOk(podcastWebsite.podcastTranscript, "Podcast Transcript audit"),
    socialPerformance,
    brandSocialCouncil,
    newsletter,
  };
}

function assertFreshSources(sources, refreshed) {
  const expectedSessions = {
    onBrand: refreshed.onBrand.sessionId,
    socialPerformance: refreshed.socialPerformance.sessionId,
    newsletter: refreshed.newsletter.sessionId,
    podcastEpisode: refreshed.podcastEpisode.sessionId,
    podcastTranscript: refreshed.podcastTranscript.sessionId,
    brandSocialCouncil: refreshed.brandSocialCouncil.sessionId,
  };

  const failures = [];
  for (const [label, expectedSessionId] of Object.entries(expectedSessions)) {
    const bundle = sources?.[label];
    const actualSessionId = String(bundle?.latest?.sessionId || "").trim();
    if (!['complete', 'partial'].includes(bundle?.status)) {
      failures.push(`${label}: expected a readable fresh source bundle, got ${bundle?.status || "missing"}`);
    }
    if (!expectedSessionId || actualSessionId !== String(expectedSessionId)) {
      failures.push(`${label}: latest session '${actualSessionId || "missing"}' does not match current refresh '${expectedSessionId || "missing"}'`);
    }
  }
  if (failures.length) {
    throw new Error(`Monthly content audit source freshness check failed: ${failures.join("; ")}`);
  }
  return expectedSessions;
}

export async function runContentMasterAudit({ sessionId = `content-master-${Date.now()}`, auditMonth } = {}) {
  auditMonth ||= new Date().toISOString().slice(0, 7);
  const keys = contentFinalisationKeys(sessionId, auditMonth);
  if (await contentFinalisationStore.read(keys.snapshot)) {
    throw new Error("Content source transaction already exists; resume finalisation without repeating source collection");
  }
  const generatedAt = new Date().toISOString();

  // A monthly master review is a transaction, not a reader of arbitrary
  // "latest" pointers. Refresh every source first, then prove every pointer
  // belongs to this run before the council is allowed to synthesise.
  const refreshed = await refreshMonthlySources(sessionId);
  const sources = await loadContentMasterSources();
  const sourceSessions = assertFreshSources(sources, refreshed);

  // Collect actual read-only media QA before synthesis; source outages do not
  // break the required audit inputs and never trigger new provider or KDP work.
  const capturedAt = new Date().toISOString();
  const [podcastGrowth, visualQuality, commsAdvisory, commercialEvidence, priorActionableEvidence, renderedContentQa] = await Promise.all([
    collectMonthlyGrowthEvidence().catch(() => normaliseMonthlyGrowthEvidence()),
    collectVisualQualityEvidence().catch(() => ({ video: { status: "unavailable" }, artwork: { status: "unavailable" } })),
    readContentCommsAdvisory({ capturedAt }),
    collectContentCommercialEvidence({ capturedAt }),
    loadPriorActionableEvidence(auditMonth, readAuditJson, auditKeyFromPublicUrl),
    collectRenderedContentQa({ sources, capturedAt }).catch(() => ({ schemaVersion: "content-render-qa/v1", status: "unavailable", capturedAt, rows: [] })),
  ]);
  const mediaEvidence = buildMonthlyMediaEvidence({ podcastGrowth, visualQuality, newsletterAudit: sources.newsletter?.report || {} });
  const snapshot = makeContentSourceSnapshot({ sessionId, auditMonth, sources, sourceSessions, podcastGrowth, visualQuality,
    mediaEvidence, generatedAt, capturedAt, commsAdvisory, priorActionableEvidence, renderedContentQa, commercialEvidence });
  await persistContentSourceSnapshot(snapshot);
  const claim = await claimContentFinalisation(snapshot);
  if (!claim.claimed) throw new Error(claim.reason);
  return finaliseContentSnapshot(snapshot, claim);
}

async function finaliseContentSnapshot(snapshot, claim, dependencies = {}) {
  const { sessionId, auditMonth, sources, sourceSessions, podcastGrowth, visualQuality, mediaEvidence, generatedAt, capturedAt } = snapshot;
  const reportPrefix = contentFinalisationKeys(sessionId, auditMonth).prefix;
  const recovery = claim.state.attempts.at(-1).kind === "recovery";
  const artifactPrefix = recovery ? `${reportPrefix}/finalisation-1` : reportPrefix;
  const io = { buildHtml: buildContentMasterHtml, renderPdf: renderContentMasterPdf, publishBuffer: publishAuditBuffer,
    publishText: publishAuditText, publishJson: publishAuditJson, publishLatest: publishAuditLatest,
    readArtifact: key => getObjectAsBuffer("audits", key, { maxBytes: 32 * 1024 * 1024 }),
    read: readAuditJson, head: headAuditArtifact, dispatch: dispatchContentAuditToRams, ...dependencies };
  const request = dependencies.request || (await import("../../services/shared/utils/ai-service.js")).resilientRequest;
  const snapshotKey = contentFinalisationKeys(sessionId, auditMonth).snapshot;
  // Old sealed inputs are recovered exactly as before this advisory was introduced.
  const hasActionableContract = Object.hasOwn(snapshot, "priorActionableEvidence");
  const observations = hasActionableContract ? measureActionableEvidence(sources, podcastGrowth, capturedAt, snapshot.references, snapshotKey) : [];
  let council = claim.state.council;
  try {
  if (council?.synthesisState === "Complete" && council.councilVerification?.status === "verified" &&
      claim.state.councilDigest === contentEvidenceDigest(council)) {
    validateContentMasterSynthesis(council, Object.keys(sources).concat("mediaEvidence"));
  } else {
    council = await runContentMasterCouncil(sources, budgetContentCouncilRequest(claim, request), mediaEvidence, {
      previous: claim.state.sections, reviews: claim.state.reviews, actionableMeasurements: observations,
      onReview: reviews => updateContentFinalisation(claim, state => ({ ...state, reviews })),
      onSectionAccepted: sections => updateContentFinalisation(claim, state => ({ ...state, sections })),
    });
    await updateContentFinalisation(claim, state => ({ ...state, council, councilDigest: contentEvidenceDigest(council) }));
  }
  // Append only after the model review. The sealed advisory cannot affect model inputs,
  // source sufficiency, scores, operational dispatch policy or executable repair.
  const advisories = contentCommsAdvisoryEntries(snapshot.commsAdvisory, capturedAt);
  const publishedCouncil = advisories.length
    ? { ...council, masterIssueLedger: [...council.masterIssueLedger, ...advisories] }
    : council;
  const sourceHtml = io.buildHtml({ sessionId, generatedAt, council: publishedCouncil });
  const actionableEvidence = hasActionableContract ? actionableReport(auditMonth, observations, snapshot.priorActionableEvidence, council) : null;
  const profiles = sources.newsletter?.report?.profiles;
  const editorial = {
    social: sources.socialPerformance?.report?.editorialQuality,
    podcast: sources.podcastTranscript?.report?.editorialQuality,
    blog: sources.publishedContent?.report?.editorialQuality,
    newsletter: (Array.isArray(profiles) ? profiles : []).filter(profile => profile && typeof profile === "object").map(profile => ({
      profileId: profile.profileId, displayName: profile.displayName, evidence: profile.editorialQuality,
    })),
  };
  const newsletterIntelligence = Array.isArray(profiles) ? profiles.find(profile => profile?.profileId === "ai-edge")?.intelligence : undefined;
  const appendix = renderMonthlyGrowthAppendix(podcastGrowth) + renderVisualQualityAppendix(visualQuality)
    + renderEditorialQuality("Social editorial evidence", editorial.social)
    + renderEditorialQuality("Podcast transcript editorial evidence", editorial.podcast)
    + renderEditorialQuality("Blog editorial evidence", editorial.blog)
    + editorial.newsletter.map(profile => renderEditorialQuality(profile.displayName + " editorial evidence", profile.evidence)).join("")
    + renderNewsletterIntelligence(newsletterIntelligence) + (actionableEvidence ? renderActionableEvidence(actionableEvidence) : "")
    + renderRenderedContentQa(snapshot.renderedContentQa) + renderContentCommercialEvidence(snapshot.commercialEvidence);
  const html = sourceHtml.includes("</body>")
    ? sourceHtml.replace("</body>", appendix + "</body>")
    : sourceHtml + appendix;
  const pdfBuffer = await io.renderPdf(html);
  const keys = {
    pdf: `${artifactPrefix}/content-audit.pdf`,
    html: `${artifactPrefix}/content-audit.html`,
    json: `${reportPrefix}/content-audit.json`,
  };

  await updateContentFinalisation(claim, state => state);
  const [pdf, htmlReport] = await Promise.all([
    io.publishBuffer({ key: keys.pdf, body: pdfBuffer, contentType: "application/pdf" }),
    io.publishText({ key: keys.html, text: html, contentType: "text/html; charset=utf-8" }),
  ]);

  const sourceRefresh = {
    completedAt: capturedAt,
    freshnessLocked: true,
    sessions: sourceSessions,
  };

  const jsonPayload = {
    schemaVersion: "content-audit-report/v2",
    remediationContractVersion: "rams-content/v1",
    auditType: AUDIT_TYPE,
    reportType: "unified-content-editorial-audit",
    sessionId,
    generatedAt,
    retentionPolicy: "final-reports-and-private-finalisation-evidence",
    sourceRefresh,
    sourceCheckpoint: { key: contentFinalisationKeys(sessionId, auditMonth).snapshot, digest: snapshot.digest },
    finalisation: { policy: CONTENT_FINALISATION_POLICY, recovered: recovery, finalisedAt: new Date().toISOString(),
      attempt: claim.state.attempts.length, fullSourceAttemptsChanged: false },
    council: publishedCouncil,
    editorialQuality: editorial,
    ...(actionableEvidence ? { actionableEvidence } : {}),
    ...(snapshot.renderedContentQa ? { renderedContentQa: snapshot.renderedContentQa } : {}),
    ...(snapshot.commercialEvidence ? { commercialEvidence: snapshot.commercialEvidence } : {}),
    ...(newsletterIntelligence ? { newsletterIntelligence } : {}),
    podcastGrowth,
    visualQuality,
    mediaEvidence,
    reportSet: {
      pdf: { key: pdf.key, url: pdf.url, digest: contentEvidenceDigest([...pdfBuffer]) },
      html: { key: htmlReport.key, url: htmlReport.url, digest: contentEvidenceDigest(html) },
      json: { key: keys.json },
    },
    operational: {
      orchestrator: "AIMS",
      ramsPipeline: "content",
      ramsDispatchFeatureFlag: "CONTENT_AUDIT_TRIGGER_RAMS",
      remediationRouting: {
        schemaVersion: "audit-remediation-routing/v1",
        repairExecutionPolicy: "external-agent-only",
        singleWriterRequired: true,
        auditOwnsRepair: false,
        primaryRepairAgent: "kilo",
        plannedEngineeringAgent: "cto.new",
        ownershipTransferRequired: true,
        dependencyVersionOwner: "renovate",
        mergeAuthority: "github_native_auto_merge",
        humanDecisionSurface: "hive-ui",
      },
      retryPolicy: {
        maxTotalAttempts: 5,
        targetedRepair: true,
        carryPriorDefects: true,
        sourceIntegrityHardQuarantine: true,
      },
    },
  };

  if (recovery) {
    let original;
    try { original = await io.read({ key: keys.json }); }
    catch (error) { if (error?.$metadata?.httpStatusCode !== 404 && !["NoSuchKey", "NotFound"].includes(error?.name || error?.code)) throw error; }
    const historyKey = `${reportPrefix}/history/content-audit-initial.json`;
    if (original && (original.sessionId !== sessionId || original.schemaVersion !== CONTENT_FINALISATION_POLICY.reportSchema ||
        original.sourceCheckpoint?.digest !== snapshot.digest)) throw new Error("Original Content report does not match the retained source snapshot");
    if (original && !await claim.store.write(historyKey, original) &&
        contentEvidenceDigest((await claim.store.read(historyKey))?.value) !== contentEvidenceDigest(original)) {
      throw new Error("Original Content audit history already exists with different evidence");
    }
  }
  await updateContentFinalisation(claim, state => state);
  const currentJson = recovery ? await io.head(keys.json) : null;
  if (currentJson && !currentJson.etag) throw new Error("Content canonical report lacks a conditional-write version");
  const json = await io.publishJson({ key: keys.json, payload: jsonPayload,
    ...(currentJson ? { ifMatch: currentJson.etag } : { ifNoneMatch: "*" }) });
  const persisted = await Promise.all(Object.values(keys).map(io.head));
  if (persisted.some(value => !value || value.bytes <= 0 || !value.url)) throw new Error("Content report set is incomplete after persistence");
  const [savedJson, savedPdf, savedHtml] = await Promise.all([io.read({ key: keys.json }), io.readArtifact(keys.pdf), io.readArtifact(keys.html)]);
  if (contentEvidenceDigest(savedJson) !== contentEvidenceDigest(jsonPayload) ||
      contentEvidenceDigest([...savedPdf]) !== jsonPayload.reportSet.pdf.digest ||
      contentEvidenceDigest(savedHtml.toString("utf8")) !== jsonPayload.reportSet.html.digest) throw new Error("Content report set readback digest mismatch");
  await updateContentFinalisation(claim, state => ({ ...state, reportSet: jsonPayload.reportSet }));
  const synthesisComplete = council.synthesisState === "Complete";
  let ramsDispatch = { ok: false, status: "blocked_incomplete_synthesis", enabled: false,
    reason: "Final synthesis is incomplete; retained for diagnosis only." };
  if (synthesisComplete) {
    try {
      ramsDispatch = claim.state.handoff || await io.dispatch({ sessionId, auditJsonKey: json.key });
      await updateContentFinalisation(claim, state => ({ ...state, handoff: ramsDispatch?.runId ? ramsDispatch : null }));
    }
    catch (error) { ramsDispatch = { ok: false, status: "dispatch_failed", error: error.message }; }
  }
  const currentLatest = await io.head(`audits/${AUDIT_TYPE}/latest.json`);
  if (currentLatest && !currentLatest.etag) throw new Error("Content latest pointer lacks a conditional-write version");
  await updateContentFinalisation(claim, state => state);
  const latest = await io.publishLatest({
    auditType: AUDIT_TYPE,
    sessionId,
    ...(currentLatest ? { ifMatch: currentLatest.etag } : { ifNoneMatch: "*" }),
    payload: {
      reportPrefix,
      reportUrl: pdf.url,
      reportPdfUrl: pdf.url,
      reportHtmlUrl: htmlReport.url,
      reportJsonUrl: json.url,
      retentionPolicy: "final-reports-and-private-finalisation-evidence",
      sourceRefresh,
      podcastGrowth: { discoveryStatus: podcastGrowth.discovery.status, bookSalesStatus: podcastGrowth.bookSales.status },
      ramsDispatch,
      synthesisState: council.synthesisState,
    },
  });

  info("audit.content-master.complete", {
    sessionId,
    synthesisState: council.synthesisState,
    ramsStatus: ramsDispatch.status,
    sourceSessions,
  });

  const result = {
    ok: synthesisComplete && ramsDispatch.ok !== false && ramsDispatch.status !== "disabled",
    remediationPending: synthesisComplete && ramsDispatch.status === "awaiting-remediation",
    synthesisState: council.synthesisState,
    error: synthesisComplete ? (ramsDispatch.status === "disabled" ? "RAMS remediation dispatch is disabled"
      : ramsDispatch.ok === false ? "RAMS dispatch failed" : null) : "Content master synthesis incomplete",
    auditType: AUDIT_TYPE,
    sessionId,
    reportPrefix,
    reportUrl: pdf.url,
    reportPdfUrl: pdf.url,
    reportHtmlUrl: htmlReport.url,
    reportJsonUrl: json.url,
    latestUrl: latest.url,
    sourceRefresh,
    ramsDispatch,
    councilSeats: council.councilRecord?.seats?.length || 0,
  };
  await updateContentFinalisation(claim, state => {
    state.attempts.at(-1).status = synthesisComplete ? "completed" : "incomplete";
    state.attempts.at(-1).finishedAt = new Date().toISOString();
    state.result = result;
    return state;
  }, { allowExpired: true });
  return result;
  } catch (error) {
    await updateContentFinalisation(claim, state => {
      state.attempts.at(-1).status = "failed";
      state.attempts.at(-1).finishedAt = new Date().toISOString();
      state.attempts.at(-1).error = String(error?.message || error).slice(0, 500);
      return state;
    }, { allowExpired: true }).catch(() => {});
    throw error;
  }
}

// Both the existing monthly adapter and the authenticated operator route use
// this same persistent allowance. No source runner or latest pointer is read.
export async function retryContentAuditFinalisation(sessionId, auditMonth) {
  const snapshot = await loadContentSourceSnapshot(sessionId, auditMonth);
  // A crash can leave the immutable source write committed before the empty
  // state write. If absent, initialise it conditionally; never replace a claim.
  await persistContentSourceSnapshot(snapshot);
  const claim = await claimContentFinalisation(snapshot, { recovery: true });
  const type = "audit:content-master:route-run";
  if (!claim.claimed) return { started: false, reason: claim.reason, job: await getPublicJobFresh(type, sessionId) };
  updateJob(type, sessionId, { status: "running", phase: "content-finalisation", auditMonth,
    evidenceRetentionRequired: true, error: undefined, finishedAt: undefined });
  await flushJobStoreWrites({ throwOnError: true });
  setImmediate(() => {
    void finaliseContentSnapshot(snapshot, claim).then(async result => {
      updateJob(type, sessionId, { result, status: result.ok ? "running" : "failed",
        phase: result.remediationPending ? "awaiting-remediation" : "remediation-blocked",
        error: result.error ? { message: result.error } : undefined, evidenceRetentionRequired: true });
      await flushJobStoreWrites({ throwOnError: true });
    }).catch(async error => {
      failJob(type, sessionId, error, { phase: "content-finalisation-failed", evidenceRetentionRequired: true });
      await flushJobStoreWrites({ throwOnError: false });
    });
  });
  return { started: true, job: await getPublicJobFresh(type, sessionId) };
}

export function getContentMasterAuditStatus() {
  return {
    ok: true,
    auditType: AUDIT_TYPE,
    output: ["content-audit.pdf", "content-audit.html", "content-audit.json", "latest.json"],
    retentionPolicy: "final-reports-and-private-finalisation-evidence",
    sourceRefreshRequired: true,
    sourceFreshnessLocked: true,
    finalisationPolicy: CONTENT_FINALISATION_POLICY,
    councilSeats: CONTENT_MASTER_COUNCIL_MEMBERS.length,
    rams: {
      schemaVersion: "rams-content/v1",
      featureFlag: "CONTENT_AUDIT_TRIGGER_RAMS",
      defaultDispatchEnabled: true,
      endpoint: "POST /rebuild/content/run",
    },
  };
}

export const __contentMasterPipelineTestHooks = { assertFreshSources, finaliseContentSnapshot };
