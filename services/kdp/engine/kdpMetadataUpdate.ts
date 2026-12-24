import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright-core'
import { normaliseDescription } from '../metadataValues.js'
import { KdpAuthError, KdpClientError } from './kdpClient.ts'
import { exactSetupStep, fetchBookMetadata, setupPageUrl, withKdpPage } from './kdpMetadata.ts'
import { kdpGoto } from './kdpHttp.ts'
import { kdpThrottle } from './kdpRateLimit.ts'
import { clickExactKindleMetadataAction } from './kdpWizard.ts'
import { clickKdpActionButton } from './kdpUiHelpers.ts'
import { ensureReleaseDateScheduled, setReleaseNow } from './kdpCreateTitle.ts'
import type { KdpCategorySpec } from './kdpCategories.ts'
import { gatherBlockers, runWithRecovery, type RecoveryAttempt } from './kdpRecovery.ts'
import {
  type KdpBookFormat,
  type KdpBookMetadata,
  patchBookInCache,
  readMetadataCache,
} from './metadataStore.ts'

const FILL_DETAILS_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), './browser/fillBookDetails.js'),
  'utf8',
)

export type KdpMetadataChanges = {
  title?: string
  subtitle?: string
  description?: string
  descriptionHtml?: string
  keywords?: string[]
  seriesTitle?: string
  seriesNumber?: string
  primaryAuthor?: { firstName?: string; lastName?: string }
  contributors?: Array<{ role: string; firstName: string; lastName: string }>
  language?: string
  publisherLabel?: string
  editionNumber?: string
  readingInterestAgeMin?: string
  readingInterestAgeMax?: string
  isPublicDomain?: boolean
  isAdultContent?: boolean
  largePrint?: boolean
}

export type KdpMetadataUpdateOptions = {
  dryRun?: boolean
}

export type KdpMetadataUpdateResult = {
  titleId: string
  format: KdpBookFormat
  dryRun: boolean
  filled: string[]
  skipped: string[]
  saved: boolean
  errors: string[]
  book: KdpBookMetadata | null
  recoveryLog?: RecoveryAttempt[]
  /** Content-free signed-in draft readback evidence for guarded Kindle fields. */
  fieldEvidence?: { description?: string; keywords?: string }
}

export type KdpMetadataBatchUpdateResult = {
  dryRun: boolean
  results: KdpMetadataUpdateResult[]
  succeeded: number
  failed: number
}

type FillResult = {
  filled: string[]
  skipped: string[]
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function plainTextToDescriptionHtml(text: string): string {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (paragraphs.length === 0) return ''
  return sanitizeDescriptionHtml(
    paragraphs.map((p) => `<p>${escapeHtml(p.replace(/\n/g, ' '))}</p>`).join(''),
  )
}

/** KDP silently drops descriptions that use unsupported tags such as h1. */
export function sanitizeDescriptionHtml(html: string): string {
  return html.replace(/<\/?h1\b[^>]*>/gi, (tag) => (/^<h1/i.test(tag) ? '<p><b>' : '</b></p>'))
}

export function normalizeKeywords(keywords: string[]): string[] {
  if (!Array.isArray(keywords)) {
    throw new KdpClientError('KDP keywords must be an array.')
  }
  if (keywords.length > 7) {
    throw new KdpClientError('KDP allows at most 7 keywords.')
  }
  return keywords.map((keyword) => {
    if (typeof keyword !== 'string') {
      throw new KdpClientError('Each KDP keyword must be a string.')
    }
    const normalized = keyword.trim()
    if (normalized.length > 50) {
      throw new KdpClientError('Each KDP keyword must be 50 characters or fewer.')
    }
    return normalized
  })
}

function buildFillPayload(changes: KdpMetadataChanges): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  if (changes.title !== undefined) payload.title = changes.title
  if (changes.subtitle !== undefined) payload.subtitle = changes.subtitle
  if (changes.seriesTitle !== undefined) payload.seriesTitle = changes.seriesTitle
  if (changes.seriesNumber !== undefined) payload.seriesNumber = changes.seriesNumber
  if (changes.keywords !== undefined) {
    payload.keywords = normalizeKeywords(changes.keywords)
  }
  if (changes.descriptionHtml !== undefined) {
    payload.descriptionHtml = sanitizeDescriptionHtml(changes.descriptionHtml)
  } else if (changes.description !== undefined) {
    payload.descriptionHtml = plainTextToDescriptionHtml(changes.description)
  }
  if (changes.primaryAuthor !== undefined) {
    payload.primaryAuthor = changes.primaryAuthor
  }
  if (changes.contributors !== undefined) {
    payload.contributors = changes.contributors
  }
  if (changes.language !== undefined) payload.language = changes.language
  if (changes.publisherLabel !== undefined) payload.publisherLabel = changes.publisherLabel
  if (changes.editionNumber !== undefined) payload.editionNumber = changes.editionNumber
  if (changes.readingInterestAgeMin !== undefined) {
    payload.readingInterestAgeMin = changes.readingInterestAgeMin
  }
  if (changes.readingInterestAgeMax !== undefined) {
    payload.readingInterestAgeMax = changes.readingInterestAgeMax
  }
  if (changes.isPublicDomain !== undefined) payload.isPublicDomain = changes.isPublicDomain
  if (changes.isAdultContent !== undefined) payload.isAdultContent = changes.isAdultContent
  if (changes.largePrint !== undefined) payload.largePrint = changes.largePrint
  return payload
}

