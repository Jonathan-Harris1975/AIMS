const UPSTREAM_ORIGIN = "https://aims.sage.binding.internal/ingress/aims/newsletter";
const CONFIRM_PATH = /^\/newsletter\/(?:confirm|unsubscribe)\/[A-Za-z0-9_-]{43}$/;
const SOURCE_SHA_PATTERN = /^[0-9a-f]{40}$/;

function log(outcome, status, fields = {}) {
  // Confirmation tokens are in the request path, so never log request URLs or paths.
  console.info({
    event: "newsletter_confirm_proxy",
    outcome,
    status,
    ...fields,
  });
}

function healthResponse(request, env) {
  const sourceCommitSha = typeof env?.SOURCE_COMMIT_SHA === "string"
    ? env.SOURCE_COMMIT_SHA.toLowerCase()
    : "";
  const valid = SOURCE_SHA_PATTERN.test(sourceCommitSha);
  const body = JSON.stringify({
    ok: valid,
    service: "newsletter-confirm-proxy",
    source_commit_sha: valid ? sourceCommitSha : null,
  });
  log(valid ? "health_ok" : "health_unattested", valid ? 200 : 503, {
    method: request.method,
  });
  return new Response(request.method === "HEAD" ? null : body, {
    status: valid ? 200 : 503,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    },
  });
}

export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);

    if (incoming.pathname === "/health" && (request.method === "GET" || request.method === "HEAD")) {
      return healthResponse(request, env);
    }

    if (!CONFIRM_PATH.test(incoming.pathname)) {
      log("rejected_path", 404, { method: request.method });
      return new Response("Not found", {
        status: 404,
        headers: { "cache-control": "no-store" },
      });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      log("rejected_method", 405, { method: request.method });
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "GET, HEAD", "cache-control": "no-store" },
      });
    }

    if (request.method === "HEAD") return new Response(null, { status: 204, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });

    const token = env?.AIMS_NEWSLETTER_SAGE_BINDING_TOKEN;
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(token || "") || typeof env?.AIMS_SAGE?.fetch !== "function") {
      return new Response("Upstream unavailable", { status: 503, headers: { "cache-control": "no-store" } });
    }
    // Keep the original token path only. Never forward visitor credentials,
    // referrers, tracking query strings or arbitrary headers to the private role.
    const upstream = UPSTREAM_ORIGIN + incoming.pathname;
    const headers = new Headers({ "x-sage-aims-newsletter-binding-token": token, accept: "text/html" });

    try {
      const response = await env.AIMS_SAGE.fetch(new Request(upstream, {
        method: request.method,
        headers,
        redirect: "manual",
      }));
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        return new Response("Upstream unavailable", { status: 502, headers: { "cache-control": "no-store" } });
      }
      log("forwarded", response.status, {
        method: request.method,
        upstream_status: response.status,
      });
      const safe = new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
      const type = response.headers.get("content-type");
      if (type) safe.set("content-type", type);
      return new Response(response.body, { status: response.status, headers: safe });
    } catch {
      // Do not log exception text; platform errors can include the confirmation URL.
      log("upstream_error", 502, { method: request.method });
      return new Response("Upstream unavailable", {
        status: 502,
        headers: { "cache-control": "no-store" },
      });
    }
  },
};
