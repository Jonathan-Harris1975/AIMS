// This contract is evidence of a disabled feature, not an entitlement.
export const RESTRICTED_WORKSPACE_CAPABILITY_PATH = "/ops/restricted-workspace/capability";

const CAPABILITY = Object.freeze({
  schema: "restricted-workspace/v1",
  enabled: false,
  mode: "off",
  reason: "processor_unverified",
});

export function isRestrictedWorkspaceCapabilityPath(req) {
  const url = String(req.originalUrl || req.url || "");
  return url.split("?", 1)[0].replace(/\/$/, "").toLowerCase() === RESTRICTED_WORKSPACE_CAPABILITY_PATH;
}

export function restrictedWorkspaceNoStore(_req, res, next) {
  res.set("Cache-Control", "no-store");
  next();
}

export function readRestrictedWorkspaceCapability(req, res) {
  // The shared auth middleware deliberately permits some unauthenticated
  // development traffic. That exception never authorizes this endpoint.
  if (req.aimsAuth?.strategy !== "suite-bearer") {
    return res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "unauthorized" });
  }
  if (req.method !== "GET") {
    return res.status(405).set("Allow", "GET").json({ error: "method_not_allowed" });
  }
  const contentLength = req.get("content-length");
  if (req.originalUrl.includes("?") || (contentLength !== undefined && contentLength !== "0") || req.get("transfer-encoding") !== undefined) {
    return res.status(400).json({ error: "invalid_capability_request" });
  }

  return res.json(CAPABILITY);
}