function hasChanges(changes: KdpMetadataChanges): boolean {
  return Object.keys(buildFillPayload(changes)).length > 0
}

async function fillDetailsPage(
  page: Page,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
): Promise<FillResult> {
  const payload = buildFillPayload(changes)
  if (Object.keys(payload).length === 0) {
    return { filled: [], skipped: [] }
  }
  if (payload.descriptionHtml !== undefined) {
    await page
      .waitForFunction(
        `() => window.CKEDITOR?.instances && Object.keys(window.CKEDITOR.instances).length > 0`,
        { timeout: 15_000 },
      )
      .catch(() => {})
    await page.waitForTimeout(500)
  }
  const fillResult = (await page.evaluate(
    `(${FILL_DETAILS_FN})(${JSON.stringify(format)}, ${JSON.stringify(payload)})`,
  )) as FillResult
  if (payload.descriptionHtml !== undefined) {
    await page.waitForTimeout(1000)
    const hiddenLen = await readOnPageDescriptionLength(page, format)
    if (hiddenLen < 50 && !fillResult.filled.includes('description')) {
      return page.evaluate(
        `(${FILL_DETAILS_FN})(${JSON.stringify(format)}, ${JSON.stringify(payload)})`,
      ) as Promise<FillResult>
    }
  }
  return fillResult
}

