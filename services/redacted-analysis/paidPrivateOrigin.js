import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { makeImmutablePaidCustody } from "./immutablePaidCustody.js";
import { makePaidRedactedProcessor } from "./paidProcessor.js";
import { before, MAX_BODY_BYTES, readBoundedJson, REQUEST_DEADLINE_MS, SCHEMA } from "./policy.js";

export const PAID_ANALYSE = "/ops/redacted-analysis/paid/analyse";
const HOST = "aims.zeroth-kara.internal:18768";
const SCOPED_TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
const STATUS = new Map([
  ["invalid", 400], ["secret_detected", 400], ["quota_exhausted", 429],
  ["disabled", 503], ["unverified", 503], ["processor_unavailable", 503],
]);

function single(req, name) {
  return req.headersDistinct[name]?.length === 1;
}

function authenticated(req, token) {
  if (!token || !single(req, "authorization")) return false;
  const received = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.headers.authorization)?.[1];
  return received?.length === token.length && timingSafeEqual(Buffer.from(received, "ascii"), token);
}

function send(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Connection": "close",
  });
  res.end(JSON.stringify(body));
}

const fail = (res, status, reason) => send(res, status, { schema: SCHEMA, ok: false, reason });

/**
 * Separate, unmounted paid origin; never attach to the public AIMS server.
 * No settings flag or credential alone can start or authorize this server.
 * The deployment owns the verified mesh binding, caller attestation and fresh
 * account/ledger evidence. No verifier receives request headers or content.
 */
export function makePaidPrivateOrigin({ enabled = false, paidScopedToken, verifyPrivateIngress,
  readReleaseAuthority, grant, sendOnce, readVerifiedEvidence, dedicatedOpenRouterKey, transport, now = Date.now } = {}) {
  const token = typeof paidScopedToken === "string" && SCOPED_TOKEN.test(paidScopedToken)
    && paidScopedToken !== dedicatedOpenRouterKey ? Buffer.from(paidScopedToken, "ascii") : null;
  const custody = makeImmutablePaidCustody({ grant, sendOnce, readVerifiedEvidence, now });
  const processor = makePaidRedactedProcessor({ enabled, readReleaseAuthority, custody, dedicatedOpenRouterKey, transport, now });
  const server = createServer({
    maxHeaderSize: 4096, headersTimeout: 3000, requestTimeout: 16000, connectionsCheckingInterval: 500,
  }, (req, res) => {
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableFinished) controller.abort(); });
    void handle(req, res, controller.signal).catch(() => fail(res, 503, "unverified"));
  });
  server.maxConnections = 8;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(16000, (socket) => socket.destroy());
  server.on("checkContinue", (_req, res) => fail(res, 404, "invalid"));
  server.on("checkExpectation", (_req, res) => fail(res, 404, "invalid"));
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.on("connect", (_req, socket) => socket.destroy());
  server.on("clientError", (_error, socket) => socket.destroy());

  async function handle(req, res, signal) {
    const start = now();
    const deadline = start + REQUEST_DEADLINE_MS;
    if (req.method !== "POST" || req.url !== PAID_ANALYSE || !single(req, "host") || req.headers.host !== HOST
      || !authenticated(req, token) || typeof verifyPrivateIngress !== "function") return fail(res, 404, "invalid");
    let verified;
    try {
      verified = await before(start + 1000, now, signal, (scope) => verifyPrivateIngress({
        localAddress: req.socket.localAddress, peerAddress: req.socket.remoteAddress, signal: scope,
      }));
    } catch { /* deny without reflecting the attestation failure */ }
    if (verified !== true) return fail(res, 404, "invalid");
    if (enabled !== true) return fail(res, 503, "disabled");
    if (!single(req, "content-type") || !single(req, "content-length")
      || ["transfer-encoding", "content-encoding", "upgrade", "expect"].some((key) => req.headers[key] !== undefined)) {
      return fail(res, 400, "invalid");
    }
    let input;
    try {
      input = await before(Math.min(deadline, now() + 3000), now, signal, (scope) => readBoundedJson({
        headers: new Headers(req.headers), body: Readable.toWeb(req),
      }, MAX_BODY_BYTES, scope, { canonical: true }));
    } catch { return fail(res, 400, "invalid"); }
    const result = await before(deadline, now, signal, (scope) => processor.analyse(input, { signal: scope }));
    if (result.ok === true) return send(res, 200, result);
    const status = STATUS.get(result.reason);
    return status ? fail(res, status, result.reason) : fail(res, 503, "unverified");
  }
  return server;
}
