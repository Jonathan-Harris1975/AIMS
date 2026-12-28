import { isoWeek } from "../../outreach/bookFeature/core.js";
import { resolveWeeklyBook, analysePublishedBook } from "../../outreach/bookFeature/run.js";

// One canonical owned source, not multiple independent news publishers.
// Never send the complete manuscript, private storage key, or URL to a model.
export async function loadWeeklyBookMiniSeriesEvidence(weekStartDate, {
  resolve = resolveWeeklyBook, analyse = analysePublishedBook,
} = {}) {
  const date = new Date(`${weekStartDate}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== weekStartDate || date.getUTCDay() !== 1) {
    throw new Error("Invalid mini-series week.");
  }
  const week = isoWeek(date);
  const { book, selection } = await resolve(week);
  if (Number(selection?.iso_week) !== Number(week.slice(-2)) ||
      Number(selection?.year) !== Number(week.slice(0, 4)) ||
      !/^jonathan harris$/i.test(String(book.author || "").trim()) ||
      !/^[A-Z0-9]{10}$/i.test(String(book.asin || "")) ||
      !Number.isSafeInteger(book.ebookId) || book.ebookId <= 0) {
    throw new Error("Owned published weekly book identity is not verified.");
  }
  const url = new URL(book.bookUrl);
  if (url.protocol !== "https:" || !["jonathan-harris.online", "www.jonathan-harris.online"].includes(url.hostname) ||
      url.username || url.password || url.port || url.hash || url.search) {
    throw new Error("Canonical owned book URL is not verified.");
  }
  const result = await analyse(book);
  if (!/^[a-f0-9]{64}$/i.test(result.sha256 || "") || !Array.isArray(result.sourcePages)) {
    throw new Error("Manuscript evidence is not verified.");
  }
  const pages = result.sourcePages.filter((page) => page.pdfPage > 2 &&
    page.pdfPage < result.totalPages && typeof page.text === "string" && page.text.trim().length >= 350);
  // Spread six short excerpts across the body rather than repeatedly quoting the opening.
  const excerpts = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(6, pages.length); i++) {
    const page = pages[Math.floor(i * (pages.length - 1) / Math.max(1, Math.min(6, pages.length) - 1))];
    const text = page.text.replace(/\s+/g, " ").trim().slice(0, 900).replace(/\s+\S*$/, "");
    if (text.length < 300 || seen.has(text)) continue;
    seen.add(text);
    excerpts.push({ page: page.pdfPage, text });
  }
  if (excerpts.length < 3) throw new Error("Insufficient distinct manuscript excerpts.");
  return {
    status: "owned-manuscript",
    sourceItems: [{
      title: book.title,
      link: url.toString(),
      pubDate: Date.parse(book.publicationDate),
      summary: excerpts.map(({ page, text }) => `PDF page ${page}: ${text}`).join("\n"),
      provenance: "owned-weekly-book",
    }],
    topic: book.title,
    evidence: { ebookId: book.ebookId, manuscriptSha256: result.sha256, pages: excerpts.map(({ page }) => page) },
  };
}

export function canUseWeeklyBookFallback({ topicRequired, effectiveTopicSeed, suppliedSources, enabled = true }) {
  return enabled && !topicRequired && !effectiveTopicSeed && !suppliedSources;
}

// Lazy sequential iterator: an approved ordinary candidate breaks the loop
// before the manuscript is read. A failed web provider does not trigger more
// web calls; the sole book fallback is then eligible.
export async function* miniSeriesEvidenceCandidates({
  candidates, useWebSearch, rssItems, weekStartDate, allowBookFallback,
  loadWebEvidence, loadBookEvidence = loadWeeklyBookMiniSeriesEvidence,
}) {
  for (const candidate of candidates) {
    const evidence = useWebSearch ? await loadWebEvidence(candidate, {
      rssItems: candidate.kind === "topical" || candidate.kind === "public-brief" ? rssItems : [],
    }) : { status: "not-requested", sourceItems: rssItems };
    yield { candidate, evidence, bookFallback: false };
    if (["failed", "not-configured"].includes(evidence.status)) break;
  }
  if (!allowBookFallback) return;
  const candidate = { kind: "weekly-book" };
  let evidence;
  try {
    evidence = await loadBookEvidence(weekStartDate);
  } catch {
    yield { candidate, bookFallback: true, unavailable: true };
    return;
  }
  yield { candidate, evidence, bookFallback: true };
}
