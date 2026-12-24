import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright-core'
import { KdpAuthError, KdpClientError } from './kdpClient.ts'
import { fetchAndParseKdpHtml, kdpFetchHtml, parseKdpHtml } from './kdpHtmlParse.ts'
import { kdpGoto } from './kdpHttp.ts'
import { fetchAccountCatalogSize, fetchReportsBooksMetadata } from './kdpReportsApi.ts'
import { kdpThrottle } from './kdpRateLimit.ts'
import {
  type KdpBookFormat,
  type KdpBookMetadata,
  type KdpMetadataCache,
  type KdpMetadataSyncStats,
  METADATA_CACHE_VERSION,
  writeMetadataCache,
} from './metadataStore.ts'
import { withKdpBrowserContext } from './browser.ts'

const BOOKSHELF_URL = 'https://kdp.amazon.com/en_US/bookshelf'

const PARSE_DETAILS_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), './browser/parseBookDetails.js'),
  'utf8',
)

const PARSE_CONTENT_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), './browser/parseBookContent.js'),
  'utf8',
)

const PARSE_PRICING_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), './browser/parseBookPricing.js'),
  'utf8',
)

const SCAN_BOOKSHELF_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), './browser/scanBookshelf.js'),
  'utf8',
)

const FORMAT_ORDER: KdpBookFormat[] = ['kindle', 'paperback', 'hardcover']

type ParsedDetails = {
  title: string
  subtitle: string
  description: string
  language: string
  primaryAuthorFirstName: string
  primaryAuthorLastName: string
  publisherLabel: string
  editionNumber: string
  seriesTitle: string
  seriesNumber: string
  homeMarketplace: string
  readingInterestAgeMin: string
  readingInterestAgeMax: string
  publishingStatus: string
  isPublicDomain: boolean
  isAdultContent: boolean
  largePrint: boolean
  keywords: string[]
  kindleKeywordSlots?: string[]
  categories: string[]
  contributors: Array<{ role: string; firstName: string; lastName: string }>
}

type ParsedContent = {
  isbn: string
  imprint: string
  trimSize: string
  inkAndPaper: string
  interiorFileName: string
  coverFileName: string
  pageCount: string
  manuscriptStatus: string
  coverStatus: string
}

type ParsedPricing = {
  asin: string
  listPriceUsd: string
  prices: Record<string, string>
  territory: string
  royaltyPlan: string
  fileSizeKb: string
  kdpSelect: boolean
}

type TitleFormatRef = {
  titleId: string
  format: KdpBookFormat
  asin?: string
  asinConflict?: boolean
  title?: string
  bookshelfUpdateStatus?: string
}

type BookshelfPageScan = {
  bookshelfRows: number
  titleIds: string[]
  refs: Array<{ titleId: string; format: string; asin?: string; asinConflict?: boolean; bookshelfUpdateStatus?: string }>
}

type BookshelfScan = {
  refs: TitleFormatRef[]
  bookshelfRows: number
  uniqueTitleIds: number
  pagesScanned: number
}

export type KdpBrowserOptions = {
  /** Default true. Set false for content uploads (KDP often rejects headless file uploads). */
  headless?: boolean
  viewport?: { width: number; height: number }
  /** Set false for guarded writes: a session failure must not replay a mutation callback. */
  retryExpired?: boolean
}

export async function withKdpPage<T>(
  fn: (page: Page) => Promise<T>,
  options: KdpBrowserOptions = {},
): Promise<T> {
  return withKdpPages(async ({ action }) => fn(action), options)
}

/** Separate pages avoid setContent/HTML parse conflicting with live navigation. */
export async function withKdpPages<T>(
  fn: (pages: { action: Page; parse: Page }) => Promise<T>,
  options: KdpBrowserOptions = {},
): Promise<T> {
  return withKdpBrowserContext(async (context) => {
    const action = await context.newPage()
    const parse = await context.newPage()
    return await fn({ action, parse })
  }, { headless: options.headless ?? true, viewport: options.viewport ?? { width: 1920, height: 1080 },
    retryExpired: options.retryExpired ?? true })
}

async function scanCurrentBookshelfPage(page: Page): Promise<BookshelfPageScan> {
  return page.evaluate(`(${SCAN_BOOKSHELF_FN})()`) as Promise<BookshelfPageScan>
}

async function scanBookshelfHtml(page: Page, html: string): Promise<BookshelfPageScan> {
  return parseKdpHtml<BookshelfPageScan>(page, html, SCAN_BOOKSHELF_FN)
}

async function collectBookshelfRefsFromReportsApi(
  page: Page,
): Promise<TitleFormatRef[] | null> {
  const refs = await fetchReportsBooksMetadata(page)
  if (refs.length === 0) return null
  return refs.map((r) => ({ titleId: r.titleId, format: r.format, asin: r.asin, title: r.title }))
}

