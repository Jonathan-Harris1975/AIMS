// Production compression may only use the independently owned AIMS companion.
const PRIVATE_COMPANION_HOSTS = new Set(["headroom.zeroth-kara.internal", "headroom", "127.0.0.1", "localhost", "[::1]"]);

export function productionHeadroomOriginAllowed(base) {
  try {
    const url = new URL(base);
    return url.protocol === "http:" && PRIVATE_COMPANION_HOSTS.has(url.hostname)
      && url.port === "8787" && !url.username && !url.password && !url.search && !url.hash
      && ["/", "/v1", "/v1/", "/v1/compress", "/v1/compress/"].includes(url.pathname);
  } catch { return false; }
}

export function headroomConfigurationIssue(env, base, token) {
  if (env.NODE_ENV !== "production") return "";
  if (!productionHeadroomOriginAllowed(base)) return "unsafe-compression-origin";
  if (!token || token !== String(env.HEADROOM_PROXY_TOKEN || "").trim()
      || token === String(env.AIMS_API_KEY || "").trim()) return "unsafe-compression-credential";
  return "";
}