export async function ensureLanguageSelected(
  page: Page,
  format: KdpBookFormat,
  language: string,
): Promise<void> {
  const selectId =
    format === 'paperback'
      ? 'data-print-book-language-native'
      : format === 'hardcover'
        ? 'data-hardcover-book-language-native'
        : 'data-language-native'

  const normalized = language.trim().toLowerCase()
  const value =
    normalized === 'english'
      ? 'english'
      : normalized === 'german'
        ? 'german'
        : normalized === 'french'
          ? 'french'
          : normalized === 'spanish'
            ? 'spanish'
            : normalized

  await page.evaluate(
    `(({ id, wantedValue, wantedText }) => {
      const syncHidden = (val) => {
        for (const name of [
          'data[print_book][language]',
          'data[language]',
          'data[hardcover_book][language]',
        ]) {
          const hidden = document.querySelector('input[name="' + name + '"]')
          if (hidden) {
            hidden.value = val
            hidden.dispatchEvent(new Event('change', { bubbles: true }))
          }
        }
      }
      const el = document.getElementById(id)
      if (!el) return
      for (const opt of el.options) {
        if (
          opt.value.toLowerCase() === wantedValue ||
          opt.text.trim().toLowerCase() === wantedText ||
          opt.text.trim().toLowerCase() === wantedValue
        ) {
          el.value = opt.value
          el.dispatchEvent(new Event('change', { bubbles: true }))
          syncHidden(opt.value)
          return
        }
      }
      for (const opt of el.options) {
        if (opt.text.trim().toLowerCase().includes(wantedText)) {
          el.value = opt.value
          el.dispatchEvent(new Event('change', { bubbles: true }))
          syncHidden(opt.value)
          return
        }
      }
    })(${JSON.stringify({ id: selectId, wantedValue: value, wantedText: normalized })})`,
  )

  const dropdown = page
    .locator('label')
    .filter({ hasText: /^Language$/i })
    .locator('..')
    .locator('span.a-button-dropdown')
    .first()
  if (await dropdown.isVisible({ timeout: 2000 }).catch(() => false)) {
    await dropdown.click({ timeout: 5000 }).catch(() => {})
    await page.waitForTimeout(500)
    const english = page.locator('a.a-dropdown-link').filter({ hasText: /^English$/i }).first()
    if (await english.isVisible({ timeout: 2000 }).catch(() => false)) {
      await english.click({ timeout: 5000 }).catch(() => {})
      await page.waitForTimeout(500)
    }
  }

  await page.waitForTimeout(500)
  await page.keyboard.press('Escape').catch(() => {})
  const { dismissKdpOverlays } = await import('./kdpUiHelpers.ts')
  await dismissKdpOverlays(page)
}

async function collectPageErrors(page: Page): Promise<string[]> {
  return page.evaluate(`(() => {
    const messages = new Set()
    for (const el of document.querySelectorAll('.a-alert-error, .a-alert.a-alert-error')) {
      const text = (el.textContent || '').replace(/\\s+/g, ' ').trim()
      if (text && text.length < 500) messages.add(text)
    }
    for (const el of document.querySelectorAll('.field-error, [data-field-error="true"]')) {
      const text = (el.textContent || '').replace(/\\s+/g, ' ').trim()
      if (text && text.length < 300) messages.add(text)
    }
    return [...messages]
  })()`) as Promise<string[]>
}

function keywordSlots(keywords: unknown): string[] | null {
  if (!Array.isArray(keywords) || keywords.length > 7 ||
      keywords.some((keyword) => typeof keyword !== 'string')) return null
  const slots = keywords.map((keyword) => keyword.trim())
  while (slots.length < 7) slots.push('')
  return slots
}

export function metadataChangesApplied(book: KdpBookMetadata, changes: KdpMetadataChanges): boolean {
  if (changes.title !== undefined && book.title.trim() !== changes.title.trim()) return false
  if (changes.subtitle !== undefined && book.subtitle.trim() !== changes.subtitle.trim()) return false
  if (changes.descriptionHtml !== undefined) {
    const expected = normaliseDescription(changes.descriptionHtml)
    const actual = normaliseDescription(book.description)
    if (actual !== expected) return false
  } else if (changes.description !== undefined && normaliseDescription(book.description) !== normaliseDescription(changes.description)) {
    return false
  }
  if (changes.seriesTitle !== undefined && book.seriesTitle.trim() !== changes.seriesTitle.trim()) return false
  if (changes.seriesNumber !== undefined && book.seriesNumber.trim() !== changes.seriesNumber.trim()) return false
  if (changes.keywords !== undefined) {
    // KDP normalizes keyword casing in its editor readback; other metadata fields require exact case.
    const expected = keywordSlots(changes.keywords)
    const actual = keywordSlots(book.keywords)
    if (!expected || !actual) return false
    for (let i = 0; i < 7; i++) {
      if (expected[i].toLowerCase() !== actual[i].toLowerCase()) return false
    }
  }
  return true
}

