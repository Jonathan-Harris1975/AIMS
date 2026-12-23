import { request } from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { Readable } from "node:stream";
import { makePaidAuthorityVerifier, makeVerifiedPaidRuntimeOrigin } from "./paidRuntimeDependencies.js";
import { validPaidReleaseAuthority } from "./paidProcessor.js";
import { readBoundedJson } from "./policy.js";
import { validPreflightConfig, verifyInferenceKeyPreflight } from "./inferenceKeyPreflight.js";

const PRIVATE_HOST = "aims.zeroth-kara.internal";
const AUTHORITY_HOST = "hive.liable-loreen.internal:18769";
const AUTHORITY_PORT = 18769;
const PORT = 18768;
const LEASE_PATH = "/ops/redacted-analysis/paid/lease";
const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const bad = () => new Error("paid lease unavailable");
const permit = (ip) => {
  if (typeof ip !== "string" || !isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};
const natural = (value) => typeof value === "string" && /^[1-9][0-9]{0,14}$/.test(value) ? Number(value) : NaN;

function compose(env, publicPort, interfaces) {
  const get = (key) => env["AIMS_REDACTED_PAID_" + key] || "";
  const bind = get("BIND_IPV4"), peer = get("HIVE_PEER_IPV4"), authorityHost = get("AUTHORITY_IPV4");
  const authorityToken = get("AUTHORITY_TOKEN"), paidScopedToken = get("RELAY_TOKEN");
  const dedicatedOpenRouterKey = get("PROVIDER_KEY"), secretAccessKey = get("R2_SECRET_ACCESS_KEY");
  const actualPort = Number(publicPort);
  const otherTokens = [env.AIMS_REDACTED_MESH_PROBE_TOKEN, env.AIMS_REDACTED_ANALYSIS_SERVICE_TOKEN,
    env.AIMS_API_KEY, env.AI_SUITE_API_KEY, env.AIMS_API_BEARER_TOKEN, env.AIMS_BEARER_TOKEN,
    env.AIMS_INTERNAL_API_KEY, env.OPENROUTER_API_KEY, env.OPENROUTER_API_KEY_ART, env.OPENROUTER_API_KEY_ART_BACKUP];
  if (env.NODE_ENV !== "production" || env.KOYEB_SERVICE_PRIVATE_DOMAIN !== PRIVATE_HOST
    || env.KOYEB_REGION !== "fra" || env.KOYEB_REGION !== get("REGION")
    || env.KOYEB_PORT_18768_PROTOCOL !== "tcp" || env.AIMS_REDACTED_MESH_PROBE_ENABLED === "true"
    || !Number.isSafeInteger(actualPort) || actualPort <= 0 || actualPort > 65535 || actualPort === PORT
    || !UUID.test(get("ORG_ID")) || env.KOYEB_ORGANIZATION_ID !== get("ORG_ID")
    || !UUID.test(get("SERVICE_ID")) || env.KOYEB_SERVICE_ID !== get("SERVICE_ID")
    || !SHA.test(get("AIMS_SHA")) || env.KOYEB_GIT_SHA !== get("AIMS_SHA")
    || !UUID.test(env.KOYEB_REGIONAL_DEPLOYMENT_ID || "")
    || env.KOYEB_REGIONAL_DEPLOYMENT_ID !== get("AIMS_DEPLOYMENT")
    || ![bind, peer, authorityHost].every(permit) || bind === peer || bind === authorityHost
    || !TOKEN.test(authorityToken) || !TOKEN.test(paidScopedToken)
    || new Set([authorityToken, paidScopedToken, dedicatedOpenRouterKey, secretAccessKey]).size !== 4
    || otherTokens.some((token) => token && [authorityToken, paidScopedToken, dedicatedOpenRouterKey, secretAccessKey].includes(token))) return null;
  const local = Object.values(interfaces()).flat();
  if (!local.some((entry) => entry?.family === "IPv4" && !entry.internal && entry.address === bind)
    || local.some((entry) => entry?.address === peer || entry?.address === authorityHost)) return null;

  const grant = Object.freeze({ account: get("R2_ACCOUNT"), bucket: "hive-paid-zdr-custody", epoch: get("GRANT_EPOCH"),
    slotCount: natural(get("GRANT_SLOTS")), opensAtMs: natural(get("GRANT_OPEN_MS")), closesAtMs: natural(get("GRANT_CLOSE_MS")) });
  const runtime = Object.freeze({ aimsRelease: get("AIMS_SHA"), hiveRelease: get("HIVE_SHA"),
    aimsDeployment: get("AIMS_DEPLOYMENT"), hiveDeployment: get("HIVE_DEPLOYMENT") });
  const expectedWorkspaceId = get("WORKSPACE_ID"), accessKeyId = get("R2_ACCESS_KEY_ID");
  const keyPreflight = Object.freeze({ mode: "paid", workspaceId: expectedWorkspaceId,
    budgetGuardrailId: get("BUDGET_GUARDRAIL_ID"), keySha256: get("PROVIDER_KEY_SHA256") });
  if (!validPreflightConfig(keyPreflight, dedicatedOpenRouterKey)) return null;
  const authorityPublicKey = get("AUTHORITY_PUBLIC_KEY").replaceAll("\\n", "\n");
  return { grant, runtime, bind, peer, authorityHost, authorityToken, paidScopedToken, accessKeyId, secretAccessKey,
    dedicatedOpenRouterKey, expectedWorkspaceId, authorityPublicKey, keyPreflight };
}

function readLease(config, { purpose, challenge, binding, grant, signal }, requestOnce) {
  if (signal?.aborted || (purpose !== "custody" && purpose !== "release")) throw bad();
  const body = JSON.stringify({ purpose, challenge, binding, grant });
  return new Promise((resolve, reject) => {
    const outgoing = requestOnce({
      hostname: config.authorityHost, port: AUTHORITY_PORT, path: LEASE_PATH, method: "POST",
      agent: false, signal, headers: { Host: AUTHORITY_HOST, Authorization: "Bearer " + config.authorityToken,
        "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Accept: "application/json" },
    }, (incoming) => {
      if (incoming.statusCode !== 200 || incoming.headersDistinct?.["content-type"]?.length !== 1
        || incoming.headers["content-encoding"] !== undefined) {
        incoming.destroy();
        reject(bad());
        return;
      }
      void readBoundedJson({ headers: new Headers(incoming.headers), body: Readable.toWeb(incoming) }, 8192, signal,
        { canonical: true }).then(resolve, () => reject(bad()));
    });
    outgoing.on("error", () => reject(bad()));
    outgoing.end(body);
  });
}

/** Supervisor lifecycle. No public Express route or ambient credential fallbacks. */
export function startPaidRuntimeLaunch({ env = process.env, publicPort, interfaces = networkInterfaces,
  requestOnce = request, transport = globalThis.fetch, now = Date.now, report = () => {} } = {}) {
  if (env.AIMS_REDACTED_PAID_ENABLED !== "true") return null;
  let config, server, verifier;
  try {
    config = compose(env, publicPort, interfaces);
    if (config) {
      const readSigned = (scope) => readLease(config, scope, requestOnce);
      verifier = makePaidAuthorityVerifier({ ...config, r2AccessKeyId: config.accessKeyId, readSigned, now });
      if (verifier) server = makeVerifiedPaidRuntimeOrigin({ ...config, enabled: true, readSigned, transport, now,
        verifyPrivateIngress: ({ localAddress, peerAddress }) => localAddress === config.bind && peerAddress === config.peer });
    }
  } catch { /* never reflect configuration or provider errors */ }
  if (!server || !verifier) {
    report("configuration_rejected");
    return null;
  }

  const controller = new AbortController();
  let stopping;
  let socketStarted = false;
  server.on("error", () => { report("listener_unavailable"); });
  const ready = (async () => {
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const proof = await verifier.readReleaseAuthority({ signal: controller.signal });
      if (!validPaidReleaseAuthority(proof, now()) || proof.ledgerEpoch !== config.grant.epoch
        || controller.signal.aborted) throw bad();
      const preflight = await verifyInferenceKeyPreflight({ config: config.keyPreflight, key: config.dedicatedOpenRouterKey,
        transport, signal: controller.signal, now });
      if (!preflight.passed || controller.signal.aborted || !validPaidReleaseAuthority(proof, now())) throw bad();
      // No R2 writes and no model call at startup. The per-request processor
      // independently re-verifies controls and reserves before any provider POST.
      return await new Promise((resolve) => {
        server.once("listening", () => { report("listening"); resolve(true); });
        server.once("error", () => resolve(false));
        server.once("close", () => resolve(false));
        socketStarted = true;
        server.listen({ port: PORT, host: config.bind, exclusive: true });
      });
    } catch {
      report("authority_unavailable");
      return false;
    } finally {
      clearTimeout(timer);
    }
  })();
  return {
    ready,
    stop() {
      if (!stopping) {
        controller.abort();
        stopping = ready.then(() => new Promise((resolve) => {
          server.close(() => resolve());
          if (socketStarted) server.closeAllConnections();
        }));
      }
      return stopping;
    },
  };
}
