import { createHash } from "node:crypto";
import { warn } from "../../../logger.js";
import getSponsor from "../../script/utils/getSponsor.js";
import { listKdpEbooks } from "../../kdp/catalogue.js";
import { getObjectAsBuffer, getObjectAsText, putPrivateJson } from "../../shared/utils/r2-client.js";
import { BookFeatureRepository } from "./repository.js";
import { candidateReferences, extractManuscript, validateExtraction } from "./assessment.js";
import { analyseCandidateContext, entityAnalysisLimits } from "./entityAnalysis.js";
import { researchCandidateSources } from "./organizationResearch.js";
import { verifyOrganisationIdentities } from "./organizationIdentity.js";
import { qualifyVerifiedOrganisations } from "./qualification.js";
import { discoverEligibleContacts } from "./contactEligibility.js";
import { createAndReviewPitch } from "./pitchWorkflow.js";
import { scheduledLondonOccurrence, verifyBook } from "./core.js";
import { controlledAssessmentAdmission } from "../services/controlledDispatchPolicy.js";
import { stableId } from "../../comms-hub/domain/ids.js";

const EXTRACTION_CONFIG_VERSION = "book-feature-pdf-v1";
const MAX_PDF_BYTES = 30 * 1024 * 1024;
const QUEUE_CAP_ERRORS = new Set(["BOOK_FEATURE_RUN_CAP", "BOOK_FEATURE_DAILY_CAP"]);
const DEFERRED_QUEUE_ERRORS = new Set([...QUEUE_CAP_ERRORS, "BOOK_FEATURE_TEST_NOT_AUTHORISED",
  "BOOK_FEATURE_ELIGIBILITY_EXPIRED", "BOOK_FEATURE_SUPPRESSED", "OUTREACH_TARGET_RESERVED", "BOOK_FEATURE_QUEUE_ADMISSION"]);

export async function resolveWeeklyBook(week, { sponsor = getSponsor, listBooks = listKdpEbooks } = {}) {
  const featured = await sponsor();
  if (featured?.source !== "featured-book-api" || !featured.title || !featured.url) {
    throw new Error("Authoritative featured-book API is unavailable; fallback selection is forbidden.");
  }
  if (featured.selection?.iso_week && Number(featured.selection.iso_week) !== Number(week.slice(-2))) {
    throw new Error("Featured-book selection is for a different ISO week.");
  }
  if (featured.selection?.year && Number(featured.selection.year) !== Number(week.slice(0, 4))) {
    throw new Error("Featured-book selection is for a different ISO year.");
  }
  const matches = (await listBooks()).filter((book) => book.title.trim().toLowerCase() === featured.title.trim().toLowerCase());
  if (matches.length !== 1) throw new Error(`Featured title matches ${matches.length} KDP records; expected exactly one.`);
  const book = verifyBook({ title: featured.title, bookUrl: featured.url }, matches[0]);
  return { book, selection: featured.selection || {}, featured };
}

export async function analysePublishedBook(book, {
  readObject = getObjectAsBuffer, readCache = getObjectAsText, writeCache = putPrivateJson,
  extract = extractManuscript,
} = {}) {
  const buffer = await readObject("kdp", book.manuscriptR2Key, { maxBytes: MAX_PDF_BYTES });
  if (!Buffer.isBuffer(buffer) || buffer.subarray(0, 5).toString() !== "%PDF-") throw new Error("Published manuscript is not a PDF.");
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const key = `outreach/book-feature/extractions/${sha256}/${EXTRACTION_CONFIG_VERSION}.json`;
  let extraction;
  try {
    const cached = JSON.parse(await readCache("kdp", key));
    if (cached.sha256 === sha256 && cached.configVersion === EXTRACTION_CONFIG_VERSION &&
        validateExtraction(cached, { sha256, configVersion: EXTRACTION_CONFIG_VERSION })) extraction = cached;
  } catch (error) {
    if (!["NoSuchKey", "NotFound"].includes(error?.name) && error?.$metadata?.httpStatusCode !== 404) throw error;
  }
  if (!extraction) {
    extraction = { ...(await extract(buffer)), configVersion: EXTRACTION_CONFIG_VERSION };
    await writeCache("kdp", key, extraction);
  }
  if (!validateExtraction(extraction, { sha256, configVersion: EXTRACTION_CONFIG_VERSION })) {
    const processed = Number(extraction?.pagesProcessed ?? extraction?.pagesAnalysed ?? extraction?.pages?.length ?? 0);
    const total = Number(extraction?.totalPages || 0);
    throw new Error(`Incomplete or invalid PDF extraction: ${processed}/${total} pages processed; unreadable or missing page evidence remains.`);
  }
  return { sha256, totalPages: extraction.totalPages, pagesAnalysed: extraction.pagesAnalysed,
    pagesProcessed: extraction.pagesProcessed ?? extraction.pagesAnalysed,
    readablePages: extraction.readablePages ?? extraction.pages.filter((page) => page.readable).length,
    coverageManifest: extraction.coverageManifest ?? extraction.pages.map((page) => {
      const characters = page.characters ?? page.text?.length ?? 0;
      let status = page.status;
      if (!status) status = characters === 0 ? "no_text_content" : page.readable ? "readable" : "insufficient_text";
      return { pdfPage: page.pdfPage, characters, status };
    }),
    sourcePages: extraction.pages.map(({ pdfPage, text, textOffsetStart }) => ({ pdfPage, text, textOffsetStart })),
    candidates: candidateReferences(extraction), cacheKey: key };
}