async function finalizeMetadataSave(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
  fillResult: FillResult,
): Promise<KdpMetadataUpdateResult> {
  const pageErrors = await filterActionablePageErrors(page, await collectPageErrors(page))
  const parsePage = await page.context().newPage()
  let refreshed: KdpBookMetadata | null = null
  try {
    refreshed = await fetchBookMetadata(page, parsePage, { titleId, format })
  } finally {
    await parsePage.close().catch(() => {})
  }

  if (refreshed && metadataChangesApplied(refreshed, changes)) {
    await patchBookInCache(refreshed)
    return {
      titleId,
      format,
      dryRun: false,
      filled: fillResult.filled,
      skipped: fillResult.skipped,
      saved: true,
      errors: [],
      book: refreshed,
    }
  }

  return {
    titleId,
    format,
    dryRun: false,
    filled: fillResult.filled,
    skipped: fillResult.skipped,
    saved: false,
    errors: pageErrors.length > 0
      ? pageErrors
      : ['Changes were not applied on KDP. Re-read metadata did not match the requested update.'],
    book: refreshed,
  }
}

async function clickSaveOnDetailsPage(page: Page): Promise<void> {
  await clickKdpActionButton(page, {
    buttonIds: ['save-announce', 'unsaved-changes-save-announce', 'save-and-continue-announce'],
    labels: ['Save as Draft', 'Save Changes', 'Save', 'Save and Continue'],
  })
}

function isKnownStaleDetailsWarning(message: string): boolean {
  return /language that was entered|Primary Marketplace Changed/i.test(message)
}

async function isReleaseNowConfigured(page: Page): Promise<boolean> {
  return page.evaluate(`(() => {
    const eventType = document.getElementById('data-release-event-type')?.value
    if (eventType === 'RELEASE_NOW') return true
    return [...document.querySelectorAll('input[name="data[print_book][future_release][enabled]"]')]
      .some((el) => el.value === 'false')
  })()`) as Promise<boolean>
}

async function filterActionablePageErrors(page: Page, errors: string[]): Promise<string[]> {
  const releaseNow = await isReleaseNowConfigured(page)
  return errors.filter((e) => {
    if (isKnownStaleDetailsWarning(e)) return false
    if (releaseNow && /release date is either in the past|previous draft release date/i.test(e)) {
      return false
    }
    return true
  })
}

async function readOnPageDescriptionLength(page: Page, format: KdpBookFormat): Promise<number> {
  return page.evaluate(`(() => {
    const names =
      ${JSON.stringify(
        format === 'paperback'
          ? ['data[print_book][description]']
          : format === 'hardcover'
            ? ['data[hardcover_book][description]']
            : ['data[description]'],
      )}
    for (const name of names) {
      const el = document.querySelector('input[name="' + name + '"]')
      if (el && el.value) return el.value.length
    }
    return 0
  })()`) as Promise<number>
}

async function isDetailsPageReady(page: Page, format: KdpBookFormat): Promise<boolean> {
  return page.evaluate((fmt) => {
    if (document.title === 'Server Busy') return false
    const kwId =
      fmt === 'paperback'
        ? 'data-print-book-keywords-0'
        : fmt === 'hardcover'
          ? 'data-hardcover-book-keywords-0'
          : 'data-keywords-0'
    return !!document.getElementById(kwId)
  }, format)
}

async function bypassServerBusy(page: Page): Promise<void> {
  const title = await page.title()
  if (title !== 'Server Busy') return

  const continueBtn = page
    .locator('input[type="submit"], button, a.a-button-text, span.a-button-inner')
    .filter({ hasText: /continue/i })
    .first()
  if (await continueBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await continueBtn.click({ timeout: 10_000 }).catch(() => {})
    await page.waitForTimeout(2000)
  }
}

