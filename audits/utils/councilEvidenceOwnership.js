// Consumers only project retained inputs. They never refetch a provider to
// turn missing evidence into a score or to settle another owner's budget.
const sources = {
  digitalGrowth: ["website-growth", "website"],
  seoAeoGeo: ["website-search", "website"],
  mobileUx: ["website-rendered-ux", "website"],
  onBrand: ["content-on-brand", "content"],
  socialPerformance: ["social-performance", "brandSocial"],
  newsletter: ["newsletter-audit", "content"],
  podcastEpisode: ["podcast-episode", "content"],
  podcastTranscript: ["podcast-transcript", "content"],
  brandSocialCouncil: ["brand-social-council", "brandSocial"],
  publishedSocial: ["content-on-brand", "content"],
  publishedPodcast: ["content-on-brand", "content"],
  publishedContent: ["content-publication", "content"],
};

const consumers = {
  website: ["digitalGrowth", "seoAeoGeo", "mobileUx"],
  content: ["onBrand", "socialPerformance", "newsletter", "podcastEpisode", "podcastTranscript",
    "brandSocialCouncil", "publishedSocial", "publishedPodcast", "publishedContent"],
  brandSocial: ["socialPerformance", "brandSocialCouncil"],
};

const statusOf = (data) => {
  if (["available", "complete", "completed"].includes(data?.status)) return "reported";
  if (["partial", "incomplete", "latest-only"].includes(data?.status)) return "partial";
  return "unavailable";
};

export function buildCouncilEvidenceOwnership(council, inputs = {}) {
  if (!Object.hasOwn(consumers, council)) throw new TypeError("Unknown council");
  const collectionOwners = new Set();
  const rows = consumers[council].map(input => {
    const [source, owner] = sources[input];
    collectionOwners.add(source);
    return { input, source, owner, status: statusOf(Object.hasOwn(inputs, input) ? inputs[input] : undefined) };
  });
  return {
    schemaVersion: "aims-council-evidence-ownership/v1",
    consumer: council,
    mode: "retained-input-only",
    providerRequestsByProjection: 0,
    upstreamCost: null,
    sharedDiscovery: {
      dispatchOwner: "shared-discovery-quota",
      coveredProviders: ["serpapi", "openpagerank"],
      coveredCollectors: ["website", "outreach"],
      consumerAccess: "retained-projections-only",
      accountEntitlement: "requires-independent-verification",
    },
    distinctSourceContracts: collectionOwners.size,
    inputs: rows,
  };
}

export function attachCouncilEvidenceOwnership(report, council, inputs) {
  return { ...report, evidenceOwnership: buildCouncilEvidenceOwnership(council, inputs) };
}
