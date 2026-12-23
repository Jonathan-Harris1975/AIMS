import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { validPreflightConfig, verifyInferenceKeyPreflight } from "./inferenceKeyPreflight.js";
import {
  ANALYSE, before, containsCredential, exactKeys, MAX_BODY_BYTES, READINESS, readBoundedJson, REQUEST_DEADLINE_MS,
  runAnalysis, SCHEMA, validAuthority, validText, verifyPublicEndpoint,
} from "./policy.js";

const DAILY_ATTEMPTS = 20;
const SCOPED_TOKEN = /^[A-Za-z0-9_-]{32,256}$/;

function readiness(reason) {
  return {
    schema: SCHEMA, enabled: reason === "ready",
    mode: reason === "ready" ? "redacted_only" : "off", reason,
  };
}

function reply(res, status, payload) {
  if (res.destroyed) return;
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

function error(res, status, reason) {
  reply(res, status, { schema: SCHEMA, ok: false, reason });
}

function validAuth(request, scopedToken) {
  if (!SCOPED_TOKEN.test(scopedToken || "") || request.headersDistinct?.authorization?.length !== 1) return false;
  const observed = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(request.headers.authorization || "")?.[1];
  if (!observed || observed.length !== scopedToken.length) return false;
  return timingSafeEqual(Buffer.from(observed, "ascii"), Buffer.from(scopedToken, "ascii"));
}

function createLocalQuota() {
  let day = -1;
  let count = 0;
  let active = false;
  let halted = false;
  return {
    halted: () => halted,
    reserve(now) {
      const observed = Math.floor(now / 86_400_000);
      if (!Number.isSafeInteger(observed) || observed <= 0 || observed < day) return "unverified";
      if (halted) return "unverified";
      if (active) return "busy";
      if (observed > day) {
        day = observed;
        count = 0;
      }
      if (count >= DAILY_ATTEMPTS) return "exhausted";
      count += 1;
      active = true;
      return "reserved";
    },
    complete() { active = false; },
    stopUncertain() { halted = true; active = false; },
  };
}

/**
 * Private origin factory only. Never mount inside the public AIMS server/router.
 * The caller must independently verify and provide the private transport and
 * release attestations. This factory does not listen or load any secrets itself.
 */
export function makeRedactedAnalysisOrigin({
  enabled = false,
  scopedToken,
  openRouterKey,
  keyPreflight,
  verifyPrivateIngress,
  readReleaseAuthority,
  transport = globalThis.fetch,
  now = Date.now,
} = {}) {
  const quota = createLocalQuota();
  const configured = () => typeof openRouterKey === "string" && openRouterKey.length >= 20 && openRouterKey !== scopedToken
    && keyPreflight?.mode === "free" && validPreflightConfig(keyPreflight, openRouterKey)
    && !openRouterKey.startsWith("{{") && typeof readReleaseAuthority === "function" && typeof transport === "function";
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 16000, headersTimeout: 5000 }, (req, res) => {
    const client = new AbortController();
    res.once("close", () => { if (!res.writableFinished) client.abort(); });
    void handle(req, res, client.signal).catch(() => error(res, 503, "unverified"));
  });

  async function handle(req, res, signal) {
    const deadline = now() + REQUEST_DEADLINE_MS;
    const isReadiness = req.method === "GET" && req.url === READINESS;
    const isAnalysis = req.method === "POST" && req.url === ANALYSE;
    if ((!isReadiness && !isAnalysis) || !validAuth(req, scopedToken) || typeof verifyPrivateIngress !== "function") {
      return error(res, 404, "invalid");
    }

    let trusted = false;
    try {
      // Do not pass a request stream, redacted content, or bearer to the verifier.
      trusted = await before(Math.min(deadline, now() + 1000), now, signal, (scope) => verifyPrivateIngress({
        peerAddress: req.socket.remoteAddress,
        localAddress: req.socket.localAddress,
        signal: scope,
      })) === true;
    } catch { /* conceal authorization failures */ }
    if (!trusted) return error(res, 404, "invalid");
    if (isReadiness && (req.headers["transfer-encoding"] !== undefined
      || req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0")) {
      return error(res, 400, "invalid");
    }
    const off = (reason) => isReadiness ? reply(res, 200, readiness(reason)) : error(res, 503, reason);
    if (enabled !== true) return off("disabled");
    if (!configured() || quota.halted()) return off("unverified");

    let text;
    if (isAnalysis) {
      let input;
      try {
        input = await before(deadline, now, signal, (scope) => readBoundedJson({
          headers: new Headers(req.headers), body: Readable.toWeb(req),
        }, MAX_BODY_BYTES, scope));
      } catch {
        return error(res, 400, "invalid");
      }
      if (!exactKeys(input, ["schema", "acknowledged", "text"]) || input.schema !== SCHEMA
        || input.acknowledged !== true || !validText(input.text)) return error(res, 400, "invalid");
      if (containsCredential(input.text)) return error(res, 400, "secret_detected");
      text = input.text;
    }

    let proof;
    try {
      const proofDeadline = Math.min(deadline, now() + 3500);
      proof = await before(proofDeadline, now, signal, (scope) => readReleaseAuthority({ signal: scope }));
      if (!validAuthority(proof, now())) return off("unverified");
      const [publicEndpoint, keyCheck] = await before(proofDeadline, now, signal, (scope) => Promise.all([
        verifyPublicEndpoint(transport, scope),
        verifyInferenceKeyPreflight({ config: keyPreflight, key: openRouterKey, transport, signal: scope, now }),
      ]));
      if (!publicEndpoint || !keyCheck.passed) return off("unverified");
      if (!validAuthority(proof, now())) return off("unverified");
    } catch {
      return off("unverified");
    }
    if (isReadiness) return reply(res, 200, readiness("ready"));

    const reservation = quota.reserve(now());
    if (reservation === "busy" || reservation === "exhausted") return error(res, 429, "quota_exhausted");
    if (reservation !== "reserved") return off("unverified");
    try {
      if (signal.aborted || now() >= deadline || !validAuthority(proof, now())) {
        quota.complete(); // no request dispatched; do not refund the attempt
        return off("unverified");
      }
      const upstream = await before(Math.min(deadline, now() + 12000), now, signal,
        (scope) => runAnalysis(transport, { key: openRouterKey, text, signal: scope }));
      if (upstream.complete !== true) throw new Error("uncertain processor state");
      quota.complete();
      return upstream.result === null
        ? error(res, 503, "processor_unavailable")
        : reply(res, 200, { schema: SCHEMA, ok: true, result: upstream.result });
    } catch {
      quota.stopUncertain();
      return error(res, 503, "processor_unavailable");
    }
  }

  return server;
}
