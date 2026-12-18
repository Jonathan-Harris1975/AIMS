import { safeMonthlyAuditSession } from "./monthlyAuditRecovery.js";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const AUDIT_BUCKET_ALIAS = "audits";
const AUDIT_BUCKET_ENV = "R2_BUCKET_AUDITS";

function cleanEnv(name) {
  return String(process.env[name] || "").trim();
}

function normaliseAuditKey(value) {
  const key = String(value || "").trim().replace(/^\/+/, "");
  if (!key || key.includes("..") || /[?#\x00-\x1f\x7f]/.test(key)) return "";
  return key;
}

export function getAuditPublishConfig() {
  const bucketName = getAuditBucketName();
  return {
    bucketAlias: AUDIT_BUCKET_ALIAS,
    bucketEnv: AUDIT_BUCKET_ENV,
    publicBaseEnv: null,
    bucketName,
    publicBaseUrl: null,
    accessMode: "private-r2",
    storageUri: bucketName ? `r2://${bucketName}` : null,
  };
}

export function getAuditBucketName() {
  return cleanEnv(AUDIT_BUCKET_ENV);
}

export function getAuditPublicBaseUrl() {
  return "";
}

export function assertAuditR2Config() {
  const bucket = getAuditBucketName();
  if (!bucket) {
    throw new Error(`${AUDIT_BUCKET_ENV} must be configured for private audit artefact storage`);
  }
  return {
    bucket,
    publicBaseUrl: null,
    bucketAlias: AUDIT_BUCKET_ALIAS,
    accessMode: "private-r2",
    storageUri: `r2://${bucket}`,
  };
}

function getClient(options = {}) {
  return new S3Client({
    ...options,
    region: process.env.R2_REGION || "auto",
    endpoint: process.env.R2_ENDPOINT,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
  });
}

function buildPrivateReference(key) {
  const { bucket } = assertAuditR2Config();
  const cleanKey = normaliseAuditKey(key);
  if (!cleanKey) throw new Error("Invalid audit artefact object key");
  return `r2://${bucket}/${cleanKey}`;
}

function isUsableArtefactUrl(value) {
  if (value === undefined || value === null) return false;
  const text = String(value).trim();
  if (!text) return false;
  return !["undefined", "null", "false"].includes(text.toLowerCase());
}

function flattenArtefactValues(value) {
  if (Array.isArray(value)) return value.flatMap(flattenArtefactValues);
  if (value && typeof value === "object") return Object.values(value).flatMap(flattenArtefactValues);
  return [value];
}

function artefactUrlsFromPayload(payload = {}) {
  const direct = [
    payload.reportUrl,
    payload.reportHtmlUrl,
    payload.reportJsonUrl,
    payload.summaryUrl,
    payload.coverageUrl,
    payload.executionUrl,
    payload.preflightUrl,
    payload.evidenceUrl,
    payload.reconciliationUrl,
    payload.screenshotManifestUrl,
    payload.focusedPageAppendixUrl,
    payload.repositoryIssueAppendixUrl,
    payload.mandatoryMobileScorecardUrl,
    payload.responsiveFixAppendixUrl,
    payload.latestUrl,
  ];
  const artefactValues = payload.artefacts && typeof payload.artefacts === "object"
    ? flattenArtefactValues(payload.artefacts)
    : [];
  return [...direct, ...artefactValues]
    .filter(isUsableArtefactUrl)
    .map((value) => String(value).trim());
}

// Legacy HTTP-shaped callback values are accepted only as object-key carriers.
// AIMS never fetches them anonymously; it extracts the key and reads private R2.
export function auditKeyFromPublicUrl(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const { bucket } = assertAuditR2Config();

  if (text.startsWith("r2://")) {
    const prefix = `r2://${bucket}/`;
    if (!text.startsWith(prefix)) return "";
    return normaliseAuditKey(text.slice(prefix.length));
  }

  if (/^https?:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      const key = normaliseAuditKey(decodeURIComponent(parsed.pathname).replace(/^\/+/, ""));
      return key.startsWith("audits/") ? key : "";
    } catch {
      return "";
    }
  }

  return normaliseAuditKey(text);
}

export function assertAuditArtifactUrls(payload = {}, { requireAny = true } = {}) {
  const { bucket } = assertAuditR2Config();
  const locations = artefactUrlsFromPayload(payload);
  if (requireAny && !locations.length) {
    throw new Error("Completed audit callback did not include any artefact references");
  }

  const invalid = locations.filter((location) => {
    const key = auditKeyFromPublicUrl(location);
    return !key || !key.startsWith("audits/");
  });
  if (invalid.length) {
    throw new Error(`Audit artefact reference(s) are outside private R2 bucket ${bucket}: ${invalid.join(", ")}`);
  }

  return {
    ok: true,
    urls: locations,
    references: locations,
    bucket,
    accessMode: "private-r2",
  };
}

export function assertCompletedAuditArtifactUrls(payload = {}) {
  return assertAuditArtifactUrls(payload, { requireAny: true });
}

async function bodyToString(body) {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  if (typeof body.transformToString === "function") return body.transformToString();
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export async function readAuditText({ key }) {
  const cleanKey = normaliseAuditKey(key);
  if (!cleanKey) throw new Error("readAuditText requires a valid key");
  const { bucket } = assertAuditR2Config();
  const client = getClient();
  const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: cleanKey }));
  return bodyToString(response.Body);
}

