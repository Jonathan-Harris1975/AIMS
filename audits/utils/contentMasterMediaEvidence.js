// Compact allowlisted data for the existing Council calls, never arbitrary
// source/provider text or full media. No extra inference requests are made.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const bounded = (value, total) => count(value) !== null && total !== null && value <= total ? value : null;
const iso = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ? value : null;
const date = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;

export function buildMonthlyMediaEvidence({ podcastGrowth = {}, visualQuality = {}, newsletterAudit = {} } = {}) {
  const { video = {}, artwork = {} } = visualQuality;
  const videoCount = ["observed", "no-evidence"].includes(video.status) ? count(video.completedRenders) : null;
  const frames = bounded(video.renderedFrameEvidence, videoCount);
  const discovery = podcastGrowth.discovery || {};
  const intelligence = podcastGrowth.intelligence || {};
  const observedChart = Array.isArray(intelligence.charts?.charts) && intelligence.charts.charts.some(chart =>
    Boolean(chart?.sourceUrl) && ["complete", "partial"].includes(chart.status) && Array.isArray(chart.shows)
    && chart.shows.some(show => show?.status === "ranked" && Number.isSafeInteger(show.rank) && show.rank > 0));
  const measure = Array.isArray(discovery.observations) && ["partial", "complete"].includes(discovery.status)
    ? discovery.observations.length : null;
  return {
    schemaVersion: "content-master-media-evidence/v1",
    video: {
      source: "AIMS retained finished-render job QA",
      collectedAt: iso(visualQuality.generatedAt),
      window: "rolling 31-day completed-job sample",
      completedRenders: videoCount,
      renderedFrameReviews: frames,
      audioReviewed: bounded(video.audioEvidence, videoCount),
      timestampedCaptionReviews: bounded(video.captionEvidence, videoCount),
      publishedAssetVerification: "not-observed",
    },
    artwork: {
      source: "AIMS retained generation and QA records",
      collectedAt: iso(visualQuality.generatedAt),
      records: count(artwork.records),
      qaAccepted: bounded(artwork.qaAccepted, count(artwork.records)),
      liveCampaignPerformance: "not-observed",
    },
    newsletter: {
      source: "issue-level newsletter audit v2",
      schemaVersion: "newsletter-council-assessment/v1",
      profiles: Array.isArray(newsletterAudit.profiles) ? newsletterAudit.profiles.map((profile) => ({
        profileId: profile.profileId || null,
        sourceCoverage: profile.sourceCoverage?.status || "unverified",
        editorialReviewed: count(profile.editorialSummary?.reviewed),
        editorialUnverified: count(profile.editorialSummary?.unverified),
        editorialPass: count(profile.editorialSummary?.pass),
        editorialRevise: count(profile.editorialSummary?.revise),
        editorialQuarantine: count(profile.editorialSummary?.quarantine),
        imageSample: profile.imageSample ? {
          eligibleAssetCount: count(profile.imageSample.eligibleAssetCount),
          sampleSize: count(profile.imageSample.sampleSize),
          reviewedCount: count(profile.imageSample.reviewedCount),
          skippedOrUnavailableCount: count(profile.imageSample.skippedOrUnavailableCount),
          selectionMethod: String(profile.imageSample.selectionMethod || "unrecorded"),
          status: String(profile.imageSample.status || "unverified"),
          reviewedAssetIds: Array.isArray(profile.imageSample.reviewedAssetIds) ? profile.imageSample.reviewedAssetIds.slice(0, 50) : [],
        } : null,
      })) : [],
      limitations: [
        "Source URLs were recorded but not fetched; factual accuracy is unverified without source-page evidence.",
        "Image review covers a deterministic sample of stored newsletter hero assets; licence and exact generation provenance remain unverified.",
        "A report artifact does not prove newsletter delivery or publication.",
      ],
    },
    podcast: {
      source: "retained public search API discovery samples and separate private intelligence appendix",
      snapshotDate: date(discovery.snapshotDate),
      searchSamples: count(measure),
      chartRankings: observedChart ? "source-qualified-ranks-in-private-appendix" : "not-observed",
      fullEpisodeAudioQuality: "not-observed",
      audienceAndBookSaleAttribution: "not-observed",
    },
  };
}

export function applyMonthlyMediaEvidenceLimits(council, evidence) {
  if (!evidence || !council) return council;
  council.mediaEvidence = evidence;
  const limitations = [
    "Podcast transcript excerpts do not verify full-episode audio, delivery, listening figures or chart positions.",
    "Discovery samples and generation records do not prove book-sale attribution or live-platform performance.",
  ];
  const video = evidence.video;
  const existing = council.scorecard?.blotatoShorts;
  if (existing && !video.renderedFrameReviews) {
    council.scorecard.blotatoShorts = {
      score: null, status: "Not verified",
      basis: "No retained rendered-frame QA evidence was observed. Text or analytics do not verify finished videos.",
    };
  } else if (existing && existing.score !== null) {
    // Replace unconstrained score prose with a deterministic evidence boundary.
    // The Council's other observations may still name uncertainty, but the
    // aggregate score must never look like a complete published-video audit.
    council.scorecard.blotatoShorts = {
      score: existing.score, status: "Sample-only",
      basis: `Limited to ${video.renderedFrameReviews} retained rendered-frame QA review(s). Published-platform playbacks were not independently verified.`,
    };
  }
  if (!video.audioReviewed) limitations.push("Rendered-video audio quality was not verified.");
  if (!video.timestampedCaptionReviews) limitations.push("Rendered-video caption timing was not verified.");
  if (council.councilRecord) {
    council.councilRecord.unresolvedVerificationItems = [...new Set([
      ...(council.councilRecord.unresolvedVerificationItems || []), ...limitations,
    ])];
  }
  return council;
}