async function openDetailsPageWithRetry(
  page: Page,
  format: KdpBookFormat,
  titleId: string,
): Promise<void> {
  const detailsUrl = setupPageUrl(format, titleId, 'details')

  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) {
      await page.waitForTimeout(3000 + attempt * 2000)
    }

    const response = await kdpGoto(page, detailsUrl, {
      waitUntil: 'networkidle',
      timeout: 120_000,
    })

    if (page.url().toLowerCase().includes('signin')) {
      throw new KdpAuthError()
    }
    if (!response?.ok()) {
      throw new KdpClientError(
        `Could not open KDP details page for ${titleId} (${format}).`,
      )
    }

    await bypassServerBusy(page)

    if ((await page.title()) === 'Server Busy') {
      await kdpGoto(page, detailsUrl, { waitUntil: 'networkidle', timeout: 120_000 })
    }

    if (await isDetailsPageReady(page, format)) {
      return
    }
  }

  throw new KdpClientError(
    `KDP details page did not load editable fields for ${titleId} (${format}). Amazon may be rate-limiting — try again in a few minutes.`,
  )
}

export async function updateBookMetadata(
  titleId: string,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
  options: KdpMetadataUpdateOptions = {},
): Promise<KdpMetadataUpdateResult> {
  if (!titleId.trim()) {
    throw new KdpClientError('titleId is required.')
  }
  if (format !== 'kindle' && format !== 'paperback' && format !== 'hardcover') {
    throw new KdpClientError('format must be kindle, paperback, or hardcover.')
  }
  if (!hasChanges(changes)) {
    throw new KdpClientError('No metadata changes provided.')
  }
  const dryRun = options.dryRun ?? false

  return withKdpPage(async (page) => {
    await openDetailsPageWithRetry(page, format, titleId)

    if (changes.language) {
      await ensureLanguageSelected(page, format, changes.language)
    }
    await setReleaseNow(page)

    const fillResult = await fillDetailsPage(page, format, changes)

    if (fillResult.skipped.length > 0 && fillResult.filled.length === 0) {
      throw new KdpClientError(
        `Could not find editable fields on KDP: ${fillResult.skipped.join(', ')}`,
      )
    }

    if (dryRun) {
      return {
        titleId,
        format,
        dryRun: true,
        filled: fillResult.filled,
        skipped: fillResult.skipped,
        saved: false,
        errors: [],
        book: null,
      }
    }

    if (changes.language) {
      await ensureLanguageSelected(page, format, changes.language)
    }
    await setReleaseNow(page)

    await clickSaveOnDetailsPage(page)

    if (page.url().toLowerCase().includes('signin')) {
      throw new KdpAuthError()
    }

    return finalizeMetadataSave(page, titleId, format, changes, fillResult)
  })
}

export async function updateBookMetadataBatch(
  updates: Array<{
    titleId: string
    format: KdpBookFormat
    changes: KdpMetadataChanges
  }>,
  options: KdpMetadataUpdateOptions = {},
): Promise<KdpMetadataBatchUpdateResult> {
  if (updates.length === 0) {
    throw new KdpClientError('No updates provided.')
  }

  const dryRun = options.dryRun ?? false
  const results: KdpMetadataUpdateResult[] = []

  await withKdpPage(async (page) => {
    for (let i = 0; i < updates.length; i++) {
      const update = updates[i]
      if (i > 0) {
        await kdpThrottle()
      }
      try {
        const result = await updateBookMetadataOnPage(
          page,
          update.titleId,
          update.format,
          update.changes,
          dryRun,
        )
        results.push(result)
      } catch (e) {
        if (e instanceof KdpAuthError) throw e
        results.push({
          titleId: update.titleId,
          format: update.format,
          dryRun,
          filled: [],
          skipped: [],
          saved: false,
          errors: [e instanceof Error ? e.message : 'Update failed.'],
          book: null,
        })
      }
    }
  })

  return {
    dryRun,
    results,
    succeeded: results.filter((r) => r.saved || (dryRun && r.filled.length > 0)).length,
    failed: results.filter((r) => !r.saved && !(dryRun && r.filled.length > 0)).length,
  }
}