export async function readAuditJson({ key }) {
  const text = await readAuditText({ key });
  return JSON.parse(text);
}

// Advisory imports must not inherit generic audit read retries or buffer an unbounded object.
export async function readBoundedAuditJson({ key, signal, maxBytes = 128 * 1024, withEtag = false }) {
  const cleanKey = normaliseAuditKey(key);
  if (!cleanKey || !signal || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 128 * 1024) {
    throw new Error("Invalid bounded audit import");
  }
  const { bucket } = assertAuditR2Config();
  const client = getClient({ maxAttempts: 1 });
  try {
    const { Body, ContentLength, ETag } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: cleanKey }), { abortSignal: signal });
    const abort = () => Body?.destroy?.();
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      if (!Body?.[Symbol.asyncIterator] || ContentLength > maxBytes) throw new Error("Audit import body is missing or too large");
      const chunks = [];
      let bytes = 0;
      for await (const chunk of Body) {
        signal.throwIfAborted();
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > maxBytes) throw new Error("Audit import body exceeded its byte ceiling");
        chunks.push(buffer);
      }
      signal.throwIfAborted();
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!withEtag) return value;
      if (!ETag) throw new Error("Audit object has no conditional-write identity");
      return { value, etag: ETag };
    } finally {
      signal.removeEventListener("abort", abort);
      Body?.destroy?.();
    }
  } finally { client.destroy(); }
}

// Conditional-write only. Never retry a timed-out ledger reservation against another object version.
export async function writeBoundedAuditJson({ key, payload, etag, signal }) {
  const cleanKey = normaliseAuditKey(key);
  if (!cleanKey || !signal || (etag != null && (typeof etag !== "string" || !etag || etag.length > 180))) {
    throw new Error("Invalid bounded audit ledger write");
  }
  const body = JSON.stringify(payload);
  if (!body || Buffer.byteLength(body) > 128 * 1024) throw new Error("Invalid bounded audit ledger body");
  const { bucket } = assertAuditR2Config();
  const client = getClient({ maxAttempts: 1 });
  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket, Key: cleanKey, Body: body, ContentType: "application/json", CacheControl: "no-store, max-age=0",
      ...(etag ? { IfMatch: etag } : { IfNoneMatch: "*" }),
    }), { abortSignal: signal });
  } finally { client.destroy(); }
}

async function putObject({ key, body, contentType, ifMatch, ifNoneMatch }) {
  const cleanKey = normaliseAuditKey(key);
  if (!cleanKey) throw new Error("Audit publish requires a valid key");
  const { bucket } = assertAuditR2Config();
  const client = getClient();
  await client.send(new PutObjectCommand({
    Bucket: bucket,
    Key: cleanKey,
    Body: body,
    ContentType: contentType,
    CacheControl: "no-store, max-age=0",
    ...(ifMatch ? { IfMatch: ifMatch } : {}),
    ...(ifNoneMatch ? { IfNoneMatch: ifNoneMatch } : {}),
  }));
  const uri = buildPrivateReference(cleanKey);
  return { key: cleanKey, url: uri, uri, bucketAlias: AUDIT_BUCKET_ALIAS };
}

async function putJson(key, payload, conditions = {}) {
  return putObject({
    key,
    body: JSON.stringify(payload, null, 2),
    contentType: "application/json; charset=utf-8",
    ...conditions,
  });
}

export async function publishAuditJson({ key, payload, ifMatch, ifNoneMatch }) {
  if (!key) throw new Error("publishAuditJson requires key");
  return putJson(key, payload, { ifMatch, ifNoneMatch });
}

export async function publishAuditText({ key, text, contentType = "text/plain; charset=utf-8" }) {
  if (!key) throw new Error("publishAuditText requires key");
  return putObject({ key, body: String(text ?? ""), contentType });
}

export async function publishAuditBuffer({ key, body, contentType = "application/octet-stream" }) {
  if (!key) throw new Error("publishAuditBuffer requires key");
  if (!(body instanceof Uint8Array) && !Buffer.isBuffer(body)) {
    throw new Error("publishAuditBuffer requires a Buffer or Uint8Array body");
  }
  return putObject({ key, body, contentType });
}

export async function publishAuditRequest({ auditType, sessionId, payload, reportPrefix }) {
  const key = `${reportPrefix}/request.json`;
  const document = {
    auditType,
    sessionId,
    generatedAt: new Date().toISOString(),
    payload,
  };
  const published = await putJson(key, document);
  return { key, url: published.url, uri: published.uri };
}

export async function publishAuditLatest({ auditType, sessionId, payload, ifMatch, ifNoneMatch }) {
  const key = `audits/${auditType}/latest.json`;
  const document = {
    auditType,
    sessionId,
    updatedAt: new Date().toISOString(),
    ...payload,
  };
  const published = await putJson(key, document, { ifMatch, ifNoneMatch });
  return { key, url: published.url, uri: published.uri };
}

