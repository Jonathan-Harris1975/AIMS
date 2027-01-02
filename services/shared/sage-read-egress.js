const ORIGIN = "https://sage.jonathan-harris.online";
const TOKEN = /^[A-Za-z0-9_-]{43,128}$/;
export const OWN_FEEDS = Object.freeze({
  podcast: "https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml",
  social_blog: "https://blog-rss.jonathan-harris.online/social-media-blog/feed.xml",
});
export const MAINTENANCE_READ_REPOS = Object.freeze([
  "AIMS", "MAST", "jonathan-harris-website", "RAMS", "IRS", "HIVE-UI", "HIVE", "AIMS-UI",
]);
export function selectedMode(env, name) {
  const mode = env[name] ?? "legacy";
  if (mode !== "legacy" && mode !== "sage") throw Error("Invalid AIMS SAGE read mode");
  return mode === "sage";
}
function token(env, name) {
  const value = env[name];
  if (typeof value !== "string" || !TOKEN.test(value) || Object.entries(env).some(([key, other]) =>
    key !== name && /(?:TOKEN|KEY|SECRET|PASSWORD)$/.test(key) && other === value)) throw Error("AIMS SAGE read identity unavailable");
  return value;
}
async function request(fetcher, url, secret, limit, content) {
  const response = await fetcher(url, { method: "GET", headers: { authorization: "Bearer " + secret, accept: content },
    redirect: "error", signal: AbortSignal.timeout(20000) });
  if (response.status !== 200 || !response.body || !content.split(",").includes((response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase())) {
    throw Error("SAGE read receipt unverified");
  }
  const reader = response.body.getReader();
  const chunks = []; let n = 0;
  try {
    while (true) { const { value, done } = await reader.read(); if (done) break;
      if ((n += value.length) > limit) throw Error("SAGE read receipt exceeds limit");
      chunks.push(Buffer.from(value)); }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export async function readSageGithub(kind, { repository, env = process.env, fetcher = fetch } = {}) {
  let path;
  if (kind === "maintenance" && MAINTENANCE_READ_REPOS.includes(repository)) path = "maintenance/" + repository;
  else if (kind === "issue170" && repository === undefined) path = "website-issue-170";
  else throw Error("Unknown AIMS GitHub read");
  const value = JSON.parse(await request(fetcher, ORIGIN + "/v1/egress/aims/github/" + path,
    token(env, "AIMS_GITHUB_READ_CALLER_TOKEN"), 262144, "application/json"));
  if (kind === "issue170") {
    if (!value || value.number !== 170 || typeof value.body !== "string" || !["open", "closed"].includes(value.state) ||
        typeof value.updated_at !== "string" || !Number.isFinite(Date.parse(value.updated_at))) throw Error("SAGE issue receipt unverified");
  } else if (!value || !Number.isSafeInteger(value.total_count) || value.total_count < 0 || value.total_count > 100 ||
    !Array.isArray(value.workflow_runs) || value.workflow_runs.length !== value.total_count ||
    value.workflow_runs.some(row => !Number.isSafeInteger(row?.id) || row.id < 1 || typeof row.path !== "string" || typeof row.name !== "string")) {
    throw Error("SAGE maintenance receipt incomplete");
  }
  return value;
}
export async function readSageOwnFeed(kind, { source, cacheBustKey = "", env = process.env, fetcher = fetch } = {}) {
  if (!Object.hasOwn(OWN_FEEDS, kind) || source !== OWN_FEEDS[kind]) throw Error("Unapproved AIMS feed identity");
  if (cacheBustKey && (kind !== "social_blog" || !/^\d{4}-\d{2}-\d{2}-\d{13}$/.test(cacheBustKey))) throw Error("Invalid AIMS feed freshness token");
  const query = cacheBustKey ? "?fresh=" + cacheBustKey : "";
  return request(fetcher, ORIGIN + "/v1/egress/aims/feed/" + kind + query,
    token(env, "AIMS_PUBLIC_FEED_CALLER_TOKEN"), 2097152, "application/rss+xml,application/atom+xml,application/xml,text/xml");
}
