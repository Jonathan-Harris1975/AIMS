import { KdpAuthError, KdpClientError } from './kdpClient.ts'
import {
  type KdpCategorySpec,
  updateCategoriesOnPage,
} from './kdpCategories.ts'
import { completePrintContentOnPage, uploadBookContentOnPage, type KdpPrintContentSettings } from './kdpContentUpdate.ts'
import {
  createTitleOnPage,
  ensureReleaseDateScheduled,
  openSetupStep,
  resolveTitleIdAfterSave,
  setReleaseNow,
} from './kdpCreateTitle.ts'
import { kdpGoto } from './kdpHttp.ts'
import { exactSetupStep, setupPageUrl, syncKindleOptimisationMetadata, withKdpPage } from './kdpMetadata.ts'
import {
  type KdpMetadataChanges,
  saveDetailsOnPage,
  saveGuardedKindleOptimisation,
  updateBookMetadataOnPage,
} from './kdpMetadataUpdate.ts'
import {
  type KdpPricingChanges,
  updateBookPricingOnPage,
  waitForPricingPageReady,
} from './kdpPricingUpdate.ts'
import type { RecoveryAttempt } from './kdpRecovery.ts'
import { dismissKdpOverlays } from './kdpUiHelpers.ts'
import {
  clickPublish,
  clickExactKindleMetadataAction,
  clickSaveAsDraft,
  clickSaveAndContinue,
  collectPageErrors,
  titleIdFromUrl,
} from './kdpWizard.ts'
import type { KdpBookFormat, KdpBookMetadata } from './metadataStore.ts'
import type { Page } from 'playwright-core'

export type PublishContentSpec = {
  interiorPath?: string
  coverPath?: string
  printSettings?: KdpPrintContentSettings
  forceReplaceFiles?: boolean
}

export type PublishBookRequest = {
  format: KdpBookFormat
  /** Existing title; omit when create=true */
  titleId?: string
  /** Start a new draft on /en_US/create */
  create?: boolean
  dryRun?: boolean
  /** Click Publish at end — only when dryRun=false and user explicitly opts in */
  publish?: boolean
  details?: KdpMetadataChanges
  guardedKindleMetadata?: boolean
  categories?: KdpCategorySpec[]
  content?: PublishContentSpec
  pricing?: KdpPricingChanges
}

export type PublishStepResult = {
  step: string
  success: boolean
  detail?: unknown
  errors: string[]
}

export type PublishBookResult = {
  titleId: string | null
  format: KdpBookFormat
  dryRun: boolean
  published: boolean
  steps: PublishStepResult[]
  errors: string[]
  /** Actions taken to recover from KDP blockers (also persisted in .kdp-session/recovery-learnings.json). */
  recoveryLog?: RecoveryAttempt[]
}

function hasMetadata(changes?: KdpMetadataChanges): boolean {
  if (!changes) return false
  return Object.keys(changes).length > 0
}

export function publishBlockers(steps: PublishStepResult[], errors: string[]): string[] {
  const failed = steps.filter((step) => !step.success || step.errors.length > 0).map((step) => step.step)
  return [...new Set([...errors.filter(Boolean), ...failed.map((step) => `Step failed: ${step}`)])]
}

type AfterGuardedPublish = (result: PublishBookResult,
  read: (expectedAsin: string) => Promise<KdpBookMetadata>) => Promise<void>

/** Fresh exact Bookshelf/details read using separate pages in the same authenticated
 * context, without interrupting a still-settling Publish navigation. */
async function readSameSessionKindleMetadata(page: Page, titleId: string, expectedAsin: string) {
  return syncKindleOptimisationMetadata(titleId, 'kindle', expectedAsin, {
    usePages: async fn => {
      const action = await page.context().newPage()
      try {
        const parse = await page.context().newPage()
        try { return await fn({ action, parse }) }
        finally { await parse.close().catch(() => {}) }
      } finally { await action.close().catch(() => {}) }
    },
  })
}