/** Never substitute an internal title ID for the retail ASIN. */
export function verifiedRefAsin(pricingAsin: string, reportAsin?: string, format: KdpBookFormat = 'kindle'): string {
  const pricing = pricingAsin.trim().toUpperCase()
  const report = (reportAsin || '').trim().toUpperCase()
  const valid = (value: string) => (format === 'kindle' ? /^B0[A-Z0-9]{8}$/ : /^[A-Z0-9]{10}$/).test(value)
  if (valid(pricing) && valid(report) && pricing !== report) return ''
  if (valid(pricing)) return pricing
  return valid(report) ? report : ''
}

export function requireFreshPricingAsin(pricingAsin: string, expectedAsin: string): string {
  const observed = verifiedRefAsin(pricingAsin)
  const expected = verifiedRefAsin(expectedAsin)
  if (!observed || !expected || observed !== expected) {
    throw new KdpClientError('The authenticated KDP pricing page did not independently confirm the expected ASIN.', 'pricing_form_asin_unverified')
  }
  return observed
}

async function collectBookshelfRefsFromHtml(
  actionPage: Page,
  parsePage: Page,
): Promise<BookshelfScan | null> {
  const fetched = await kdpFetchHtml(actionPage, BOOKSHELF_URL)
  if (!fetched.ok) {
    if (fetched.reason === 'auth') throw new KdpAuthError()
    return null
  }

  const scan = await scanBookshelfHtml(parsePage, fetched.html)
  const refMap = new Map<string, TitleFormatRef>()
  const titleIdSet = new Set(scan.titleIds)

  for (const ref of normalizeRefs(scan.refs)) {
    refMap.set(`${ref.titleId}:${ref.format}`, ref)
  }
  for (const id of scan.titleIds) {
    titleIdSet.add(id)
  }


  return {
    refs: [...refMap.values()],
    bookshelfRows: scan.bookshelfRows,
    uniqueTitleIds: titleIdSet.size,
    pagesScanned: 1,
  }
}

async function collectBookshelfRefs(
  actionPage: Page,
  parsePage: Page,
): Promise<BookshelfScan> {
  const apiRefs = await collectBookshelfRefsFromReportsApi(actionPage)
  if (apiRefs && apiRefs.length > 0) {
    return {
      refs: apiRefs.sort((a, b) => {
        const titleCmp = a.titleId.localeCompare(b.titleId)
        if (titleCmp !== 0) return titleCmp
        return FORMAT_ORDER.indexOf(a.format) - FORMAT_ORDER.indexOf(b.format)
      }),
      bookshelfRows: apiRefs.length,
      uniqueTitleIds: new Set(apiRefs.map((r) => r.titleId)).size,
      pagesScanned: 0,
    }
  }

  const htmlScan = await collectBookshelfRefsFromHtml(actionPage, parsePage)
  if (htmlScan && htmlScan.refs.length > 0) {
    const catalogSize = await fetchAccountCatalogSize(actionPage)
    const looksComplete =
      catalogSize != null && htmlScan.uniqueTitleIds >= catalogSize
    if (looksComplete) {
      return htmlScan
    }
  }

  return collectBookshelfRefsViaBrowser(actionPage)
}

function visibleBookshelfPagination(page: Page) {
  return page.locator('.a-pagination:visible')
}

async function bookshelfPageIsSelected(page: Page, pageNumber: number): Promise<boolean> {
  const selected = visibleBookshelfPagination(page).locator('.a-selected')
  return await selected.count() === 1 && (await selected.textContent())?.trim() === String(pageNumber)
}

async function findNumberedBookshelfPage(page: Page, currentPage: number) {
  if (!await bookshelfPageIsSelected(page, currentPage)) return null
  const targetPage = String(currentPage + 1)
  const link = visibleBookshelfPagination(page).getByRole('link', { name: targetPage, exact: true })
  if (await link.count() !== 1) return null
  const href = await link.getAttribute('href')
  return href === '#' || href === `#${targetPage}` ? link : null
}

const BOOKSHELF_VIEW_SELECTOR = '#refreshedbookshelftable_view_input-option'

export async function selectAllBookshelfTitles(page: Page): Promise<void> {
  const view = page.locator(BOOKSHELF_VIEW_SELECTOR)
  await view.waitFor({ state: 'attached', timeout: 15_000 })
  if (await view.inputValue() !== 'ALL') {
    await view.selectOption({ value: 'ALL', label: 'All titles' }, { timeout: 15_000 })
  }
  if (await view.inputValue() !== 'ALL') {
    throw new KdpClientError('KDP Bookshelf did not apply the All titles view.', 'bookshelf_view_incomplete')
  }
}

