import { spawn } from "node:child_process";
import { createServer } from "node:http";

const host = "127.0.0.1";
const port = 18765;

export function startOpsTunnelPilot({
  env = process.env,
  onStatus = () => {},
  spawnConnector = spawn,
  serviceListening = () => false,
} = {}) {
  if (env.AIMS_OPS_TUNNEL_ENABLED !== "true") return null;
  const token = env.AIMS_OPS_TUNNEL_TOKEN?.trim();
  if (!token) {
    onStatus("missing_token");
    return null;
  }

  let stopped = false;
  let connector;
  let retry;
  const origin = createServer({ maxHeaderSize: 8192, requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.url !== "/status") {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET" }).end();
      return;
    }
    const ready = serviceListening();
    res.writeHead(ready ? 200 : 503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: ready ? "listening" : "unavailable" }));
  });

  function startConnector() {
    if (stopped) return;
    connector = spawnConnector("/usr/local/bin/cloudflared", [
      "tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:18766", "run",
    ], { env: { TUNNEL_TOKEN: token }, stdio: "ignore" });
    connector.unref();
    connector.once("spawn", () => onStatus("connector_started"));
    connector.once("error", () => onStatus("connector_error"));
    connector.once("close", () => {
      if (stopped) return;
      onStatus("connector_stopped");
      retry = setTimeout(startConnector, 60_000);
      retry.unref();
    });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(retry);
    connector?.kill("SIGTERM");
    if (origin.listening) {
      origin.close();
      origin.closeAllConnections();
    }
  }
  origin.once("error", () => {
    stop();
    onStatus("origin_error");
  });
  origin.listen(port, host, () => {
    if (stopped) {
      origin.close();
      return;
    }
    origin.unref();
    startConnector();
  });
  return { origin, stop };
}