export async function publishGuardedKindleOptimisation(request: PublishBookRequest, {
  usePage = withKdpPage, navigate = kdpGoto, save = saveGuardedKindleOptimisation, click = clickExactKindleMetadataAction,
  afterGuardedPublish, readPostPublish = readSameSessionKindleMetadata,
}: {
  usePage?: typeof withKdpPage, navigate?: typeof kdpGoto, save?: typeof saveGuardedKindleOptimisation,
  click?: typeof clickExactKindleMetadataAction, afterGuardedPublish?: AfterGuardedPublish,
  readPostPublish?: typeof readSameSessionKindleMetadata,
} = {}): Promise<PublishBookResult> {
  const titleId = request.titleId?.trim() || ''
  const changes = request.details
  if (request.format !== 'kindle' || request.create !== false || request.dryRun || !request.publish ||
      !/^[A-Z0-9]{10,20}$/.test(titleId) || request.pricing || request.categories?.length || request.content ||
      !changes || !Object.keys(changes).length || Object.keys(changes).some((key) => key !== 'description' && key !== 'keywords')) {
    throw new KdpClientError('The guarded Kindle path allows an existing title and approved metadata only.')
  }
  return usePage(async (page) => {
    const openExact = async (step: 'details' | 'pricing') => {
      const response = await navigate(page, setupPageUrl('kindle', titleId, step), {
        waitUntil: 'domcontentloaded', timeout: 45_000,
      })
      if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
      if (!response?.ok() || !exactSetupStep(page.url(), titleId, step)) {
        throw new KdpClientError('The Kindle form did not match the exact title and step.', 'metadata_setup_route_mismatch')
      }
    }
    await openExact('details')
    const saved = await save(page, titleId, changes)
    const steps: PublishStepResult[] = [{ step: 'save-details', success: saved.saved, errors: saved.errors,
      ...(saved.fieldEvidence ? { detail: { fieldEvidence: saved.fieldEvidence } } : {}) }]
    if (!saved.saved || saved.errors.length) {
      return { titleId, format: 'kindle', dryRun: false, published: false, steps, errors: saved.errors }
    }
    const requireContinuation = async (step: 'content' | 'pricing') => {
      try {
        await page.waitForURL(url => exactSetupStep(url.href, titleId, step), { timeout: 20_000 })
      } catch {
        if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
        throw new KdpClientError('The Kindle wizard did not continue to the exact expected step.', 'metadata_setup_route_mismatch')
      }
      if (!exactSetupStep(page.url(), titleId, step)) {
        throw new KdpClientError('The Kindle wizard did not continue to the exact expected step.', 'metadata_setup_route_mismatch')
      }
    }
    // Follow KDP's documented wizard rather than jumping directly to pricing.
    // No content, rights, release or pricing edit is performed.
    await requireContinuation('content')
    await click(page, 'save')
    steps.push({ step: 'continue-content', success: true, errors: [] })
    await requireContinuation('pricing')
    await click(page, 'publish')
    // This records only the button action. Reconciliation must observe a
    // separate signed-in provider transition before accepting changed keywords.
    steps.push({ step: 'publish', success: true, detail: { action: 'clicked' }, errors: [] })
    const result: PublishBookResult = { titleId, format: 'kindle', dryRun: false, published: true, steps, errors: [] }
    // Let the durable optimiser record the click before observing transient
    // provider review state, while the same authenticated context is open.
    if (afterGuardedPublish && changes.keywords) {
      await afterGuardedPublish(result, expectedAsin => readPostPublish(page, titleId, expectedAsin))
    }
    return result
  // Session expiry may be recovered on the next independent operation, never
  // by re-running this callback after a Save or Publish click.
  }, { headless: true, retryExpired: false })
}