/** Paginated Bookshelf scrape — fallback when API/HTML fetch do not return refs. */
export async function collectBookshelfRefsViaBrowser(page: Page, {
  scanPage = scanCurrentBookshelfPage, navigate = kdpGoto, throttle = kdpThrottle, allTitles = false,
} = {}): Promise<BookshelfScan> {
  await navigate(page, BOOKSHELF_URL, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
  if (allTitles) await selectAllBookshelfTitles(page)
  if (!(await scanPage(page)).refs.length) {
    await page.waitForFunction(`(${SCAN_BOOKSHELF_FN})().refs.length > 0`, undefined, { timeout: 45_000 })
    if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
  }

  let refs: TitleFormatRef[] = []
  let totalRows = 0
  const seen = new Set<string>()
  const seenRefs = new Set<string>()
  for (let pagesScanned = 1; pagesScanned <= 200; pagesScanned++) {
    const scan = await scanPage(page)
    const signature = scan.refs.map((r) => `${r.titleId}:${r.format}`).sort().join(',')
    if (!signature || seen.has(signature)) throw new KdpClientError('KDP Bookshelf pagination did not advance; refusing an incomplete snapshot.', 'bookshelf_pagination_repeated')
    const keys = normalizeRefs(scan.refs).map((r) => `${r.titleId}:${r.format}`)
    if (keys.some((key) => seenRefs.has(key))) {
      throw new KdpClientError('KDP Bookshelf repeated a title/format across pages; refusing an incomplete snapshot.', 'bookshelf_duplicate_reference')
    }
    keys.forEach((key) => seenRefs.add(key))
    seen.add(signature)
    totalRows += scan.bookshelfRows
    refs = normalizeRefs([...refs, ...scan.refs])
    const next = page.locator('.a-pagination li.a-last:not(.a-disabled) a').first()
    if (await next.count() === 0) {
      if (allTitles && await page.locator(BOOKSHELF_VIEW_SELECTOR).inputValue() !== 'ALL') {
        throw new KdpClientError('KDP Bookshelf view changed during the inventory scan.', 'bookshelf_view_incomplete')
      }
      return { refs, bookshelfRows: totalRows, uniqueTitleIds: new Set(refs.map((r) => r.titleId)).size, pagesScanned }
    }
    if (pagesScanned === 200) throw new KdpClientError('KDP Bookshelf exceeded the pagination limit.', 'bookshelf_pagination_limit')
    await throttle()
    // Prefer a verified same-origin Bookshelf page URL when KDP exposes one:
    // clicking its JS paginator can leave the rendered rows unchanged and hang.
    // Never follow an unrelated action, domain, or javascript: URL.
    const currentUrl = page.url()
    const verifiedNextUrl = async (): Promise<URL | null> => {
      const href = typeof next.getAttribute === 'function' ? await next.getAttribute('href') : null
      if (!href) return null
      try {
        const candidate = new URL(href, currentUrl)
        const previous = new URL(currentUrl)
        return candidate.protocol === 'https:' && candidate.origin === previous.origin &&
          candidate.pathname === previous.pathname && candidate.search !== previous.search &&
          !candidate.username && !candidate.password ? candidate : null
      } catch { return null }
    }
    const nextUrl = await verifiedNextUrl()
    // In the fragment-only Bookshelf, Next can leave page one unchanged
    // while the visible numbered control loads the requested page.
    const nextHref = !nextUrl && typeof next.getAttribute === 'function' ? await next.getAttribute('href') : null
    const numberedPage = nextHref === '#' || nextHref === '#next'
      ? await findNumberedBookshelfPage(page, pagesScanned) : null
    try {
      if (nextUrl) {
        await navigate(page, nextUrl.href, { waitUntil: 'domcontentloaded', timeout: 45_000 })
      } else {
        await (numberedPage || next).click({ timeout: 15_000 })
      }
      await page.waitForFunction(`(() => {
        const scan = (${SCAN_BOOKSHELF_FN})()
        return scan.refs.length > 0 && scan.refs.map((r) => r.titleId + ':' + r.format).sort().join(',') !== ${JSON.stringify(signature)}
      })()`, undefined, { timeout: 18_000 })
      // The verified page signature is stronger than networkidle: KDP often
      // keeps background requests open indefinitely after rows have loaded.
      if (numberedPage && !await bookshelfPageIsSelected(page, pagesScanned + 1)) {
        throw new KdpClientError('KDP did not select the requested Bookshelf page.')
      }
    } catch (error) {
      if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
      const observed = await scanPage(page)
      const observedSignature = observed.refs.map(r => r.titleId + ':' + r.format).sort().join(',')
      if (observedSignature !== signature && observed.refs.length > 0 &&
          (!numberedPage || await bookshelfPageIsSelected(page, pagesScanned + 1))) continue
      if (nextUrl) {
        // A committed URL is not proof of advance: some Bookshelf paginators
        // render the old rows on a direct GET. Only click again after positively
        // re-establishing the original page and its original next destination.
        const committedNext = page.url() === nextUrl.href
        try {
          if (committedNext && typeof page.reload === 'function') {
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => null)
            if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
            // A DOMContentLoaded reload can precede hydration of the Bookshelf.
            // Wait for genuinely different rows before abandoning this exact URL.
            if (!(await scanPage(page)).refs.length) {
              await page.waitForFunction(`(() => {
                const scan = (${SCAN_BOOKSHELF_FN})()
                return scan.refs.length > 0 && scan.refs.map(r => r.titleId + ':' + r.format).sort().join(',') !== ${JSON.stringify(signature)}
              })()`, undefined, { timeout: 18_000 }).catch(() => null)
            }
            if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
            const reloaded = await scanPage(page)
            const afterReload = reloaded.refs.map(r => r.titleId + ':' + r.format).sort().join(',')
            if (reloaded.refs.length > 0 && afterReload !== signature) continue
          }
          if (committedNext && page.url() === nextUrl.href) {
            await navigate(page, currentUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 })
          }
          if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
          if (page.url() === currentUrl) {
            const originalRowsMatch = async () => (await scanPage(page)).refs
              .map(r => r.titleId + ':' + r.format).sort().join(',') === signature
            if (!(await originalRowsMatch())) {
              await page.waitForFunction(`(() => {
                const scan = (${SCAN_BOOKSHELF_FN})()
                return scan.refs.map(r => r.titleId + ':' + r.format).sort().join(',') === ${JSON.stringify(signature)}
              })()`, undefined, { timeout: 10_000 }).catch(() => null)
            }
            if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
            if (page.url() === currentUrl && await originalRowsMatch() && await next.count() > 0 &&
                (await verifiedNextUrl())?.href === nextUrl.href) {
              await throttle()
              await next.click({ timeout: 15_000 })
              await page.waitForFunction(`(() => {
                const scan = (${SCAN_BOOKSHELF_FN})()
                return scan.refs.length > 0 && scan.refs.map(r => r.titleId + ':' + r.format).sort().join(',') !== ${JSON.stringify(signature)}
              })()`, undefined, { timeout: 18_000 }).catch(() => null)
              if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
              const retried = await scanPage(page)
              const retrySignature = retried.refs.map(r => r.titleId + ':' + r.format).sort().join(',')
              if (retried.refs.length > 0 && retrySignature !== signature && !seen.has(retrySignature)) continue
            }
          }
        } catch (recoveryError) {
          if (recoveryError instanceof KdpAuthError || page.url().toLowerCase().includes('signin')) {
            throw new KdpAuthError()
          }
          // Preserve the bounded preflight failure; never return partial rows.
        }
      } else if (numberedPage) {
        // A fragment-only click can be dropped while the verified page remains
        // selected. Retry that exact read-only transition once, never after the
        // selected page changes or the observed title/format references change.
        try {
          if (await bookshelfPageIsSelected(page, pagesScanned) && observedSignature === signature) {
            const retryPage = await findNumberedBookshelfPage(page, pagesScanned)
            if (retryPage) {
              await throttle()
              await retryPage.click({ timeout: 15_000 })
              await page.waitForFunction(`(() => {
                const scan = (${SCAN_BOOKSHELF_FN})()
                return scan.refs.length > 0 && scan.refs.map((r) => r.titleId + ':' + r.format).sort().join(',') !== ${JSON.stringify(signature)}
              })()`, undefined, { timeout: 18_000 })
              if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
              if (await bookshelfPageIsSelected(page, pagesScanned + 1)) {
                const retried = await scanPage(page)
                const retrySignature = retried.refs.map(r => r.titleId + ':' + r.format).sort().join(',')
                if (retried.refs.length > 0 && retrySignature !== signature) continue
              }
            }
          }
        } catch (recoveryError) {
          if (recoveryError instanceof KdpAuthError || page.url().toLowerCase().includes('signin')) {
            throw new KdpAuthError()
          }
          // Retain the original bounded pagination failure and never return partial rows.
        }
      }
      const finalScan = await scanPage(page).catch(() => null)
      const finalLocation = page.url() === currentUrl ? 'original' : nextUrl && page.url() === nextUrl.href ? 'next' : 'other'
      const finalRows = finalScan ? finalScan.bookshelfRows : 'unavailable'
      const finalRefs = finalScan ? finalScan.refs.length : 'unavailable'
      throw new KdpClientError(`KDP Bookshelf pagination stalled after page ${pagesScanned}; a complete signed-in inventory could not be verified. Cause: ${String((error as Error)?.name || 'timeout')}; transition=${nextUrl ? 'verified-url' : numberedPage ? 'numbered-control' : 'control'}, location=${finalLocation}, beforeRefs=${scan.refs.length}, finalRows=${finalRows}, finalRefs=${finalRefs}`, 'bookshelf_pagination_stalled')
    }
  }
  throw new KdpClientError('KDP Bookshelf scan did not complete.')
}