export async function updateBookMetadataOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
  dryRun: boolean,
  options: { skipOpen?: boolean } = {},
): Promise<KdpMetadataUpdateResult> {
  if (!options.skipOpen) {
    await openDetailsPageWithRetry(page, format, titleId)
  }

  const fillResult = await fillDetailsPage(page, format, changes)

  if (fillResult.skipped.length > 0 && fillResult.filled.length === 0) {
    throw new KdpClientError(
      `Could not find editable fields: ${fillResult.skipped.join(', ')}`,
    )
  }

  if (dryRun) {
    return {
      titleId,
      format,
      dryRun: true,
      filled: fillResult.filled,
      skipped: fillResult.skipped,
      saved: false,
      errors: [],
      book: null,
    }
  }

  if (changes.language) {
    await ensureLanguageSelected(page, format, changes.language)
  }
  await setReleaseNow(page)

  await clickSaveOnDetailsPage(page)

  if (page.url().toLowerCase().includes('signin')) {
    throw new KdpAuthError()
  }

  return finalizeMetadataSave(page, titleId, format, changes, fillResult)
}

/** Only raised when the guarded path has not clicked Save or Publish. */
export class KdpGuardedMetadataPreflightError extends KdpClientError {
  constructor(message: string, code: string) {
    super(message, code)
    this.name = 'KdpGuardedMetadataPreflightError'
  }
}

/**
 * A Save click can return before the exact authenticated details GET reflects
 * persisted changes. Poll only that read, never Save or Publish again.
 * fetchBookMetadata's GET is throttled by kdpRequestGet. A missing or wrong
 * identity/route, auth failure or transport error must not become a success.
 */
export async function readGuardedKindleSave(
  read: () => Promise<KdpBookMetadata | null>, titleId: string, changes: KdpMetadataChanges,
): Promise<{ book: KdpBookMetadata | null; verified: boolean }> {
  let book: KdpBookMetadata | null = null
  for (let attempt = 0; attempt < 3; attempt++) {
    book = await read()
    if (!book || book.titleId !== titleId || book.format !== 'kindle') break
    if ((!changes.keywords || book.kindleKeywordSlots?.length === 7) &&
        metadataChangesApplied({ ...book, keywords: book.kindleKeywordSlots || book.keywords }, changes)) {
      return { book, verified: true }
    }
  }
  return { book, verified: false }
}