export async function runBookFeatureAssessment({ now = new Date(), d1, repository = d1 ? new BookFeatureRepository(d1) : null,
  resolveBook = resolveWeeklyBook, analyse = analysePublishedBook, persist = putPrivateJson,
  analyseEntities = analyseCandidateContext,
  researchOrganizations = researchCandidateSources,
  verifyOrganizations = verifyOrganisationIdentities,
  qualifyOrganizations = qualifyVerifiedOrganisations,
  discoverContacts = discoverEligibleContacts,
  draftAndReview = createAndReviewPitch,
  intelligenceLedger = null,
  heartbeatIntervalMs = 5 * 60_000, singleInboxVersion = null } = {}) {
  const occurrence = scheduledLondonOccurrence(now);
  if (!occurrence) return { ok: false, status: "blocked", reason: "Outside Tuesday/Thursday 09:00–11:00 Europe/London assessment window." };
  if (!repository) throw new Error("Durable Book Feature repository is required.");
  const mode = await repository.mode();
  if (mode.effective === "controlled_test" || singleInboxVersion !== null) {
    const approval = await controlledAssessmentAdmission(repository, "book_feature", { expectedVersion: singleInboxVersion, mode });
    if (!approval.allowed) return { ok: true, skipped: true, reason: approval.reason, dispatched: 0 };
    singleInboxVersion = approval.version;
  }
  if (!["assessment", "controlled_test"].includes(mode.effective)) {
    return { ok: false, status: "suspended", mode: mode.effective, reason: "Configured mode forbids scheduled assessment." };
  }
  const { book, selection } = await resolveBook(occurrence.week);
  const campaign = await repository.campaign(occurrence.week, book, selection);
  const lease = await repository.claimOccurrence(occurrence, campaign.id);
  if (!lease) {
    const previous = await repository.getOccurrence(occurrence.id);
    const completed = ["completed", "completed_zero"].includes(previous?.status) && Boolean(previous.report_key);
    return { ok: completed, partialFailure: !completed, status: completed ? "already_completed" : "already_running_or_blocked",
      campaignId: campaign.id, occurrenceId: occurrence.id, dispatched: 0 };
  }
  let leaseError = null;
  let renewalInFlight = null;
  const renewLease = async () => {
    if (leaseError) throw leaseError;
    if (renewalInFlight) return renewalInFlight;
    renewalInFlight = (async () => {
      if (!await repository.renewOccurrence(lease)) {
        leaseError = Object.assign(new Error("Book Feature occurrence lease was lost."), { code: "BOOK_FEATURE_LEASE_LOST" });
        throw leaseError;
      }
    })();
    try { await renewalInFlight; } finally { renewalInFlight = null; }
  };
  const assertLease = async () => {
    if (leaseError) throw leaseError;
    if (!await repository.assertOccurrenceOwned(lease)) {
      leaseError = Object.assign(new Error("Book Feature occurrence lease expired or was taken."), { code: "BOOK_FEATURE_LEASE_LOST" });
      throw leaseError;
    }
  };
  const heartbeat = setInterval(() => { void renewLease().catch(() => {}); },
    Math.max(10, Number(heartbeatIntervalMs) || 5 * 60_000));
  heartbeat.unref?.();
  let stage = "lease_renewal";
  try {
    await renewLease();
    stage = "manuscript_analysis";
    const analysis = await analyse(book);
    // Extraction already ranks candidates by occurrence count and then name.
    // Keep the complete list as evidence while bounding paid entity analysis.
    const shortlist = analysis.candidates.slice(0, entityAnalysisLimits.maxCandidatesPerManuscript);
    const candidateSelection = {
      extracted: analysis.candidates.length,
      selected: shortlist.length,
      deferred: analysis.candidates.length - shortlist.length,
    };
    stage = "entity_analysis";
    const entityAnalysis = await analyseEntities(shortlist);
    stage = "source_research";
    const organizationResearch = await researchOrganizations(entityAnalysis.entities);
    const discoveryFailures = (organizationResearch.sources || []).filter((item) => ["search_failed", "unavailable"].includes(item.status)).length;
    stage = "identity_verification";
    const identityAnalysis = await verifyOrganizations(organizationResearch);
    stage = "qualification";
    const qualifications = qualifyOrganizations(entityAnalysis, identityAnalysis);
    if (intelligenceLedger?.enabled) {
      for (const qualification of qualifications) {
        const qualificationPassed = qualification.identity?.status === "verified" && qualification.gates?.evidence === true &&
          qualification.gates?.campaign === true && (qualification.score >= 70 ||
            (qualification.score >= 55 && qualification.gates?.enhancedValidation === true));
        const decisionKey = stableId("outdec", "book-feature-qualification", campaign.id, qualification.candidateId || "unknown-candidate");
        try {
          const decisionId = await intelligenceLedger.recordDecision({
            decisionKey,
            service: "outreach_book_feature",
            channel: "email",
            decisionKind: "qualification",
            decisionVersion: "book-feature-qualification-v1",
            policyVersion: "book-feature-qualification-v1",
            intent: "book_feature",
            proposedAction: qualificationPassed ? "qualify" : "hold",
            confidence: Math.max(0, Math.min(1, Number(qualification.score || 0) / 100)),
            eligible: qualificationPassed,
            featureSnapshot: {
              evidencePresent: qualification.gates?.evidence === true,
              qualificationPassed,
              recipientEligible: qualification.gates?.contact === true,
              lawfulBasisApproved: qualification.gates?.lawfulBasis === true,
            },
            gatesEvaluated: Object.fromEntries(Object.entries(qualification.gates || {}).filter(([key, value]) =>
              ["evidence", "identity", "contact", "lawfulBasis", "suppression", "duplicate", "qa", "campaign", "authorisation", "enhancedValidation"].includes(key) &&
              typeof value === "boolean")),
          });
          if (decisionId) await intelligenceLedger.recordOutcome({ decisionId,
            eventType: qualificationPassed ? "qualification_passed" : "qualification_rejected",
            sourceType: "book_feature_qualification", sourceRef: decisionKey, trustClass: "system_observed" });
        } catch (error) {
          warn("outreach.intelligenceLedger.captureFailed", { code: String(error?.code || error?.name || "ledger_error").slice(0, 80) });
        }
      }
    }
    await assertLease();
    stage = "evidence_persistence";
    const referenceEvidence = await repository.recordCandidateEvidence(campaign.id, analysis.sha256,
      analysis.candidates, analysis.sourcePages);
    for (const identity of identityAnalysis.organisations.filter((item) => item.status === "verified")) {
      const organisationId = createHash("sha256").update(`book-feature-org\u001f${identity.officialDomain}`).digest("hex");
      await persist("kdp", `outreach/book-feature/identity/${organisationId}/${identity.verifiedAt}.json`, identity);
    }
    stage = "qualification_persistence";
    const qualificationPersistence = await repository.persistQualifications(campaign.id, qualifications);
    const contactResults = [];
    const pitchResults = [];
    const queueResults = [];
    let queueBlockedReason = null;
    for (const qualification of qualifications.filter((item) => item.identity.status === "verified" && item.gates?.evidence === true &&
      item.gates?.campaign === true && (item.score >= 70 || (item.score >= 55 && item.gates?.enhancedValidation === true)))) {
      const organisationId = createHash("sha256").update(`book-feature-org\u001f${qualification.identity.officialDomain}`).digest("hex");
      const opportunityId = createHash("sha256").update(`${campaign.id}\u001f${organisationId}`).digest("hex");
      await assertLease();
      stage = "contact_discovery";
      const result = await discoverContacts(qualification.identity);
      stage = "contact_persistence";
      const stored = await repository.persistEligibleContacts(opportunityId, organisationId, result.contacts || []);
      contactResults.push({ candidateId: qualification.candidateId, status: result.status, reason: result.reason || null,
        eligibleContacts: stored.persisted });
      const contact = stored.contacts?.[0];
      if (stored.persisted && contact) {
        stage = "draft_and_qa";
        const pitch = await draftAndReview({ opportunityId, campaignId: campaign.id,
          facts: { organisation: { name: qualification.name, legalName: qualification.identity.legalName,
            officialDomain: qualification.identity.officialDomain }, contact: { email: contact.email, role: contact.role,
            recipientType: contact.recipientType }, book: { title: book.title, author: book.author,
            url: book.bookUrl }, evidence: qualification.identity.evidence.map((item) => ({ url: item.canonicalUrl,
            retrievedAt: item.retrievedAt, contentHash: item.contentHash })) }, allowedUrls: [book.bookUrl] }, { repository, persist });
        pitchResults.push({ candidateId: qualification.candidateId, status: pitch.status, version: pitch.version || null });
        if (pitch.status === "qa_passed" && mode.effective === "controlled_test") {
          const candidateId = qualification.candidateId;
          if (discoveryFailures || queueBlockedReason || queueResults.filter((item) => item.outboxId).length >= mode.perRunCap) {
            queueResults.push({ candidateId, status: "deferred", reason: discoveryFailures ? "book_feature_discovery_incomplete" : (queueBlockedReason || "BOOK_FEATURE_RUN_CAP") });
            continue;
          }
          try {
            await assertLease();
            stage = "controlled_queue";
            const queued = await repository.queueControlledTest({ opportunityId, recipient: mode.testRecipients[0],
              runKey: occurrence.id, expectedConfigurationVersion: singleInboxVersion,
              idempotencyKey: `${occurrence.id}:${opportunityId}:v${pitch.version}` });
            queueResults.push({ candidateId, status: "queued", duplicate: queued.duplicate, outboxId: queued.outbox?.id || null });
          } catch (error) {
            if (!DEFERRED_QUEUE_ERRORS.has(error?.code)) throw error;
            if (QUEUE_CAP_ERRORS.has(error.code) || error.code === "BOOK_FEATURE_TEST_NOT_AUTHORISED") queueBlockedReason = error.code;
            queueResults.push({ candidateId, status: "deferred", reason: error.code });
          }
        }
      }
    }
    const qaPassed = pitchResults.filter((item) => item.status === "qa_passed").length;
    const contactEligible = contactResults.filter((item) => item.eligibleContacts > 0).length;
    const queuedCount = queueResults.filter((item) => item.outboxId).length;
    const reportStatus = discoveryFailures ? "assessment_discovery_incomplete" : queuedCount ? "controlled_test_queued" : qaPassed ? "assessment_qa_passed" :
      pitchResults.length ? "assessment_qa_not_passed" : contactEligible ? "assessment_pending_draft_and_qa" :
      identityAnalysis.verified ? "assessment_no_eligible_contacts" : "assessment_identity_unverified";
    const reportKey = `outreach/book-feature/campaigns/${occurrence.week}/${occurrence.localDate}.json`;
    await assertLease();
    stage = "report_persistence";
    await persist("kdp", reportKey, { campaignId: campaign.id, occurrenceId: occurrence.id, ebookId: book.ebookId,
      title: book.title, manuscriptSha256: analysis.sha256, totalPages: analysis.totalPages,
      pagesAnalysed: analysis.pagesAnalysed, candidates: analysis.candidates, extractionCacheKey: analysis.cacheKey,
      referenceEvidence, candidateSelection, entityAnalysis, organizationResearch, identityAnalysis,
      qualifications: qualifications.map(({ identity, entity, ...item }) => ({ ...item,
        identity: { status: identity.status, officialDomain: identity.officialDomain || null, reason: identity.reason || null },
        entityId: entity?.id || null })),
      evidenceStatus: identityAnalysis.verified ? "identity_verified" : "identity_unverified",
      verifiedOrganisations: identityAnalysis.verified, scoredOpportunities: qualificationPersistence.persisted, qualifiedOpportunities: contactEligible,
      contactResults, pitchResults, queueResults,
      contactEligibleOpportunities: contactEligible, dispatched: 0, discoveryFailures,
      status: reportStatus,
      observedAt: now.toISOString() });
    await assertLease();
    const status = discoveryFailures ? "failed" : queuedCount > 0 ? "completed" : "completed_zero";
    stage = "occurrence_completion";
    const reason = discoveryFailures ? "book_feature_discovery_incomplete" : null;
    await repository.finishOccurrence(lease, status, { reportKey, errorCode: reason });
    return { ok: !discoveryFailures, status, reason, discoveryFailures, campaignId: campaign.id, occurrenceId: occurrence.id,
      pagesAnalysed: analysis.pagesAnalysed, totalPages: analysis.totalPages, candidatePhrases: analysis.candidates.length,
      candidateEvidenceRecorded: referenceEvidence.recorded, candidateSelection,
      contextClassifiedCandidates: entityAnalysis.entities.length,
      verifiedOrganisations: identityAnalysis.verified, scoredOpportunities: qualificationPersistence.persisted, qualifiedOpportunities: contactEligible,
      contactEligibleOpportunities: contactEligible,
      qaPassed: pitchResults.filter((item) => item.status === "qa_passed").length,
      queued: queuedCount, dispatched: 0 };
  } catch (error) {
    try {
      const code = typeof error?.code === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(error.code)
        ? error.code : `assessment_failed_${stage}`;
      await repository.finishOccurrence(lease, "blocked", { errorCode: code });
    } catch (cleanupError) {
      // Preserve the original failure while retaining the cleanup failure for diagnostics.
      if (error && typeof error === "object") error.cleanupError = cleanupError;
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}
