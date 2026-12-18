const OWNED_SITE = "https://jonathan-harris.online";

// Website #241 resolves the governed Turing's Torch page by exact dated GUID.
// Do not rewrite custom destinations or non-episode URLs.
export function canonicalOwnedPodcastEpisodePage(url, sessionId) {
  const sid = String(sessionId || "");
  if (!/^TT-\d{4}-\d{2}-\d{2}$/i.test(sid)) return url;
  const date = sid.slice(3);
  const time = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) return url;

  try {
    const page = new URL(url);
    if (page.origin !== OWNED_SITE || page.username || page.password ||
        page.search || page.hash || !/^\/podcast\/episodes\/[a-z0-9-]+\/?$/i.test(page.pathname)) {
      return url;
    }
    return `${OWNED_SITE}/podcast/episodes/${sid.toLowerCase()}/`;
  } catch {
    return url;
  }
}
