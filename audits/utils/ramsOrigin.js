// The native Koyeb service mesh encrypts inter-service communication. An
// explicit private selection must never silently fall back to a public origin.
export const DEFAULT_RAMS_BASE_URL = "http://rams.static-helaina.internal:8000";
// Explicit, temporary rollback only while the direct origin is held. Never
// infer this host from missing production settings or the legacy alias.
export const ROLLBACK_RAMS_BASE_URL = "https://static-helaina-jonathanharris-6df5d241.koyeb.app";

export function ramsOrigin(env = {
  NODE_ENV: process.env.NODE_ENV,
  RAMS_BASE_URL: process.env.RAMS_BASE_URL,
  RMS_BASE_URL: process.env.RMS_BASE_URL,
  RAMS_PRIVATE_MESH: process.env.RAMS_PRIVATE_MESH,
}, {allowEmpty = false} = {}) {
  const production = String(env.NODE_ENV || "").trim().toLowerCase() === "production";
  const mesh = env.RAMS_PRIVATE_MESH === "true";
  const primary = String(env.RAMS_BASE_URL || "").trim().replace(/\/+$/, "");
  const legacy = String(env.RMS_BASE_URL || "").trim().replace(/\/+$/, "");
  if (mesh && (!primary || (legacy && legacy !== primary))) {
    throw new Error("RAMS_PRIVATE_MESH requires RAMS_BASE_URL and no conflicting RMS_BASE_URL");
  }
  if (production) {
    if (mesh && primary !== DEFAULT_RAMS_BASE_URL) {
      throw new Error("Production RAMS_PRIVATE_MESH requires the exact provisioned private origin");
    }
    if (!mesh && (env.RAMS_PRIVATE_MESH !== "false" || primary !== ROLLBACK_RAMS_BASE_URL ||
        (legacy && legacy !== primary))) {
      throw new Error("Production RAMS requires explicit private selection or exact authorised rollback");
    }
  }
  const raw = primary || legacy;
  if (!raw) {
    if (allowEmpty) return "";
    throw new Error("RAMS_BASE_URL must be explicitly configured");
  }
  let url;
  try { url = new URL(raw); } catch { throw new Error("RAMS_BASE_URL must be an absolute service origin"); }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      raw !== url.origin) throw new Error("RAMS_BASE_URL must be a canonical service origin");
  if (mesh) {
    if (!/^http:\/\/rams\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.internal:8000$/.test(raw))
      throw new Error("RAMS_PRIVATE_MESH requires the provisioned RAMS internal service on port 8000");
  } else if (url.protocol !== "https:") {
    throw new Error("RAMS_BASE_URL must use HTTPS unless the RAMS private mesh is explicitly selected");
  }
  return url.origin;
}