/** Save just the approved Kindle description/keywords, with no release-setting or recovery mutations. */
export async function saveGuardedKindleOptimisation(
  page: Page, titleId: string, changes: KdpMetadataChanges,
): Promise<KdpMetadataUpdateResult> {
  if (!exactSetupStep(page.url(), titleId, 'details')) {
    throw new KdpGuardedMetadataPreflightError('The Kindle details editor was not the exact requested title.', 'metadata_details_route_mismatch')
  }
  const fill = await fillDetailsPage(page, 'kindle', changes)
  const expectedFields = Object.keys(changes)
  if (fill.skipped.length || expectedFields.some((field) => !fill.filled.includes(field))) {
    throw new KdpGuardedMetadataPreflightError('A requested Kindle metadata field could not be filled.', 'metadata_fields_not_filled')
  }
  if (changes.keywords) {
    const slots = await page.evaluate(() => Array.from({ length: 7 }, (_, i) => {
      const input = document.getElementById(`data-keywords-${i}`) ||
        document.querySelector(`input[name="data[keywords][${i}]"]`)
      return input instanceof HTMLInputElement ? input.value : null
    }))
    const intended = keywordSlots(changes.keywords)
    if (!intended || slots.some((value, i) => value === null || value.trim() !== intended[i])) {
      throw new KdpGuardedMetadataPreflightError('Not all seven Kindle keyword slots match the requested edit.', 'metadata_keyword_fill_unverified')
    }
  }
  if (changes.description !== undefined) {
    // The existing Kindle parser reads this exact submitted field. Do not
    // trust a generic editor/hidden-field fill flag before the first Save.
    const description = await page.evaluate(() => {
      const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        'input[name="data[description]"], textarea[name="data[description]"]')
      return fields.length === 1 ? fields[0].value : null
    })
    if (description === null || !normaliseDescription(description) ||
        normaliseDescription(description) !== normaliseDescription(plainTextToDescriptionHtml(changes.description))) {
      throw new KdpGuardedMetadataPreflightError('The exact Kindle description form did not match the approved edit.', 'metadata_description_fill_unverified')
    }
  }
  await clickExactKindleMetadataAction(page, 'save')
  // Save and Continue can return before its provider request/redirect has
  // completed. Reading the details GET too early can observe the old values.
  // Wait for the exact continuation, never click Save again or navigate to
  // force progress. A missing continuation remains an uncertain action.
  try {
    await page.waitForURL(url => exactSetupStep(url.href, titleId, 'content'), { timeout: 20_000 })
  } catch {
    if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
    throw new KdpClientError('The Kindle details Save did not reach the exact content step.', 'metadata_save_continuation_unverified')
  }
  if (!exactSetupStep(page.url(), titleId, 'content')) {
    throw new KdpClientError('The Kindle details Save reached an unexpected route.', 'metadata_save_continuation_unverified')
  }
  const parse = await page.context().newPage()
  let book: KdpBookMetadata | null
  let verified: boolean
  try {
    ({ book, verified } = await readGuardedKindleSave(
      () => fetchBookMetadata(page, parse, { titleId, format: 'kindle' }, { exactKindleDetails: true }),
      titleId, changes,
    ))
  } finally {
    await parse.close().catch(() => {})
  }
  const exactBook = book && book.titleId === titleId && book.format === 'kindle' ? book : null
  const fieldEvidence = {
    ...(changes.description !== undefined ? { description: !exactBook ? 'unavailable' :
      metadataChangesApplied(exactBook, { description: changes.description }) ? 'matched' : 'mismatch' } : {}),
    ...(changes.keywords !== undefined ? { keywords: exactBook?.kindleKeywordSlots?.length !== 7 ? 'unavailable' :
      metadataChangesApplied({ ...exactBook, keywords: exactBook.kindleKeywordSlots }, { keywords: changes.keywords }) ? 'matched' : 'mismatch' } : {}),
  }
  return { titleId, format: 'kindle', dryRun: false, ...fill, saved: Boolean(verified), fieldEvidence,
    errors: verified ? [] : ['Signed-in Kindle metadata readback did not match the approved fields.'], book }
}

export async function saveDetailsOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  changes: KdpMetadataChanges,
  options: { categories?: KdpCategorySpec[] } = {},
): Promise<KdpMetadataUpdateResult> {
  const { result, recoveryLog } = await runWithRecovery(
    page,
    { step: 'details', language: changes.language },
    async () => {
      if (!page.url().includes('/details')) {
        await openDetailsPageWithRetry(page, format, titleId)
      }
      await ensureReleaseDateScheduled(page)
      if (changes.language) {
        await ensureLanguageSelected(page, format, changes.language)
      }
      if (options.categories?.length) {
        const { updateCategoriesOnPage } = await import('./kdpCategories.ts')
        await updateCategoriesOnPage(page, titleId, format, options.categories, {
          isAdultContent: changes.isAdultContent ?? false,
          language: changes.language,
          persist: false,
        })
      }
      const fillResult = await fillDetailsPage(page, format, changes)
      await clickSaveOnDetailsPage(page)
      await page.waitForTimeout(5000)
      if (page.url().toLowerCase().includes('signin')) {
        throw new KdpAuthError()
      }
      return finalizeMetadataSave(page, titleId, format, changes, fillResult)
    },
    {
      maxAttempts: 5,
      verify: async (r) => r.saved,
      collectErrors: async (p, err) => {
        const extra = err instanceof Error ? [err.message] : err ? [String(err)] : []
        return gatherBlockers(p, extra)
      },
    },
  )

  return {
    ...result,
    recoveryLog: recoveryLog.length > 0 ? recoveryLog : undefined,
  }
}

export async function findBookInCache(
  titleId: string,
  format: KdpBookFormat,
): Promise<KdpBookMetadata | null> {
  const cache = await readMetadataCache()
  return (
    cache?.books.find((b) => b.titleId === titleId && b.format === format) ?? null
  )
}