export function normalizeRefs(raw: Array<{ titleId: string; format: string; asin?: string; asinConflict?: boolean; bookshelfUpdateStatus?: string }>): TitleFormatRef[] {
  const map = new Map<string, TitleFormatRef>()
  const conflicts = new Set<string>()
  for (const ref of raw) {
    const format = ref.format as KdpBookFormat
    if (format !== 'kindle' && format !== 'paperback' && format !== 'hardcover') {
      continue
    }
    const key = `${ref.titleId}:${format}`
    const existing = map.get(key)
    if (ref.asinConflict) conflicts.add(key)
    const asin = verifiedRefAsin('', ref.asin, format)
    if (existing?.asin && asin && existing.asin !== asin) conflicts.add(key)
    const priorStatus = existing?.bookshelfUpdateStatus
    const observedStatus = ref.bookshelfUpdateStatus
    const bookshelfUpdateStatus = priorStatus && observedStatus && priorStatus !== observedStatus
      ? undefined : observedStatus || priorStatus
    map.set(key, { titleId: ref.titleId, format, asin: asin || existing?.asin, ...(bookshelfUpdateStatus ? { bookshelfUpdateStatus } : {}) })
  }
  return [...map.entries()].map(([key, ref]) => conflicts.has(key) ? { ...ref, asin: undefined, asinConflict: true } : ref).sort((a, b) => {
    const titleCmp = a.titleId.localeCompare(b.titleId)
    if (titleCmp !== 0) return titleCmp
    return FORMAT_ORDER.indexOf(a.format) - FORMAT_ORDER.indexOf(b.format)
  })
}

