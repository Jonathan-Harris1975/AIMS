// Non-inference only. This module does not load the inference origin or provider.
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

export const REDACTED_MESH_PROBE_PORT = 18768;
export const REDACTED_MESH_PROBE_PATH = "/ops/redacted-analysis/mesh-probe";
const PRIVATE_HOST = "aims.zeroth-kara.internal";
const PROBE_HOST = `${PRIVATE_HOST}:${REDACTED_MESH_PROBE_PORT}`;
const OTHER_TOKEN_NAMES = [
  "AIMS_API_KEY", "AI_SUITE_API_KEY", "AI_SUITE_AUDIT_CALLBACK_TOKEN", "AIMS_API_BEARER_TOKEN", "AIMS_BEARER_TOKEN", "AIMS_INTERNAL_API_KEY",
  "AIMS_REDACTED_ANALYSIS_SERVICE_TOKEN", "HIVE_REDACTED_ANALYSIS_SERVICE_TOKEN",
  "OPENROUTER_API_KEY", "OPENROUTER_API_KEY_ART", "OPENROUTER_API_KEY_ART_BACKUP", "HIVE_ADMIN_TOKEN", "ADMIN_BEARER_TOKEN", "HEALTHCHECK_TOKEN",
];

function isPrivateIPv4(value) {
  if (typeof value !== "string" || !isIPv4(value)) return false;
  const [a, b] = value.split(".").map(Number);
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}

function isProbeToken(value) {
  return typeof value === "string" && value.length >= 32 && value.length <= 256 && !/[^a-zA-Z0-9_-]/.test(value);
}

function sameRelease(env) {
  const region = env.AIMS_REDACTED_MESH_PROBE_REGION;
  const service = env.AIMS_REDACTED_MESH_PROBE_SERVICE_ID;
  const organization = env.AIMS_REDACTED_MESH_PROBE_ORGANIZATION_ID;
  const commit = env.AIMS_REDACTED_MESH_PROBE_GIT_SHA;
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  return /^[a-z]{3}$/.test(region) && region === env.KOYEB_REGION
    && uuid.test(service) && service === env.KOYEB_SERVICE_ID
    && uuid.test(organization) && organization === env.KOYEB_ORGANIZATION_ID
    && /^[a-f0-9]{40}$/.test(commit) && commit === env.KOYEB_GIT_SHA
    && env.KOYEB_PORT_18768_PROTOCOL === "tcp";
}

function checkedConfig(env, publicPort, interfaceSnapshot) {
  if (env.AIMS_REDACTED_MESH_PROBE_ENABLED !== "true") return null;
  const bind = env.AIMS_REDACTED_MESH_PROBE_BIND_IPV4;
  const peer = env.AIMS_REDACTED_MESH_PROBE_HIVE_IPV4;
  const token = env.AIMS_REDACTED_MESH_PROBE_TOKEN;
  const port = Number(publicPort);
  if (
    env.NODE_ENV !== "production" || env.KOYEB_SERVICE_PRIVATE_DOMAIN !== PRIVATE_HOST || !sameRelease(env)
    || !Number.isInteger(port) || port <= 0 || port > 65535 || port === REDACTED_MESH_PROBE_PORT
    || !isPrivateIPv4(bind) || !isPrivateIPv4(peer) || bind === peer || !isProbeToken(token)
    || OTHER_TOKEN_NAMES.some((name) => env[name] === token)
  ) return null;
  const local = Object.values(interfaceSnapshot()).flat();
  if (!local.some((entry) => entry?.family === "IPv4" && entry.internal === false && entry.address === bind)
    || local.some((entry) => entry?.address === peer)) return null;
  return { bind, peer, bearer: Buffer.from(token, "ascii") };
}

function allow(request, config) {
  if (
    request.method !== "GET" || request.url !== REDACTED_MESH_PROBE_PATH
    || request.socket.localAddress !== config.bind || request.socket.remoteAddress !== config.peer
    || request.headersDistinct.host?.length !== 1 || request.headers.host !== PROBE_HOST
    || request.headersDistinct.authorization?.length !== 1
    || request.headers["transfer-encoding"] !== undefined || request.headers["content-encoding"] !== undefined
    || request.headers.expect !== undefined || request.headers.upgrade !== undefined
    || request.headersDistinct["content-length"]?.length > 1
    || request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0"
  ) return false;

  const auth = request.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return false;
  const token = auth.slice(7);
  return isProbeToken(token) && token.length === config.bearer.length
    && timingSafeEqual(Buffer.from(token, "ascii"), config.bearer);
}

function reply(response, status) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Connection": "close",
    "X-Content-Type-Options": "nosniff",
  });
  response.end();
}

/**
 * Optional, diagnostic-only mesh listener. The two socket addresses must come
 * from current trusted deployment evidence. They are not service identities
 * and cannot be learned from request headers or discovered dynamically.
 */
export function startRedactedMeshProbe({
  env = process.env, publicPort, interfaceSnapshot = networkInterfaces, serverFactory = createServer, report = () => {},
} = {}) {
  if (env.AIMS_REDACTED_MESH_PROBE_ENABLED !== "true") return null;
  let config;
  try { config = checkedConfig(env, publicPort, interfaceSnapshot); } catch { /* do not log config errors */ }
  if (!config) {
    report("configuration_rejected");
    return null;
  }

  const server = serverFactory({
    maxHeaderSize: 2048,
    requestTimeout: 3000,
    headersTimeout: 2000,
    keepAliveTimeout: 500,
    connectionsCheckingInterval: 500,
  }, (request, response) => reply(response, allow(request, config) ? 204 : 404));
  server.maxConnections = 8;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(2500, (socket) => socket.destroy());
  server.on("checkContinue", (_request, response) => reply(response, 404));
  server.on("checkExpectation", (_request, response) => reply(response, 404));
  server.on("upgrade", (_request, socket) => socket.destroy());
  server.on("connect", (_request, socket) => socket.destroy());
  server.on("clientError", (_error, socket) => socket.destroy());

  let resolveReady;
  let stopping;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  server.once("listening", () => {
    report("listening");
    resolveReady(true);
  });
  server.on("error", () => {
    report("listener_unavailable");
    resolveReady(false);
  });
  server.once("close", () => resolveReady(false));
  try {
    server.listen({ port: REDACTED_MESH_PROBE_PORT, host: config.bind, exclusive: true });
  } catch {
    report("listener_unavailable");
    resolveReady(false);
  }
  return {
    ready,
    stop() {
      if (!stopping) {
        // Wait for any pending listen (IP only, no DNS), then close the
        // diagnostic server and drop its sockets independently of public HTTP.
        stopping = ready.then(() => new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }));
      }
      return stopping;
    },
  };
}
