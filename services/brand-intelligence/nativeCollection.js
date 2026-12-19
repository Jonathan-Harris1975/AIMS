import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { ensureBucketKey } from "../shared/utils/r2-client.js";
import { getNewsletterProfile } from "../newsletter/config/profiles.js";

const ONE_DAY = 86_400_000;
const OWN_FEED = "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml";
const OWN_SITE = "https://jonathan-harris.online";
const MAX_FEED_BYTES = 512 * 1024;
const MAX_MANIFEST_BYTES = 12 * 1024;
const MAX_WEBSITE_REPORT_BYTES = 1024 * 1024;
const DECIMAL = /^[1-9][0-9]*$/;
const UTC = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?)(?:Z|[+-]\d\d:\d\d)$/;
const keySegment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const status = ["available", "partial"];

const isoValue = value => typeof value === "string" && UTC.test(value) ? Date.parse(value) : NaN;
const within = (instant, bounds) => Number.isFinite(instant) && instant >= bounds.start && instant < bounds.end;
const array = value => Array.isArray(value) ? value : [];
const verifiedValue = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;
const dateOnly = ms => new Date(ms).toISOString().slice(0, 10);
const row = (source, brand, methodology, sourceRef, comparisonKey, coverage, value) =>
  ({ source, brand, methodology, sourceRef, comparisonKey, coverage, value });

function https(value) {
  try { const uri = new URL(value); return uri.protocol === "https:" && !uri.username && !uri.password; } catch { return false; }
}

export function readPodcastPublicationMetric(xml, bounds, month, now) {
  if (typeof xml !== "string" || Buffer.byteLength(xml) > MAX_FEED_BYTES || /<![\s]*(DOCTYPE|ENTITY)/i.test(xml) ||
      XMLValidator.validate(xml) !== true) return null;
  const parser = new XMLParser({
    ignoreAttributes: false, processEntities: false, parseTagValue: false,
    isArray: (name, path) => path === "rss.channel.item" || path === "rss.channel.atom:link",
  });
  const channel = parser.parse(xml)?.rss?.channel;
  if (!array(channel?.["atom:link"]).some(link => link["@_rel"] === "self" && link["@_href"] === OWN_FEED)) return null;
  const generatedAt = Date.parse(channel.lastBuildDate);
  if (!Number.isFinite(generatedAt) || generatedAt < bounds.end || generatedAt > now) return null;
  const episodes = array(channel.item);
  if (episodes.length > 500) return null;
  const seen = new Set();
  for (const ep of episodes) {
    const at = Date.parse(ep?.pubDate);
    const guid = ep?.guid?.["#text"] ?? ep?.guid;
    const enclosure = ep?.enclosure;
    if (within(at, bounds) && typeof guid === "string" && keySegment.test(guid) &&
        enclosure?.["@_type"] === "audio/mpeg" && https(enclosure?.["@_url"]) && DECIMAL.test(enclosure?.["@_length"])) seen.add(guid);
  }
  // Feed observations prove the episodes present, never retention completeness or listening.
  return seen.size ? row("podcast", "turings-torch", "owned_podcast_receipt",
    "turing-torch-rss:" + month, "turing-torch-r2-feed-present-v1", "partial", seen.size) : null;
}

export function readSocialPublicationMetric(publishing, bounds, month, now) {
  if (publishing?.schemaVersion !== "social-publishing-outcomes/v1" ||
      !Number.isFinite(isoValue(publishing.observedAt)) || isoValue(publishing.observedAt) > now ||
      array(publishing.slots).length > 1000) return null;
  const observed = new Set();
  for (const slot of array(publishing.slots)) {
    if (slot?.required !== true || array(slot.destinations).length > 30 ||
        array(slot.receipts).length > 200 || !["onTime", "late", "missingOrUnverified"].includes(slot.publicationOutcome)) continue;
    for (const item of array(slot.receipts)) {
      const published = isoValue(item?.publishedAt);
      const verified = isoValue(item?.observedAt);
      if (item?.status !== "published" || !array(slot.destinations).includes(item.destination) ||
          !within(published, bounds) || !Number.isFinite(verified) || verified < published || verified > now ||
          typeof item.postId !== "string" || item.postId.length > 400 || !item.postId ||
          !array(slot.providerIds).some(provider => provider?.provider === slot.provider &&
            provider.id === (item.providerPostId ?? item.providerId) &&
            (provider.destination === item.destination || array(provider.targets).some(target =>
              `${target.platform}:${target.accountId}` === item.destination)))) continue;
      observed.add(JSON.stringify([item.destination, item.postId]));
    }
  }
  return observed.size ? row("social", "jonathan-harris", "owned_provider_receipt",
    "brand-social-retained:" + month, "verified-owned-social-destinations-v1", "partial", observed.size) : null;
}

function newsletterMetric(manifests, bounds, month, now) {
  const issues = new Set();
  for (const { date, id, value } of manifests) {
    const sent = isoValue(value?.sentAt);
    const observed = isoValue(value?.updatedAt);
    if (!value || !keySegment.test(id) || Math.abs(Date.parse(date + "T00:00:00Z") - sent) >= 2 * ONE_DAY ||
        value.campaignId !== "aims-" + id || value.listId !== "ai-edge" || value.provider !== "aims-onecom" ||
        value.status !== "dispatched" || value.campaignStatus !== "sent" ||
        !within(sent, bounds) || !Number.isFinite(observed) || observed < sent || observed > now) continue;
    issues.add(id);
  }
  return issues.size ? row("newsletter", "ai-edge", "owned_newsletter_receipt",
    "ai-edge-campaign-receipts:" + month, "ai-edge-fully-dispatched-campaigns-v1", "partial", issues.size) : null;
}