export async function publishBook(
  request: PublishBookRequest,
  { afterGuardedPublish }: { afterGuardedPublish?: AfterGuardedPublish } = {},
): Promise<PublishBookResult> {
  if (request.guardedKindleMetadata) return publishGuardedKindleOptimisation(request, { afterGuardedPublish })
  const format = request.format
  const dryRun = request.dryRun ?? false
  const shouldCreate = request.create === true || (!request.titleId && request.create !== false)

  if (!shouldCreate && !request.titleId?.trim()) {
    throw new KdpClientError('titleId is required unless create=true.')
  }
  if (shouldCreate && dryRun) {
    // Visiting KDP /create and clicking a format button reserves a weekly title
    // creation slot. A dry-run must never consume one just to inspect readiness.
    throw new KdpClientError('Dry-run cannot create a KDP title; use a verified existing draft.')
  }
  if (request.publish && dryRun) {
    throw new KdpClientError('Cannot publish with dryRun=true.')
  }

  return withKdpPage(async (page) => {
    const steps: PublishStepResult[] = []
    const errors: string[] = []
    const recoveryLog: RecoveryAttempt[] = []
    let titleId = request.titleId?.trim() || 'new'
    let onDetailsPage = false
    const pricingOnly = !shouldCreate && Boolean(request.pricing) && !hasMetadata(request.details) &&
      !request.categories?.length && !request.content?.interiorPath && !request.content?.coverPath

    if (shouldCreate) {
      titleId = await createTitleOnPage(page, format)
      onDetailsPage = true
      await dismissKdpOverlays(page)
      steps.push({
        step: 'create',
        success: true,
        detail: { titleId, url: page.url() },
        errors: [],
      })
    } else if (titleId && !pricingOnly) {
      await openSetupStep(page, format, titleId, 'details')
      onDetailsPage = true
    }

    if (hasMetadata(request.details)) {
      try {
        const result = await updateBookMetadataOnPage(
          page,
          titleId,
          format,
          request.details!,
          true,
          { skipOpen: onDetailsPage },
        )
        onDetailsPage = true
        steps.push({
          step: 'details',
          success: result.filled.length > 0 && result.skipped.length === 0,
          detail: { filled: result.filled, skipped: result.skipped },
          errors: result.errors,
        })
        if (result.errors.length) errors.push(...result.errors)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Details step failed.'
        steps.push({ step: 'details', success: false, errors: [msg] })
        errors.push(msg)
        if (e instanceof KdpAuthError) throw e
      }
    }

    if (request.categories?.length) {
      try {
        const result = await updateCategoriesOnPage(
          page,
          titleId,
          format,
          request.categories,
          {
            isAdultContent: request.details?.isAdultContent ?? false,
            language: request.details?.language ?? 'English',
          },
        )
        onDetailsPage = true
        steps.push({
          step: 'categories',
          success: result.browseNodeIds.length > 0 || result.applied > 0,
          detail: { browseNodeIds: result.browseNodeIds, applied: result.applied },
          errors: result.errors.filter((e) => !/Add at least one new category/i.test(e)),
        })
        if (result.errors.length) errors.push(...result.errors)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Categories step failed.'
        steps.push({ step: 'categories', success: false, errors: [msg] })
        errors.push(msg)
      }
    }

    if (!dryRun && !pricingOnly) {
      await setReleaseNow(page)
    }

    if (!dryRun && (hasMetadata(request.details) || request.categories?.length)) {
      try {
        let saveResult: Awaited<ReturnType<typeof saveDetailsOnPage>> | undefined
        if (hasMetadata(request.details)) {
          saveResult = await saveDetailsOnPage(
            page,
            titleId,
            format,
            request.details!,
            { categories: request.categories },
          )
          if (!saveResult.saved) {
            steps.push({
              step: 'save-details',
              success: false,
              detail: { titleId },
              errors: saveResult.errors,
            })
            errors.push(...saveResult.errors)
          } else {
            steps.push({
              step: 'save-details',
              success: true,
              detail: { titleId, book: saveResult.book },
              errors: [],
            })
          }
          if (saveResult.recoveryLog?.length) recoveryLog.push(...saveResult.recoveryLog)
        } else {
          await clickSaveAsDraft(page)
          await page.waitForTimeout(3000)
          const pageErrors = await collectPageErrors(page)
          const gotId = titleIdFromUrl(page.url())
          if (gotId) titleId = gotId
          const blocking = pageErrors.filter(
            (e) => !/language that was entered|release date is either in the past/i.test(e),
          )
          steps.push({
            step: 'save-details',
            success: blocking.length === 0 || !!gotId,
            detail: { titleId },
            errors: blocking,
          })
          if (blocking.length) errors.push(...blocking)
        }
        let resolved: string | null = null
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            resolved = await resolveTitleIdAfterSave(page, format)
            break
          } catch {
            await page.waitForTimeout(2000)
          }
        }
        if (resolved) titleId = resolved
        const fromUrl = titleIdFromUrl(page.url())
        if (fromUrl) titleId = fromUrl
        onDetailsPage = false
      } catch (e) {
        const pageErrors = await collectPageErrors(page)
        const msg = e instanceof Error ? e.message : 'Save details failed.'
        steps.push({
          step: 'save-details',
          success: false,
          errors: pageErrors.length ? pageErrors : [msg],
        })
        errors.push(...(pageErrors.length ? pageErrors : [msg]))
      }
    } else if (dryRun && onDetailsPage) {
      steps.push({
        step: 'save-details',
        success: true,
        detail: { skipped: true, reason: 'dryRun' },
        errors: [],
      })
    }

    const content = request.content
    const saveDetailsStep = steps.find((s) => s.step === 'save-details')
    const detailsFilled = steps.find((s) => s.step === 'details')?.success === true
    const isExistingDraft = Boolean(titleId && titleId !== 'new' && request.create !== true)
    const attemptedDetailsSave =
      hasMetadata(request.details) || (request.categories?.length ?? 0) > 0
    const detailsSaved =
      (!attemptedDetailsSave && isExistingDraft && !dryRun) ||
      saveDetailsStep?.success === true ||
      (isExistingDraft && !dryRun && detailsFilled)
    if ((content?.interiorPath || content?.coverPath) && detailsSaved && !dryRun) {
      try {
        const result = await completePrintContentOnPage(page, titleId, format, {
          interiorPath: content.interiorPath || '',
          coverPath: content.coverPath || '',
          printSettings: content.printSettings,
          forceReplaceFiles: content.forceReplaceFiles === true,
        })
        const contentOk =
          (!content.interiorPath || result.interiorUploaded) &&
          (!content.coverPath || result.coverUploaded)
        steps.push({
          step: 'content',
          success: contentOk,
          detail: {
            isbn: result.isbn,
            interiorUploaded: result.interiorUploaded,
            coverUploaded: result.coverUploaded,
          },
          errors: result.errors,
        })
        if (content.interiorPath && !result.interiorUploaded) {
          errors.push('Interior upload could not be verified.')
        }
        if (content.coverPath && !result.coverUploaded) {
          errors.push('Cover upload could not be verified.')
        }
        if (result.errors.length) errors.push(...result.errors)
        if (result.recoveryLog?.length) recoveryLog.push(...result.recoveryLog)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Content step failed.'
        steps.push({ step: 'content', success: false, errors: [msg] })
        errors.push(msg)
      }
    } else if ((content?.interiorPath || content?.coverPath) && dryRun) {
      steps.push({ step: 'content', success: true, detail: { dryRun: true }, errors: [] })
    }

    const contentStep = steps.find((s) => s.step === 'content')
    const contentSaved =
      !request.content?.interiorPath && !request.content?.coverPath
        ? true
        : contentStep?.success === true

    if (request.pricing && detailsSaved && contentSaved && !dryRun && publishBlockers(steps, errors).length === 0) {
      const pricingReady = await waitForPricingPageReady(page, format, titleId, {
        timeoutMs: 600_000,
      })
      if (!pricingReady) {
        steps.push({
          step: 'pricing',
          success: false,
          errors: [
            'KDP pricing page did not become available — manuscript/cover may still be processing.',
          ],
        })
        errors.push(
          'KDP pricing page did not become available — manuscript/cover may still be processing.',
        )
      } else {
        try {
          const result = await updateBookPricingOnPage(
            page,
            titleId,
            format,
            request.pricing,
            false,
            { skipOpen: true },
          )
          steps.push({
            step: 'pricing',
            success: result.saved,
            detail: { filled: result.filled, saved: result.saved },
            errors: result.errors,
          })
          if (result.errors.length) errors.push(...result.errors)
          if (result.recoveryLog?.length) recoveryLog.push(...result.recoveryLog)
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Pricing step failed.'
          steps.push({ step: 'pricing', success: false, errors: [msg] })
          errors.push(msg)
        }
      }
    } else if (request.pricing && detailsSaved && dryRun) {
      if (titleId !== 'new') {
        await openSetupStep(page, format, titleId, 'pricing')
      }
      try {
        const result = await updateBookPricingOnPage(
          page,
          titleId,
          format,
          request.pricing,
          true,
          { skipOpen: titleId === 'new' },
        )
        steps.push({
          step: 'pricing',
          success: result.filled.length > 0 && result.skipped.length === 0,
          detail: { filled: result.filled, saved: result.saved },
          errors: result.errors,
        })
        if (result.errors.length) errors.push(...result.errors)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Pricing step failed.'
        steps.push({ step: 'pricing', success: false, errors: [msg] })
        errors.push(msg)
      }
    }

    if (request.pricing && !dryRun && !steps.some((step) => step.step === 'pricing')) {
      steps.push({ step: 'pricing', success: false, errors: ['Pricing step did not complete.'] })
    }

    let published = false
    if (request.publish && !dryRun && publishBlockers(steps, errors).length > 0) {
      const blockers = publishBlockers(steps, errors)
      steps.push({ step: 'publish', success: false, errors: blockers })
      errors.push('Publish was not submitted because an earlier step failed.')
    } else if (request.publish && !dryRun) {
      try {
        // Metadata-only updates also finish on the pricing page.
        if (!request.pricing) await openSetupStep(page, format, titleId, 'pricing')
        const action = await clickPublish(page)
        published = true
        steps.push({ step: 'publish', success: true, detail: { action }, errors: [] })
      } catch (e) {
        const pageErrors = await collectPageErrors(page)
        const msg = e instanceof Error ? e.message : 'Publish failed.'
        steps.push({
          step: 'publish',
          success: false,
          errors: pageErrors.length ? pageErrors : [msg],
        })
        errors.push(...(pageErrors.length ? pageErrors : [msg]))
      }
    }

    let resolvedTitleId: string | null = titleId === 'new' ? null : titleId
    if (titleId === 'new') {
      resolvedTitleId = titleIdFromUrl(page.url())
    }

    return {
      titleId: resolvedTitleId === 'new' ? null : resolvedTitleId,
      format,
      dryRun,
      published,
      steps,
      errors,
      recoveryLog: recoveryLog.length > 0 ? recoveryLog : undefined,
    }
  }, { headless: true })
}

export async function createTitle(format: KdpBookFormat): Promise<{ titleId: string; url: string }> {
  return withKdpPage(async (page) => {
    const titleId = await createTitleOnPage(page, format)
    return { titleId, url: page.url() }
  })
}

export async function updateCategories(
  titleId: string,
  format: KdpBookFormat,
  categories: KdpCategorySpec[],
  options: { isAdultContent?: boolean; language?: string } = {},
) {
  return withKdpPage(async (page) =>
    updateCategoriesOnPage(page, titleId, format, categories, {
      ...options,
      persist: true,
    }),
  )
}
