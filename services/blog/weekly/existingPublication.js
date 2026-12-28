// Resume only a positively identified committed weekly article. Never regenerate it.
const cleanMissing = (err) => ["NoSuchKey", "NotFound"].includes(err?.name) || err?.$metadata?.httpStatusCode === 404;

export async function readWeeklyManifest(readObject, key) {
  try {
    const manifest = JSON.parse(await readObject("blog", key));
    if (!manifest || !Array.isArray(manifest.items)) throw new Error("Invalid weekly manifest");
    return manifest;
  } catch (err) {
    if (!cleanMissing(err)) throw err;
    return { schema_version: 1, updated_at: null, items: [] };
  }
}

export async function recoverExistingWeeklyPublication({ manifest, week, prefix, expectedUrl,
  readObject, feedUrl, rssKey, verifyFeed, publishFeed, verifyPage, rebuild, verifyBriefs }) {
  const matches = manifest.items.filter(item => item?.week === week || item?.id === week);
  if (!matches.length) return null;
  const existing = matches[0];
  const hold = (reason, extra = {}) => ({ ok: false, ready: false, retryable: true, partialFailure: true,
    reason, week, existing, ...extra });
  if (matches.length !== 1 || existing.week !== week || existing.id !== week ||
      !/^[a-z0-9-]+$/.test(existing.slug || "") || !existing.title || !existing.published_at ||
      existing.url !== expectedUrl(existing.slug) || existing.canonical_url !== existing.url) {
    return hold("weekly-existing-identity-unverified");
  }
  const dir = `${prefix}/posts/${existing.slug}`;
  try {
    const meta = JSON.parse(await readObject("blog", `${dir}/post.json`));
    const html = await readObject("blog", `${dir}/index.html`);
    if (meta.ok !== true || meta.id !== week || meta.week !== week || meta.slug !== existing.slug ||
        meta.url !== existing.url || meta.title !== existing.title || meta.published_at !== existing.published_at ||
        !html.includes(`href="${existing.url}" rel="canonical"`)) {
      return hold("weekly-existing-artifacts-unverified");
    }
  } catch { return hold("weekly-existing-artifacts-unverified"); }

  let feedVerification = await verifyFeed({ feedUrl, expectedPostUrl: existing.url });
  let rss = { skipped: true, feedUrl };
  if (!feedVerification.ok) {
    // A public timeout or stale cache is not permission to rewrite the feed.
    let storedFeed;
    try { storedFeed = await readObject("blogRss", rssKey); }
    catch (err) {
      if (!cleanMissing(err)) return hold("weekly-rss-origin-unverified", { feedVerification });
    }
    if (storedFeed?.includes(existing.url)) return hold("weekly-rss-public-unverified", { feedVerification });
    if (storedFeed !== undefined && !/<rss[\s>]/i.test(storedFeed)) {
      return hold("weekly-rss-origin-unverified", { feedVerification });
    }
    rss = await publishFeed({ manifest, prefix });
    feedVerification = await verifyFeed({ feedUrl: rss.feedUrl, expectedPostUrl: existing.url });
    if (!feedVerification.ok) return hold("weekly-rss-public-unverified", { feedVerification, rss });
  }
  let page = await verifyPage(existing.url);
  let rebuilt = { skipped: true, ok: true };
  if (!page.ok && page.status === 404) {
    rebuilt = await rebuild();
    if (rebuilt.ok) page = await verifyPage(existing.url);
  }
  if (!page.ok) return hold("weekly-website-public-unverified", { rss, feedVerification, page, rebuild: rebuilt });
  // A previous publication could still have outstanding editorial contributions.
  // A successful media handoff cannot silently close that separate disposition.
  let briefHandoff;
  try { briefHandoff = await verifyBriefs(week, existing.published_at); }
  catch { return hold("weekly-brief-disposition-unverified", { rss, feedVerification, page, rebuild: rebuilt }); }
  if (!briefHandoff?.ok) return hold("weekly-brief-reconciliation-required", { rss, feedVerification, page, rebuild: rebuilt, briefHandoff });
  return { ok: true, ready: true, skipped: true, reason: "weekly-existing-publication-confirmed",
    week, existing, postUrl: existing.url, rss, feedVerification, page, rebuild: rebuilt, briefHandoff };
}