function ownSearchMetric(reports, bounds, month, now) {
  const values = new Set();
  for (const report of reports) {
    if (report?.reportStatus !== "complete" || report.websiteUrl !== OWN_SITE ||
        !Number.isFinite(isoValue(report.generatedAt)) || isoValue(report.generatedAt) < bounds.end ||
        isoValue(report.generatedAt) > now) continue;
    const evidence = report.sourceStages?.digitalGrowth?.measuredEvidence;
    const clicks = evidence?.sources?.searchConsole;
    if (evidence?.schemaVersion !== "website-measurement-evidence/v1" || evidence.origin !== OWN_SITE ||
        evidence.period?.month !== month || evidence.period?.start !== dateOnly(bounds.start) ||
        evidence.period?.end !== dateOnly(bounds.end - ONE_DAY) || !status.includes(clicks?.status) ||
        clicks.provider !== "google-search-console" || !verifiedValue(clicks.metrics?.clicks) ||
        clicks.status !== "available") continue;
    values.add(clicks.metrics.clicks);
  }
  // Different native source totals for one month cannot be selected by convenience.
  return values.size === 1 ? row("seo", "jonathan-harris", "owned_search_export", "website-council-owned-search:" + month,
    "owned-search-console-site-provider-month-v1", "complete", [...values][0]) : null;
}

const bounded = async fun => { try { return await fun(); } catch { return null; } };
export async function collectNativeBrandMeasurements({ publishing, month, bounds, now, approvedSources = [],
  loadSources = loadPrivateBrandSources }) {
  const allowed = new Set(approvedSources);
  const [rss, newsletter, website] = await Promise.all([
    allowed.has("podcast") ? bounded(() => loadSources("podcast", month)) : null,
    allowed.has("newsletter") ? bounded(() => loadSources("newsletter", month)) : null,
    allowed.has("website") ? bounded(() => loadSources("website", month)) : null,
  ]);
  return [
    await bounded(() => readPodcastPublicationMetric(rss, bounds, month, now)),
    allowed.has("social") ? readSocialPublicationMetric(publishing, bounds, month, now) : null,
    newsletterMetric(array(newsletter), bounds, month, now),
    ownSearchMetric(array(website), bounds, month, now),
  ].filter(Boolean);
}

async function readBody(client, Bucket, Key, maxBytes, signal) {
  const { Body, ContentLength } = await client.send(new GetObjectCommand({ Bucket, Key }), { abortSignal: signal });
  const abort = () => Body?.destroy?.();
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    if (!Body?.[Symbol.asyncIterator] || ContentLength > maxBytes) return null;
    let size = 0;
    const chunks = [];
    for await (const value of Body) {
      signal.throwIfAborted();
      const bytes = Buffer.from(value);
      size += bytes.length;
      if (size > maxBytes) return null;
      chunks.push(bytes);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks).toString("utf8");
  } finally { signal.removeEventListener("abort", abort); Body?.destroy?.(); }
}

// Reuse existing first-party R2 buckets only. This client never fetches public URLs.
export async function loadPrivateBrandSources(source, month) {
  if (!/^(20[0-9]{2})-(0[1-9]|1[0-2])$/.test(month) || !["podcast", "newsletter", "website"].includes(source)) return null;
  const client = new S3Client({
    region: process.env.R2_REGION || "auto", endpoint: process.env.R2_ENDPOINT,
    credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
    maxAttempts: 1,
  });
  const signal = AbortSignal.timeout(6000);
  try {
    if (source === "podcast") return await readBody(client, ensureBucketKey("podcastRss"), "turing-torch.xml", MAX_FEED_BYTES, signal);
    const profile = source === "newsletter" ? getNewsletterProfile("ai-edge") : null;
    const Bucket = ensureBucketKey(profile?.storage.htmlBucketKey ?? "audits");
    const root = profile
      ? profile.storage.keyPrefix.replace(/\/+$/, "") + "/" + month + "-"
      : "audits/website/" + month + "/";
    // A prefix is a configured first-party object key, never an origin URL.
    if (!/^[A-Za-z0-9][A-Za-z0-9_./-]{3,140}$/.test(root) || root.includes("..")) return null;
    const listed = await client.send(new ListObjectsV2Command({ Bucket, Prefix: root, MaxKeys: 500 }), { abortSignal: signal });
    if (listed.IsTruncated === true || !Array.isArray(listed.Contents) || listed.Contents.length > 500) return null;
    const leaves = listed.Contents.flatMap(({ Key }) => {
      if (typeof Key !== "string" || !Key.startsWith(root)) return [];
      const suffix = Key.slice(root.length).split("/");
      if (profile) {
        if (suffix.length !== 3 || !/^(0[1-9]|[12][0-9]|3[01])$/.test(suffix[0]) ||
            !keySegment.test(suffix[1]) || suffix[2] !== "campaign.json") return [];
        return [{ Key, date: month + "-" + suffix[0], id: suffix[1] }];
      }
      return suffix.length === 2 && keySegment.test(suffix[0]) && suffix[1] === "website-audit.json" ? [{ Key }] : [];
    });
    if (leaves.length > (profile ? 70 : 8)) return null;
    const records = [];
    for (let offset = 0; offset < leaves.length && !signal.aborted; offset += 6) {
      records.push(...await Promise.all(leaves.slice(offset, offset + 6).map(item => bounded(async () => {
        const body = await readBody(client, Bucket, item.Key, profile ? MAX_MANIFEST_BYTES : MAX_WEBSITE_REPORT_BYTES, signal);
        if (!body) return null;
        const value = JSON.parse(body);
        return profile ? { date: item.date, id: item.id, value } : value;
      }))));
    }
    if (signal.aborted || (!profile && records.some(value => value === null))) return null;
    return records.filter(Boolean);
  } finally { client.destroy(); }
}