export function setupPageUrl(
  format: KdpBookFormat,
  titleId: string,
  step: 'details' | 'content' | 'pricing',
): string {
  const setupPath =
    format === 'paperback' && step === 'pricing' ? 'print-setup' : 'title-setup'
  return `https://kdp.amazon.com/en_US/${setupPath}/${format}/${titleId}/${step}`
}

export function exactSetupStep(actual: string, titleId: string, step: 'details' | 'content' | 'pricing'): boolean {
  try {
    const url = new URL(actual)
    const expected = new URL(setupPageUrl('kindle', titleId, step))
    return url.origin === expected.origin && url.pathname === expected.pathname
  } catch { return false }
}

/** Return a stable, redacted reason when the live pricing form cannot be bound to the exact Kindle title. */
export function pricingFormIdentityFailureCode(
  form: { title?: string; details?: string; content?: string },
  titleId: string,
  title: string,
  actualUrl: string,
): string | null {
  const visibleTitle = String(form?.title || '').trim()
  if (!visibleTitle) return 'pricing_identity_visible_title_missing'
  if (visibleTitle.normalize('NFKC') !== String(title || '').trim().normalize('NFKC')) {
    return 'pricing_identity_visible_title_mismatch'
  }
  if (!exactSetupStep(actualUrl, titleId, 'pricing')) return 'pricing_identity_pricing_route_mismatch'
  if (!exactSetupStep(String(form?.details || ''), titleId, 'details')) {
    return 'pricing_identity_details_link_mismatch'
  }
  if (!exactSetupStep(String(form?.content || ''), titleId, 'content')) {
    return 'pricing_identity_content_link_mismatch'
  }
  return null
}

export function assertKindleBookshelfIdentity(refs: TitleFormatRef[], titleId: string, asin: string): void {
  const matching = refs.filter(ref => ref.format === 'kindle' && (ref.titleId === titleId || ref.asin === asin))
  if (matching.length !== 1 || matching[0].titleId !== titleId || matching[0].asin !== asin || matching[0].asinConflict) {
    throw new KdpClientError('The fresh signed-in Bookshelf did not uniquely bind the Kindle title and ASIN.', 'bookshelf_pricing_identity_unverified')
  }
}

export async function verifyKindleBookshelfIdentity(page: Page, titleId: string, asin: string): Promise<void> {
  const shelf = await scanCompleteBookshelf(page)
  assertKindleBookshelfIdentity(shelf.refs, titleId, asin)
}

