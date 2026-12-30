const API_ORIGIN = "https://api.impact.com";
const COURSE_HOST = "www.udemy.com";

export class AffiliateError extends Error {
  constructor(code, { status = 0, retryAfterMs = 0 } = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function canonicalUdemyCourse(value) {
  let url;
  try { url = new URL(value); } catch { throw new AffiliateError("invalid_course_url"); }
  if (url.protocol !== "https:" || url.hostname !== COURSE_HOST || url.port || url.username || url.password ||
      url.search || url.hash || !/^\/course\/[a-z0-9][a-z0-9-]*\/$/.test(url.pathname)) {
    throw new AffiliateError("invalid_course_url");
  }
  return url.href;
}

function safeHttps(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash) return null;
    return url;
  } catch { return null; }
}

function allowedDomain(host, domains) {
  return Array.isArray(domains) && domains.some((raw) => {
    const domain = String(raw).toLowerCase().trim();
    return domain === host || (domain.startsWith("*.") && host.endsWith(domain.slice(1)));
  });
}

export function validateTrackingUrl(value, programme) {
  const url = safeHttps(value);
  const base = safeHttps(programme.TrackingLink);
  if (!url || !base || !["trk.udemy.com", base.hostname].includes(url.hostname) || url.pathname === "/") {
    throw new AffiliateError("unrecognised_tracking_url");
  }
  return url.href;
}

export function selectUdemyProgramme(programmes) {
  const candidates = programmes.filter((p) => {
    const advertiser = safeHttps(p.AdvertiserUrl);
    const name = String(p.AdvertiserName || "").trim();
    return /^udemy(?:,?\s+inc\.?)?$/i.test(name) &&
      advertiser && (advertiser.hostname === "udemy.com" || advertiser.hostname.endsWith(".udemy.com")) &&
      p.ContractStatus === "Active" && /^\d+$/.test(String(p.CampaignId));
  });
  if (candidates.length !== 1) throw new AffiliateError("udemy_programme_not_uniquely_active");
  const programme = candidates[0];
  if (![true, "true"].includes(programme.AllowsDeeplinking) || !allowedDomain(COURSE_HOST, programme.DeeplinkDomains)) {
    throw new AffiliateError("udemy_deep_link_not_confirmed");
  }
  if (!safeHttps(programme.TrackingLink)) throw new AffiliateError("udemy_tracking_host_not_confirmed");
  return programme;
}

export function createImpactClient({ sid, token, fetchImpl = fetch }) {
  if (!sid || !token || /[\s:]/.test(sid) || /\s/.test(token)) throw new AffiliateError("impact_credentials_missing");
  const basePath = "/Mediapartners/" + encodeURIComponent(sid);
  const auth = "Basic " + Buffer.from(sid + ":" + token).toString("base64");
  async function request(path, method = "GET") {
    let response;
    try {
      response = await fetchImpl(API_ORIGIN + path, {
        method, redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { authorization: auth, accept: "application/json" },
      });
    } catch { throw new AffiliateError("impact_request_uncertain"); }
    if (!response.ok) {
      const seconds = Number(response.headers.get("Retry-After"));
      const retryAfterMs = seconds > 0 ? seconds * 1000 : 0;
      throw new AffiliateError("impact_http_" + response.status, { status: response.status, retryAfterMs });
    }
    try { return await response.json(); } catch { throw new AffiliateError("impact_invalid_response"); }
  }
  return {
    async listActiveProgrammes() {
      const path = basePath + "/Campaigns";
      const firstPage = path + "?InsertionOrderStatus=Active";
      let next = firstPage;
      const rows = [];
      const visited = new Set();
      while (next && visited.size < 10) {
        if (visited.has(next)) throw new AffiliateError("impact_pagination_loop");
        visited.add(next);
        const body = await request(next);
        if (!Array.isArray(body.Campaigns)) throw new AffiliateError("impact_invalid_programmes");
        rows.push(...body.Campaigns);
        const nextPage = body["@nextpageuri"] || body["@nextPageUri"] || body.NextPageUri;
        if (!nextPage) return rows;
        const url = new URL(nextPage, API_ORIGIN);
        if (url.origin !== API_ORIGIN || url.pathname !== path || url.username || url.password || url.hash) {
          throw new AffiliateError("impact_invalid_pagination");
        }
        next = url.pathname + url.search;
      }
      throw new AffiliateError("impact_pagination_limit");
    },
    async listCatalogues() {
      const body = await request(basePath + "/Catalogs");
      if (!Array.isArray(body.Catalogs) || body.Catalogs.length > 200 ||
          body["@nextpageuri"] || body["@nextPageUri"] || body.NextPageUri) {
        throw new AffiliateError("impact_catalogue_inventory_incomplete");
      }
      return body.Catalogs;
    },
    async searchCatalogue(keyword) {
      if (typeof keyword !== "string" || !/^[a-z0-9]{3,40}$/.test(keyword)) {
        throw new AffiliateError("impact_invalid_search_keyword");
      }
      const params = new URLSearchParams({ Keyword: keyword, PageSize: "20", Page: "1" });
      const body = await request(basePath + "/Catalogs/ItemSearch?" + params);
      if (!Array.isArray(body.Items) || body.Items.length > 20) throw new AffiliateError("impact_invalid_catalogue_items");
      return body.Items;
    },
    async createCourseLink(programme, courseUrl) {
      const destination = canonicalUdemyCourse(courseUrl);
      if (!/^\d+$/.test(String(programme.CampaignId))) throw new AffiliateError("invalid_programme_id");
      const params = new URLSearchParams({ Type: "Regular", DeepLink: destination });
      const body = await request(basePath + "/Programs/" + programme.CampaignId + "/TrackingLinks?" + params, "POST");
      const tracking = validateTrackingUrl(body.TrackingURL, programme);
      const returned = new URL(tracking);
      if (tracking === new URL(programme.TrackingLink).href ||
          (returned.pathname.startsWith("/c/") && returned.searchParams.get("u") !== destination)) {
        throw new AffiliateError("impact_destination_not_confirmed");
      }
      // Do not follow tracking links: that would register artificial affiliate traffic.
      // Verify redirect semantics using Impact's returned link, not a fabricated ID.
      return tracking;
    },
  };
}

export async function checkCourseAvailability(courseUrl, fetchImpl = fetch) {
  const url = canonicalUdemyCourse(courseUrl);
  try {
    const response = await fetchImpl(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10000) });
    if (response.status === 404 || response.status === 410) return "unavailable";
    if (response.ok) return "available";
    return "transient";
  } catch { return "transient"; }
}