function normaliseKeepPrefix(value) {
  const cleaned = String(value || "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
  return cleaned ? `${cleaned}/` : "";
}

function shouldKeepAuditKey({ key, prefixRoot, keepNames, keepPrefixes }) {
  const relative = key.slice(prefixRoot.length);
  const leaf = relative.split("/").pop() || "";
  if (keepNames.has(leaf)) return true;
  return keepPrefixes.some((prefix) => relative.startsWith(prefix));
}

export async function cleanupAuditPrefix({ reportPrefix, keepNames = [], keepPrefixes = [] }) {
  if (!reportPrefix) return { deleted: [] };
  const { bucket } = assertAuditR2Config();
  const keep = new Set(keepNames);
  const preservedPrefixes = keepPrefixes.map(normaliseKeepPrefix).filter(Boolean);
  const client = getClient();
  let continuationToken;
  const keysToDelete = [];
  const prefixRoot = `${reportPrefix.replace(/\/$/, "")}/`;

  do {
    const response = await client.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefixRoot,
      ContinuationToken: continuationToken,
    }));

    for (const item of response.Contents || []) {
      const key = item.Key || "";
      if (!key) continue;
      if (!shouldKeepAuditKey({ key, prefixRoot, keepNames: keep, keepPrefixes: preservedPrefixes })) {
        keysToDelete.push({ Key: key });
      }
    }

    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);

  if (!keysToDelete.length) {
    return { deleted: [], remaining: [] };
  }

  const deleted = [];
  for (let index = 0; index < keysToDelete.length; index += 1000) {
    const batch = keysToDelete.slice(index, index + 1000);
    await client.send(new DeleteObjectsCommand({
      Bucket: bucket,
      Delete: { Objects: batch, Quiet: true },
    }));
    deleted.push(...batch.map((item) => item.Key));
  }

  const remaining = [];
  continuationToken = undefined;
  do {
    const response = await client.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefixRoot,
      ContinuationToken: continuationToken,
    }));
    for (const item of response.Contents || []) {
      const key = item.Key || "";
      if (!key) continue;
      if (!shouldKeepAuditKey({ key, prefixRoot, keepNames: keep, keepPrefixes: preservedPrefixes })) {
        remaining.push(key);
      }
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);

  if (remaining.length) {
    const err = new Error(`Audit cleanup left ${remaining.length} object(s) under ${reportPrefix}`);
    err.remainingKeys = remaining.slice(0, 50);
    throw err;
  }

  return { deleted, remaining };
}

export default {
  publishAuditJson,
  publishAuditText,
  publishAuditBuffer,
  publishAuditRequest,
  publishAuditLatest,
  readAuditJson,
  readAuditText,
  auditKeyFromPublicUrl,
  cleanupAuditPrefix,
  assertAuditR2Config,
  assertAuditArtifactUrls,
  assertCompletedAuditArtifactUrls,
  getAuditBucketName,
  getAuditPublicBaseUrl,
  getAuditPublishConfig,
};


// Verify an exact retained artefact exists without reading the report body.
export async function headAuditArtifact(key) {
  const { bucket } = assertAuditR2Config();
  const safeKey = normaliseAuditKey(key);
  if (!safeKey) throw new Error("Invalid audit artefact object key");
  try {
    const result = await getClient().send(new HeadObjectCommand({ Bucket: bucket, Key: safeKey }));
    return { bytes: Number(result.ContentLength) || 0, url: buildPrivateReference(safeKey), etag: result.ETag || null };
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 404 || ["NoSuchKey", "NotFound"].includes(error?.name || error?.code)) return null;
    throw error;
  }
}


// Used once when adopting a pre-ledger monthly audit that outlived job-status TTL.
export async function listMonthlyAuditReportKeys(family, month) {
  if (!["website", "content-master"].includes(family) || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) {
    throw new Error("Invalid monthly audit report prefix");
  }
  const { bucket } = assertAuditR2Config();
  const client = getClient();
  const prefix = `audits/${family}/${month}/`;
  const rows = [];
  let cursor;
  for (let page = 0; page < 3; page += 1) {
    const listed = await client.send(new ListObjectsV2Command({
      Bucket: bucket, Prefix: prefix, MaxKeys: 100,
      ...(cursor ? { ContinuationToken: cursor } : {}),
    }));
    const base = family === "website" ? "website-audit.json" : "content-audit.json";
    for (const row of listed.Contents || []) {
      const [sessionId, leaf, ...rest] = String(row.Key || "").slice(prefix.length).split("/");
      if (leaf === base && !rest.length && safeMonthlyAuditSession(family === "website" ? "website" : "aims", sessionId)) {
        rows.push({ sessionId, modified: row.LastModified?.getTime() || 0 });
      }
    }
    if (!listed.IsTruncated) return rows.sort((a, b) => b.modified - a.modified).map(row => row.sessionId);
    if (!listed.NextContinuationToken || listed.NextContinuationToken === cursor) break;
    cursor = listed.NextContinuationToken;
  }
  throw new Error("Monthly audit archive search exceeded its evidence bound; refusing to assume no prior report");
}