export async function requireKindlePricingFormIdentity(page: Page, titleId: string, title: string): Promise<void> {
  const form = await page.evaluate(() => {
    const title = document.querySelector<HTMLElement>('#data-title-text')
    const link = (step: string) => document.querySelector<HTMLAnchorElement>(`#book-setup-navigation-bar-${step}-link`)?.href ?? ''
    return { title: title?.getClientRects().length ? title.innerText.trim() : '', details: link('details'), content: link('content') }
  })
  const failureCode = pricingFormIdentityFailureCode(form, titleId, title, page.url())
  if (failureCode) {
    // Persist only a machine-safe stage/reason code; never put the title or page contents in diagnostics.
    throw new KdpClientError('Signed-in Kindle pricing form did not confirm the exact setup identity.', failureCode)
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export async function fetchBookMetadata(
  requestPage: Page,
  parsePage: Page,
  ref: TitleFormatRef,
  options: { requireFreshPricingAsin?: boolean; exactKindleDetails?: boolean } = {},
): Promise<KdpBookMetadata | null> {
  const detailsUrl = setupPageUrl(ref.format, ref.titleId, 'details')
  let details: ParsedDetails | null
  if (options.exactKindleDetails) {
    const response = await kdpFetchHtml(requestPage, detailsUrl)
    if (!response.ok) {
      if (response.reason === 'auth') throw new KdpAuthError()
      return null
    }
    if (!exactSetupStep(response.url, ref.titleId, 'details')) {
      throw new KdpClientError('The authenticated Kindle details route did not match.', 'metadata_details_route_mismatch')
    }
    details = await parseKdpHtml<ParsedDetails>(parsePage, response.html, PARSE_DETAILS_FN)
  } else {
    details = await fetchAndParseKdpHtml<ParsedDetails>(requestPage, parsePage, detailsUrl, PARSE_DETAILS_FN)
  }
  if (!details) {
    return null
  }

  const description = stripHtml(details.description)
  const hasContent =
    Boolean(details.title.trim()) ||
    Boolean(details.subtitle.trim()) ||
    Boolean(description) ||
    details.keywords.length > 0 ||
    details.categories.length > 0 ||
    Boolean(details.primaryAuthorFirstName.trim()) ||
    Boolean(details.primaryAuthorLastName.trim())

  if (!hasContent) {
    return null
  }

  let content: ParsedContent = {
    isbn: '',
    imprint: '',
    trimSize: '',
    inkAndPaper: '',
    interiorFileName: '',
    coverFileName: '',
    pageCount: '',
    manuscriptStatus: '',
    coverStatus: '',
  }
  const parsedContent = options.exactKindleDetails ? null : await fetchAndParseKdpHtml<ParsedContent>(
    requestPage,
    parsePage,
    setupPageUrl(ref.format, ref.titleId, 'content'),
    PARSE_CONTENT_FN,
  )
  if (parsedContent) {
    content = parsedContent
  }

  let pricing: ParsedPricing = {
    asin: '',
    listPriceUsd: '',
    prices: {},
    territory: '',
    royaltyPlan: '',
    fileSizeKb: '',
    kdpSelect: false,
  }
  const parsedPricing = options.exactKindleDetails ? null : await fetchAndParseKdpHtml<ParsedPricing>(
    requestPage,
    parsePage,
    setupPageUrl(ref.format, ref.titleId, 'pricing'),
    PARSE_PRICING_FN,
  )
  if (parsedPricing) {
    pricing = parsedPricing
  }

  // KDP's price form can select the royalty_rate radio after client-side
  // hydration. Server HTML alone omits it for some existing LIVE books.
  // Read the actual authenticated pricing form rather than assuming 70%.
  if (ref.format === 'kindle' && !options.exactKindleDetails &&
      (!/^(?:35|70)(?:_PERCENT)?$/.test(pricing.royaltyPlan) ||
        (options.requireFreshPricingAsin && !/^B0[A-Z0-9]{8}$/i.test(pricing.asin)))) {
    const response = await kdpGoto(requestPage, setupPageUrl(ref.format, ref.titleId, 'pricing'), {
      waitUntil: 'domcontentloaded', timeout: 45_000,
    }).catch(() => null)
    if (requestPage.url().toLowerCase().includes('signin')) throw new KdpAuthError()
    if (response?.ok()) {
      // The royalty selector may only appear after the signed-in page hydrates.
      // Wait for one *selected* supported plan; never infer it from price,
      // unselected radio options or the catalogue. Keep the wait bounded.
      await requestPage.waitForFunction(`(() => {
        const names = [
          'data[digital][royalty_rate]-radio',
          'data[digital][royalty_plan]',
          'data[digital][royalty_rate]',
        ]
        const value = names.map(name => document.querySelector('input[name="' + name + '"]:checked')?.value?.trim())
          .find(Boolean) ||
          document.querySelector('input[type="hidden"][name="data[digital][royalty_rate]"]')?.value?.trim() ||
          document.querySelector('input[type="hidden"][name="data[digital][royalty_plan]"]')?.value?.trim() || ''
        return /^(?:35|70)(?:_PERCENT)?$/.test(value)
      })()`, undefined, { timeout: 6_000 }).catch(() => null)
      if (requestPage.url().toLowerCase().includes('signin')) throw new KdpAuthError()
      const rendered = await requestPage.evaluate(`(() => {
        const plan = [
          'data[digital][royalty_rate]-radio',
          'data[digital][royalty_plan]',
          'data[digital][royalty_rate]',
        ].map((name) => document.querySelector('input[name="' + name + '"]:checked')?.value?.trim())
          .find(Boolean) ||
          document.querySelector('input[type="hidden"][name="data[digital][royalty_rate]"]')?.value?.trim() ||
          document.querySelector('input[type="hidden"][name="data[digital][royalty_plan]"]')?.value?.trim() || ''
        const bytes = document.querySelector('input[name="data[digital][filesize_bytes]"]')?.value || ''
        const asin = (document.body.innerText.match(/ASIN:\\s*(B0[A-Z0-9]{8})/i) || [])[1] || ''
        return { plan, bytes, asin }
      })()`) as { plan: string; bytes: string; asin: string }
      if (/^(?:35|70)(?:_PERCENT)?$/.test(rendered.plan)) pricing.royaltyPlan = rendered.plan
      if (/^B0[A-Z0-9]{8}$/i.test(rendered.asin)) pricing.asin = rendered.asin.toUpperCase()
      if (/^\d+$/.test(rendered.bytes) && Number.isSafeInteger(Number(rendered.bytes))) {
        pricing.fileSizeKb = String(Math.ceil(Number(rendered.bytes) / 1024))
      }
    }
  }

  if (options.requireFreshPricingAsin) {
    if (pricing.asin) {
      requireFreshPricingAsin(pricing.asin, ref.asin || '')
    } else {
      // Some live pricing templates omit the ASIN. Bind the rendered editor
      // to its exact setup, then prove the retail identifier independently
      // through a fresh complete scan in the same authenticated context.
      await requireKindlePricingFormIdentity(requestPage, ref.titleId, details.title)
      await verifyKindleBookshelfIdentity(parsePage, ref.titleId, ref.asin || '')
    }
  }

  return {
    titleId: ref.titleId,
    format: ref.format,
    title: details.title.trim() || '(untitled)',
    subtitle: details.subtitle.trim(),
    description,
    language: details.language,
    publishingStatus: details.publishingStatus,
    primaryAuthor: {
      firstName: details.primaryAuthorFirstName,
      lastName: details.primaryAuthorLastName,
    },
    contributors: details.contributors,
    publisherLabel: details.publisherLabel,
    editionNumber: details.editionNumber,
    seriesTitle: details.seriesTitle,
    seriesNumber: details.seriesNumber,
    categories: details.categories,
    keywords: details.keywords,
    ...(options.exactKindleDetails ? { kindleKeywordSlots: details.kindleKeywordSlots } : {}),
    readingInterestAgeMin: details.readingInterestAgeMin,
    readingInterestAgeMax: details.readingInterestAgeMax,
    homeMarketplace: details.homeMarketplace,
    isPublicDomain: details.isPublicDomain,
    isAdultContent: details.isAdultContent,
    largePrint: details.largePrint,
    isbn: content.isbn,
    imprint: content.imprint,
    trimSize: content.trimSize,
    inkAndPaper: content.inkAndPaper,
    interiorFileName: content.interiorFileName,
    coverFileName: content.coverFileName,
    pageCount: content.pageCount,
    manuscriptStatus: content.manuscriptStatus,
    coverStatus: content.coverStatus,
    asin: ref.asinConflict ? '' : verifiedRefAsin(pricing.asin, ref.asin, ref.format),
    listPriceUsd: pricing.listPriceUsd,
    prices: pricing.prices,
    territory: pricing.territory,
    royaltyPlan: pricing.royaltyPlan,
    fileSizeKb: pricing.fileSizeKb,
    kdpSelect: pricing.kdpSelect,
    syncedAt: new Date().toISOString(),
  }
}

/**
 * A non-empty Sales Reports response is not proof of Bookshelf completeness:
 * it can omit an unlisted title, draft, edition or unpublished format.
 */
export async function scanCompleteBookshelf(action: Page, {
  scanShelf = collectBookshelfRefsViaBrowser, readCount = fetchAccountCatalogSize,
} = {}): Promise<BookshelfScan> {
  // Reopen All titles once if the count exposes an incomplete scan. Do not
  // merge partial scans, relax the count or retry authentication failures.
  for (let attempt = 0; attempt < 2; attempt++) {
    const scan = await scanShelf(action, { allTitles: true })
    const count = await readCount(action)
    if (count !== null && scan.uniqueTitleIds < count && attempt === 0) continue
    assertBookshelfCoverage(scan.uniqueTitleIds, count)
    return scan
  }
  throw new KdpClientError('KDP Bookshelf inventory could not be verified.', 'bookshelf_coverage_incomplete')
}

export function assertBookshelfCoverage(uniqueTitleIds: number, accountCount: number | null) {
  if (accountCount !== null && uniqueTitleIds < accountCount) {
    throw new KdpClientError('KDP Bookshelf ended below the signed-in account catalogue count; refusing an incomplete inventory.', 'bookshelf_coverage_incomplete')
  }
}

let activeFullMetadataSync: Promise<KdpMetadataCache> | undefined

export function syncAllBookMetadata(usePages = withKdpPages): Promise<KdpMetadataCache> {
  // Scheduled consumers can request the same inventory while a full scan is
  // still in progress. Share its result before entering the browser queue.
  activeFullMetadataSync ??= usePages(async ({ action, parse }) => {
    const scan = await scanCompleteBookshelf(action)
    return syncBooksFromRefs(action, parse, scan)
  }).finally(() => {
    activeFullMetadataSync = undefined
  })
  return activeFullMetadataSync
}

export type BookshelfListItem = {
  titleId: string
  format: KdpBookFormat
  title?: string
  asin?: string
}

export type BookshelfListResult = {
  refs: BookshelfListItem[]
  bookshelfRows: number
  uniqueTitleIds: number
  pagesScanned: number
}

/** Fast Bookshelf scan — title/format refs only, no per-book metadata fetch. */
export async function listBookshelf(): Promise<BookshelfListResult> {
  return withKdpPage(async (action) => {
    const scan = await scanCompleteBookshelf(action)
    return {
      refs: scan.refs,
      bookshelfRows: scan.bookshelfRows,
      uniqueTitleIds: scan.uniqueTitleIds,
      pagesScanned: scan.pagesScanned,
    }
  })
}

/** A partial API/HTML result is not proof that a setup ID is absent. */
export async function requireExactBookshelfRef(
  titleId: string, format: KdpBookFormat, scan: BookshelfScan,
  completeScan: () => Promise<BookshelfScan>,
): Promise<TitleFormatRef> {
  const exact = (refs: TitleFormatRef[]) => refs.find((candidate) => candidate.titleId === titleId && candidate.format === format)
  let ref = exact(scan.refs)
  if (!ref && scan.pagesScanned <= 1) ref = exact((await completeScan()).refs)
  if (!ref) throw new KdpClientError(`KDP Bookshelf has no exact ${format} record for ${titleId}.`)
  return ref
}

/** Exact Kindle metadata observation; pricing-form hydration is not metadata identity evidence. */
export async function syncKindleOptimisationMetadata(
  titleId: string, format: KdpBookFormat, expectedAsin: string,
  { usePages = withKdpPages, readShelf = scanCompleteBookshelf } = {},
): Promise<KdpBookMetadata> {
  if (format !== 'kindle' || !/^[A-Z0-9]{10,20}$/.test(titleId) || !/^B0[A-Z0-9]{8}$/.test(expectedAsin)) {
    throw new KdpClientError('Invalid exact Kindle metadata identity.', 'metadata_identity_invalid')
  }
  return usePages(async ({ action, parse }) => {
    const shelf = await readShelf(action)
    assertKindleBookshelfIdentity(shelf.refs, titleId, expectedAsin)
    const ref = shelf.refs.find((item) => item.titleId === titleId && item.format === format)!
    const book = await fetchBookMetadata(action, parse, { titleId, format, asin: expectedAsin }, { exactKindleDetails: true })
    if (!book || book.asin !== expectedAsin) {
      throw new KdpClientError('Exact Kindle metadata readback was unavailable.', 'metadata_readback_unverified')
    }
    // Keep the label and the seven raw slot positions on the fresh observation, not the cached fallback.
    return { ...book, bookshelfUpdateStatus: ref.bookshelfUpdateStatus }
  })
}

/** Refresh metadata for a single title/format and patch the local cache. */
export async function syncBookMetadata(
  titleId: string,
  format: KdpBookFormat,
  expectedAsin?: string,
): Promise<KdpBookMetadata> {
  // A complete signed-in KDP snapshot and D1 already establish the title-ASIN
  // association for royalty-floor remediation. Avoid a second full Bookshelf
  // pagination pass, which timed out on each 19 November production price run.
  // The direct path requires a freshly observed ASIN or a fresh signed-in
  // Bookshelf association corroborated by the actual pricing form.
  const knownTitle = expectedAsin !== undefined
  const knownAsin = String(expectedAsin || '').trim().toUpperCase()
  if (knownTitle && (format !== 'kindle' || !/^[A-Z0-9]{10,20}$/.test(titleId) ||
      !/^B0[A-Z0-9]{8}$/.test(knownAsin))) {
    throw new KdpClientError('Invalid exact-title Kindle ASIN for signed-in KDP refresh.')
  }
  return withKdpPages(async ({ action, parse }) => {
    const ref: TitleFormatRef = knownTitle
      ? { titleId, format, asin: knownAsin }
      : await (async () => {
          const scan = await collectBookshelfRefs(action, parse)
          return requireExactBookshelfRef(titleId, format, scan, () => collectBookshelfRefsViaBrowser(action))
        })()
    const meta = await fetchBookMetadata(action, parse, ref, { requireFreshPricingAsin: knownTitle })
    if (!meta) {
      throw new KdpClientError(
        `Could not read metadata for ${titleId} (${format}).`,
      )
    }
    const { patchBookInCache } = await import('./metadataStore.ts')
    return patchBookInCache(meta)
  })
}

async function syncBooksFromRefs(
  action: Page,
  parse: Page,
  scan: BookshelfScan,
): Promise<KdpMetadataCache> {
  const refs = scan.refs

  if (refs.length === 0) {
    throw new KdpClientError(
      'No titles found on your KDP Bookshelf. Check that your account has published or in-setup books.',
    )
  }

  const books: KdpBookMetadata[] = []
  let skippedCount = 0

  for (const ref of refs) {
    const meta = await fetchBookMetadata(action, parse, ref)
    if (meta) {
      books.push(meta)
    } else {
      skippedCount += 1
    }
  }

  if (skippedCount > 0 || books.length !== refs.length) {
    throw new KdpClientError(
      `KDP Bookshelf metadata sync was incomplete: ${books.length} of ${refs.length} title/format records read; previous snapshot retained.`,
      'bookshelf_metadata_incomplete',
    )
  }

  books.sort((a, b) => {
    const titleCmp = a.title.localeCompare(b.title)
    if (titleCmp !== 0) return titleCmp
    return FORMAT_ORDER.indexOf(a.format) - FORMAT_ORDER.indexOf(b.format)
  })

  const stats: KdpMetadataSyncStats = {
    complete: true,
    bookshelfRows: scan.bookshelfRows,
    uniqueTitleIds: scan.uniqueTitleIds,
    pagesScanned: scan.pagesScanned,
    discoveredRefs: refs.length,
    syncedCount: books.length,
    skippedCount,
  }

  const cache: KdpMetadataCache = {
    cacheVersion: METADATA_CACHE_VERSION,
    syncedAt: new Date().toISOString(),
    books,
    stats,
  }
  await writeMetadataCache(cache)
  return cache
}
