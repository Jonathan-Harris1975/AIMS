import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright-core'
import { KdpAuthError, KdpClientError } from './kdpClient.ts'
import { fetchBookMetadata, requireFreshPricingAsin, requireKindlePricingFormIdentity, setupPageUrl,
  verifyKindleBookshelfIdentity, withKdpPage } from './kdpMetadata.ts'
import { kdpGoto } from './kdpHttp.ts'
import { kdpThrottle } from './kdpRateLimit.ts'
import {
  type KdpBookFormat,
  type KdpBookMetadata,
  patchBookInCache,
  readMetadataCache,
} from './metadataStore.ts'
import { clickKdpActionButton, dismissKdpOverlays } from './kdpUiHelpers.ts'
import { gatherBlockers, recoverFromBlockers, type RecoveryAttempt } from './kdpRecovery.ts'
import { isKdp70RoyaltyPlan, kdpPriceBandForKey, parseKdpPriceMinorUnits, parseKdpUkPriceMinor, validateKdpPriceChanges } from './kdpPriceRules.ts'

import { collectPageErrors } from './kdpWizard.ts'

const PARSE_PRICING_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), './browser/parseBookPricing.js'),
  'utf8',
)
const FILL_PRICING_FN = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), './browser/fillBookPricing.js'),
  'utf8',
)

export type KdpPricingChanges = {
  listPriceUsd?: string
  prices?: Record<string, string>
  territory?: 'worldwide' | 'individual'
  royaltyPlan?: string
  kdpSelect?: boolean
}

export type KdpPricingUpdateOptions = {
  dryRun?: boolean
}

export type KdpPricingUpdateResult = {
  titleId: string
  format: KdpBookFormat
  dryRun: boolean
  filled: string[]
  skipped: string[]
  saved: boolean
  errors: string[]
  book: KdpBookMetadata | null
  recoveryLog?: RecoveryAttempt[]
}

type FillResult = { filled: string[]; skipped: string[] }

type ExactUkPriceIntent = {
  titleId: string
  asin: string
  title?: string
  homeMarketplace?: string
  previousMinor: number
  targetMinor: number
  recordLinkedConversions?: (rows: StorefrontPriceProbe[]) => Promise<void>
}

type PricingFieldDrift = { marketFields: string[]; nonPriceFields: string[] }
type StorefrontPriceControl = {
  marketplace: string; count: number; visible: boolean; editable: boolean; disabled: boolean
  providerPricingMode?: 'primary' | 'linked_uk' | 'linked_us' | 'linked_other' | 'unverified'
}
type StorefrontPriceProbe = StorefrontPriceControl & {
  beforeMinor: number | null; afterMinor: number | null
}

export class KdpGuardedPricePreflightError extends KdpClientError {
  readonly fieldDrift?: PricingFieldDrift
  readonly storefrontPriceProbe?: StorefrontPriceProbe[]

  constructor(message: string, code = 'pricing_preflight_unverified',
    fieldDrift?: PricingFieldDrift, storefrontPriceProbe?: StorefrontPriceProbe[]) {
    const stableCode = String(code || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60)
    super(message, stableCode || 'pricing_preflight_unverified')
    this.name = 'KdpGuardedPricePreflightError'
    this.fieldDrift = fieldDrift
    this.storefrontPriceProbe = storefrontPriceProbe
  }
}

type GuardedPricingPage = {
  asin: string
  royaltyPlan: string
  fileSizeKb: string
  territory?: string
  kdpSelect?: boolean
  prices: Record<string, string>
}

const UK_PRICE_KEYS = new Set(['UK', 'GB', 'GBP'])
// The live Kindle account exposes all thirteen storefronts. A partial
// hydration or a recalculation in flight must not be used as the before/after
// comparison baseline, even when the UK field and royalty plan have loaded.
const GUARDED_KINDLE_MARKETS = ['AU', 'BR', 'CA', 'DE', 'ES', 'FR', 'IN', 'IT', 'JP', 'MX', 'NL', 'UK', 'US']
const PRICE_STABILITY_SAMPLES = 7
const PRICE_STABILITY_REQUIRED = 3
const PRICE_STABILITY_INTERVAL_MS = 750
const GUARDED_US_PRICE_FIELD = 'input[name="data[digital][channels][amazon][US][price_vat_inclusive]"]'
const GUARDED_UK_PRICE_FIELD = 'input[name="data[digital][channels][amazon][UK][price_vat_inclusive]"]'

function readComparablePriceMinor(value: string | undefined): number | null {
  // Only canonicalise plain provider input amounts, never currency signs,
  // groupings, placeholders or a missing field.
  if (typeof value !== 'string' || !/^\d+(?:[.,]\d{1,2})?$/.test(value.trim())) return null
  const amount = parseKdpPriceMinorUnits(value.trim())
  return Number.isSafeInteger(amount) ? amount : null
}

function priceFieldEqual(before: string | undefined, after: string | undefined): boolean {
  if (before === after) return true
  const a = readComparablePriceMinor(before), b = readComparablePriceMinor(after)
  return a !== null && a === b
}

async function inspectStorefrontPriceControls(page: Page): Promise<StorefrontPriceControl[]> {
  const rows = await page.evaluate(() => {
    // Observe only exact Kindle storefront controls already used by the
    // production parser. Control availability is not a pricing-mode signal.
    const found: Record<string, StorefrontPriceControl> = Object.create(null)
    const inputs = document.querySelectorAll<HTMLInputElement>('input[name^="data[digital][channels][amazon]"]')
    for (const el of inputs) {
      const marketplace = el.name.match(/^data\[digital\]\[channels\]\[amazon\]\[([A-Z]{2})\]\[price_vat_inclusive\]$/)?.[1]
      if (!marketplace) continue
      const row = found[marketplace] ?? (found[marketplace] = { marketplace, count: 0, visible: false, editable: false, disabled: false })
      const visible = el.type !== 'hidden' && Boolean(el.getClientRects().length) && getComputedStyle(el).visibility === 'visible'
      const disabled = el.matches(':disabled')
      row.count++
      row.visible ||= visible
      row.disabled ||= disabled
      row.editable ||= visible && !disabled && !el.readOnly
      // Publicly documented KDP conversion label, scoped to one exact price
      // row. Missing, hidden, duplicate or ambiguous labels remain unverified.
      const container = el.closest?.('tr,[role="row"]')
      const rowFields = container?.querySelectorAll('input[name^="data[digital][channels][amazon]"][name$="[price_vat_inclusive]"]')?.length || 0
      if (!visible || rowFields !== 1) continue
      const normalize = (text: string) => text.trim().replace(/\s+/g, ' ')
      const isPrimary = (label: string) => /^All marketplaces are based on this price\.?$/i.test(label)
      const isLinkedUk = (label: string) => /^Based on Amazon\.co\.uk$/i.test(label)
      const isLinkedUs = (label: string) => /^Based on Amazon\.com$/i.test(label)
      const isLinkedOther = (label: string) => /^Based on Amazon\.(?:com(?:\.au|\.br|\.mx)?|ca|de|es|fr|in|it|co\.jp|nl)$/i.test(label)
      const knownLabel = (label: string) => isPrimary(label) || isLinkedUk(label) || isLinkedUs(label) || isLinkedOther(label)
      // Read an exact visible label even when an adjacent inline element
      // joins its rendered line to the price text. Only the smallest matching
      // visible node counts; multiple sibling labels remain ambiguous.
      const elements = Array.from(container?.querySelectorAll<HTMLElement>('*') || [])
        .filter(node => Boolean(node.getClientRects().length) && getComputedStyle(node).visibility === 'visible' &&
          typeof node.innerText === 'string' && knownLabel(normalize(node.innerText)))
      const leaves = elements.filter(node => !elements.some(other => other !== node && node.contains(other)))
      const lineLabels = container?.innerText?.split(/\r?\n/).map(normalize).filter(knownLabel) || []
      const labels = leaves.length ? leaves.map(node => normalize(node.innerText)) : lineLabels
      // If the two readings disagree on multiplicity or label, fail closed.
      if (labels.length !== 1 || lineLabels.length > 1 || (lineLabels.length === 1 && lineLabels[0].toLowerCase() !== labels[0].toLowerCase())) continue
      if (isPrimary(labels[0])) row.providerPricingMode = 'primary'
      else if (isLinkedUk(labels[0]) && marketplace !== 'UK') row.providerPricingMode = 'linked_uk'
      else if (isLinkedUs(labels[0]) && marketplace !== 'US') row.providerPricingMode = 'linked_us'
      else if (isLinkedOther(labels[0])) row.providerPricingMode = 'linked_other'
    }
    return Object.values(found)
  })
  if (!Array.isArray(rows)) return []
  return rows.filter(row => /^[A-Z]{2}$/.test(row?.marketplace) && Number.isSafeInteger(row?.count) && row.count > 0)
    .sort((a, b) => a.marketplace.localeCompare(b.marketplace)).slice(0, 32)
    .map(row => ({ marketplace: row.marketplace, count: row.count, visible: row.visible === true,
      editable: row.count === 1 && row.editable === true, disabled: row.disabled === true,
      providerPricingMode: row.count === 1 && row.visible && (row.providerPricingMode === 'primary' || row.providerPricingMode === 'linked_uk' || row.providerPricingMode === 'linked_us' || row.providerPricingMode === 'linked_other') ? row.providerPricingMode : 'unverified' }))
}

function changedGuardedPricingFields(before: GuardedPricingPage, after: GuardedPricingPage): PricingFieldDrift {
  const keys = new Set([...Object.keys(before.prices), ...Object.keys(after.prices)])
  const marketFields = [...keys].filter(key => !UK_PRICE_KEYS.has(key) && !priceFieldEqual(before.prices[key], after.prices[key]))
    .map(key => /^[A-Z]{2,3}$/.test(key) ? key : 'unrecognised').sort()
  const nonPriceFields = (['royaltyPlan', 'fileSizeKb', 'territory', 'kdpSelect'] as const)
    .filter(key => before[key] !== after[key])
  return { marketFields: [...new Set(marketFields)], nonPriceFields }
}

async function fillGuardedMarketplacePrice(page: Page, _format: KdpBookFormat, changes: KdpPricingChanges): Promise<FillResult> {
  // Use only the exact existing Kindle storefront field, not the generic
  // currency-ID fallback (also used for print). Let normal form events run.
  const keys = Object.keys(changes.prices ?? {})
  const currency = keys[0]
  const value = changes.prices?.[currency]
  if (keys.length !== 1 || !value || !['GBP', 'USD'].includes(currency)) return { filled: [], skipped: ['prices'] }
  const field = page.locator(currency === 'USD' ? GUARDED_US_PRICE_FIELD : GUARDED_UK_PRICE_FIELD)
  if (await field.count() !== 1 || !await field.isVisible() || !await field.isEditable({ timeout: 6_000 })) {
    return { filled: [], skipped: ['prices'] }
  }
  await field.fill(value, { timeout: 6_000 })
  await field.blur({ timeout: 6_000 })
  return { filled: ['prices'], skipped: [] }
}

async function prepareGuardedKindlePublish(page: Page): Promise<() => Promise<void>> {
  const button = page.getByRole('button', { name: /^Publish Your Kindle eBook$/i })
  if (await button.count() !== 1 || !await button.isVisible() || !await button.isEnabled({ timeout: 6_000 })) {
    throw new KdpGuardedPricePreflightError(
      'KDP did not expose one available Kindle publication action.',
      'pricing_publish_action_unavailable',
    )
  }
  // A trial checks actionability without submitting. Any failure after a
  // real click is attempted stays uncertain and must be reconciled, not replayed.
  await button.click({ trial: true, timeout: 6_000 })
  return () => button.click({ timeout: 15_000 })
}

function exactPricingUrl(url: string, titleId: string): boolean {
  try {
    const actual = new URL(url)
    const expected = new URL(setupPageUrl('kindle', titleId, 'pricing'))
    return actual.origin === expected.origin && actual.pathname === expected.pathname
  } catch { return false }
}

function guardedPricingFingerprint(pricing: GuardedPricingPage): string | null {
  const prices = pricing?.prices || {}
  if (!GUARDED_KINDLE_MARKETS.every(key => Object.hasOwn(prices, key))) return null
  const amounts = Object.entries(prices).map(([key, value]) => [key, readComparablePriceMinor(value)] as const)
  if (amounts.some(([key, minor]) => minor === null || (key === 'JP' && minor % 100 !== 0))) return null
  if (Object.hasOwn(prices, 'USD') && !priceFieldEqual(prices.USD, prices.US)) return null
  // Include the complete parsed price map and non-price fields in stability.
  // In particular, do not allow a changing territory or royalty plan to
  // masquerade as an ordinary price-table refresh.
  return JSON.stringify([
    pricing.asin, pricing.royaltyPlan, pricing.fileSizeKb, pricing.territory, pricing.kdpSelect,
    amounts.sort(([a], [b]) => a.localeCompare(b)),
  ])
}

async function readStableGuardedPricingPage(page: Page, titleId: string): Promise<GuardedPricingPage> {
  let last: string | null = null
  let consecutive = 0
  let observedComplete = false
  for (let sample = 0; sample < PRICE_STABILITY_SAMPLES; sample++) {
    if (!exactPricingUrl(page.url(), titleId)) {
      throw new KdpGuardedPricePreflightError('KDP did not open the exact Kindle pricing page.', 'pricing_route_mismatch')
    }
    const pricing = await page.evaluate(`(${PARSE_PRICING_FN})()`) as GuardedPricingPage
    const key = guardedPricingFingerprint(pricing)
    if (key !== null) observedComplete = true
    consecutive = key !== null ? (key === last ? consecutive + 1 : 1) : 0
    if (consecutive >= PRICE_STABILITY_REQUIRED) return pricing
    last = key
    if (sample + 1 < PRICE_STABILITY_SAMPLES) await page.waitForTimeout(PRICE_STABILITY_INTERVAL_MS)
  }
  throw new KdpGuardedPricePreflightError(
    observedComplete ? 'The signed-in Kindle storefront prices did not settle.' : 'A complete signed-in Kindle storefront price table was unavailable.',
    observedComplete ? 'pricing_storefront_snapshot_unstable' : 'pricing_storefront_snapshot_incomplete',
  )
}

async function readGuardedPricingPage(page: Page, intent: ExactUkPriceIntent, expectedMinor: number | null,
  allowVerifiedBookshelf: () => Promise<void>) {
  const pricing = await readStableGuardedPricingPage(page, intent.titleId)
  if (pricing.asin) requireFreshPricingAsin(pricing.asin, intent.asin)
  else await allowVerifiedBookshelf()
  const amounts = Object.entries(pricing.prices ?? {})
    .filter(([key]) => UK_PRICE_KEYS.has(key)).map(([, value]) => parseKdpUkPriceMinor(value))
  if (!isKdp70RoyaltyPlan(pricing.royaltyPlan) || !amounts.length || amounts.some(value => value === null || value !== amounts[0] || (expectedMinor !== null && value !== expectedMinor))) {
    throw new KdpGuardedPricePreflightError('Signed-in UK price or 70% plan no longer matches the guarded title.', 'pricing_basis_changed')
  }
  return pricing
}

function guardedSubmissionUncertain(): KdpClientError {
  return new KdpClientError('KDP price publication could not be confirmed; reconciliation is required.',
    'pricing_submission_uncertain')
}

/**
 * A guarded UK price update uses Amazon's Publish Your Kindle eBook action
 * once, without changing metadata, release settings or other marketplace fields.
 * All pre-click rejections are distinguishable from an uncertain submission.
 */
async function publishGuardedKindlePriceRoute(intent: ExactUkPriceIntent, source: 'UK' | 'US', {
  usePage = withKdpPage, navigate = kdpGoto, fill = fillGuardedMarketplacePrice,
  prepareSubmit = prepareGuardedKindlePublish, pageErrors = collectPageErrors,
  verifyBookshelf = verifyKindleBookshelfIdentity, verifyForm = requireKindlePricingFormIdentity,
} = {}, verifyBaseline?: (fingerprint: string) => void) {
  if (!/^[A-Z0-9]{10,20}$/.test(intent.titleId) || !/^B0[A-Z0-9]{8}$/.test(intent.asin) ||
      !Number.isSafeInteger(intent.previousMinor) || !Number.isSafeInteger(intent.targetMinor) ||
      intent.previousMinor < 0 || intent.targetMinor <= intent.previousMinor) {
    throw new KdpGuardedPricePreflightError('Invalid exact-title Kindle price intent.', 'pricing_intent_invalid')
  }
  let submissionStarted = false
  try {
    return await usePage(async (page) => {
      // The shared context can reuse the callback after authentication
      // recovery. Never navigate or fill again once a publication action
      // has been attempted, even if a caller retries the whole callback.
      if (submissionStarted) throw guardedSubmissionUncertain()
      const response = await navigate(page, setupPageUrl('kindle', intent.titleId, 'pricing'), {
        waitUntil: 'domcontentloaded', timeout: 45_000,
      })
      if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
      if (!response?.ok()) throw new KdpGuardedPricePreflightError('KDP pricing page could not be loaded.', 'pricing_page_unavailable')
      // The signed-in royalty option is rendered after hydration on some
      // accounts. Use the already observed parser rather than inventing a new selector.
      await page.waitForFunction(`(() => {
        const pricing = (${PARSE_PRICING_FN})()
        return !!(pricing.royaltyPlan && pricing.fileSizeKb &&
          (pricing.prices.UK || pricing.prices.GB || pricing.prices.GBP))
      })()`, undefined, { timeout: 6_000 })
      let freshlyBound = false
      const verifyWithoutFormAsin = async () => {
        const title = intent.title?.trim()
        if (!title) throw new KdpGuardedPricePreflightError('The pricing form requires an exact signed-in title.', 'pricing_form_title_missing')
        await verifyForm(page, intent.titleId, title)
        if (freshlyBound) return
        const shelfPage = await page.context().newPage()
        try {
          await verifyBookshelf(shelfPage, intent.titleId, intent.asin)
          freshlyBound = true
        } finally {
          await shelfPage.close().catch(() => {})
        }
      }
      const signedIn = await readGuardedPricingPage(page, intent, intent.previousMinor, verifyWithoutFormAsin)
      if (verifyBaseline) {
        const fingerprint = guardedPricingFingerprint(signedIn)
        if (!fingerprint) throw new KdpGuardedPricePreflightError('Pricing baseline is incomplete.', 'pricing_storefront_snapshot_incomplete')
        verifyBaseline(fingerprint)
      }
      const ukChanges = { prices: { GBP: (intent.targetMinor / 100).toFixed(2) } }
      const errors = validateKdpPriceChanges('kindle', ukChanges, signedIn.royaltyPlan, signedIn.fileSizeKb)
      if (errors.length) throw new KdpGuardedPricePreflightError(errors.join(' '), 'pricing_rules_invalid')
      const beforeControls = await inspectStorefrontPriceControls(page).catch(() => [])
      const mode = (rows: StorefrontPriceControl[], market: string) =>
        rows.find(row => row.marketplace === market && row.count === 1 && row.visible)?.providerPricingMode
      const hasPrimary = (rows: StorefrontPriceControl[]) =>
        mode(rows, source) === 'primary' && rows.filter(row => row.providerPricingMode === 'primary').length === 1
      const verifyAfter = async (expected: number | null) => readGuardedPricingPage(page, intent, expected, async () => {
        if (!freshlyBound) requireFreshPricingAsin('', intent.asin)
        await verifyWithoutFormAsin()
      })
      const fillExact = async (changes: KdpPricingChanges) => {
        const filled = await fill(page, 'kindle', changes)
        if (!filled.filled.includes('prices') || filled.skipped.length > 0) {
          throw new KdpGuardedPricePreflightError('The exact marketplace pricing field could not be filled.', 'pricing_field_fill_failed')
        }
      }
      let afterFill: GuardedPricingPage
      let submit: () => Promise<void>
      if (source === 'US') {
        // Home marketplace is only a routing hint. Require positive, visible
        // provider evidence of US-primary / UK-linked pricing before a USD trial.
        if (!hasPrimary(beforeControls) || mode(beforeControls, 'UK') !== 'linked_us') {
          throw new KdpGuardedPricePreflightError('US-primary and UK-linked pricing are not verified.', 'pricing_us_linkage_unverified')
        }
        const previousUsd = readComparablePriceMinor(signedIn.prices.US)
        if (previousUsd === null || previousUsd <= 0 || intent.previousMinor <= 0) {
          throw new KdpGuardedPricePreflightError('USD conversion basis is unavailable.', 'pricing_us_linkage_unverified')
        }
        // Use the observed ratio only to seed a bounded, UNSUBMITTED preview.
        // The actual provider-calculated UK amount, not this estimate, is the gate.
        let usd = Math.max(previousUsd + 1, Math.ceil(previousUsd * intent.targetMinor / intent.previousMinor))
        const tried = new Set<number>()
        let matched: GuardedPricingPage | null = null
        for (let attempt = 0; attempt < 3; attempt++) {
          const changes = { prices: { USD: (usd / 100).toFixed(2) } }
          if (tried.has(usd) || usd <= previousUsd || validateKdpPriceChanges('kindle', changes, signedIn.royaltyPlan, signedIn.fileSizeKb).length) break
          tried.add(usd)
          await fillExact(changes)
          const preview = await verifyAfter(null)
          const uk = readComparablePriceMinor(preview.prices.UK)
          const actualUsd = readComparablePriceMinor(preview.prices.US)
          if (actualUsd !== usd || uk === null || uk <= 0) break
          if (uk === intent.targetMinor) { matched = preview; break }
          const next = Math.round(usd * intent.targetMinor / uk)
          usd = next === usd ? usd + (uk < intent.targetMinor ? 1 : -1) : next
        }
        if (!matched) throw new KdpGuardedPricePreflightError('USD preview did not produce the exact required GBP price.', 'pricing_us_target_unmatched')
        afterFill = matched
        submit = await prepareSubmit(page)
      } else {
        // Never silently turn an explicitly linked UK price into a manual override.
        if (mode(beforeControls, 'UK') === 'linked_us') {
          throw new KdpGuardedPricePreflightError('UK price is explicitly linked to the US primary.', 'pricing_uk_linked_us')
        }
        await fillExact(ukChanges)
        submit = await prepareSubmit(page)
        afterFill = await verifyAfter(intent.targetMinor)
      }
      // Re-read after the actionability trial: no changed field or stale price
      // may slip between the final preview and the real publication action.
      if (source === 'US') {
        const finalPreview = await verifyAfter(intent.targetMinor)
        if (guardedPricingFingerprint(afterFill) !== guardedPricingFingerprint(finalPreview)) {
          throw new KdpGuardedPricePreflightError('Pricing changed after final preview.', 'pricing_storefront_snapshot_unstable')
        }
        afterFill = finalPreview
      }
      const drift = changedGuardedPricingFields(signedIn, afterFill)
      let linkedConversions: StorefrontPriceProbe[] = []
      if (source === 'US' || drift.marketFields.length || drift.nonPriceFields.length) {
        const controls = exactPricingUrl(page.url(), intent.titleId)
          ? await inspectStorefrontPriceControls(page).catch(() => []) : []
        const probe = controls.map(row => ({ ...row,
          beforeMinor: readComparablePriceMinor(signedIn.prices[row.marketplace]),
          afterMinor: readComparablePriceMinor(afterFill.prices[row.marketplace]) }))
        const linkMode = source === 'US' ? 'linked_us' : 'linked_uk'
        const linked = !drift.nonPriceFields.length && hasPrimary(beforeControls) && hasPrimary(controls) &&
          (source !== 'US' || (mode(beforeControls, 'UK') === 'linked_us' && mode(controls, 'UK') === 'linked_us')) &&
          drift.marketFields.every(key => {
            const market = key === 'USD' ? 'US' : key
            if (key === 'USD' && (!priceFieldEqual(signedIn.prices.USD, signedIn.prices.US) ||
              !priceFieldEqual(afterFill.prices.USD, afterFill.prices.US))) return false
            const row = probe.find(item => item.marketplace === market)
            return (market === source || (mode(beforeControls, market) === linkMode && mode(controls, market) === linkMode)) &&
              row?.beforeMinor != null && row.afterMinor != null &&
              validateKdpPriceChanges('kindle', { prices: { [market]: afterFill.prices[market] } },
                signedIn.royaltyPlan, signedIn.fileSizeKb).length === 0
          })
        if (!linked) throw new KdpGuardedPricePreflightError(
          'Price entry changed pricing fields outside the intended marketplace.',
          'pricing_other_marketplace_changed', drift, probe.length ? probe : undefined,
        )
        linkedConversions = probe.filter(row => drift.marketFields.includes(row.marketplace) ||
          (row.marketplace === 'US' && drift.marketFields.includes('USD')))
      }
      if (linkedConversions.length) {
        if (!intent.recordLinkedConversions) throw new KdpGuardedPricePreflightError(
          'Linked price changes require durable pre-submit evidence.', 'pricing_linked_evidence_missing')
        await intent.recordLinkedConversions(linkedConversions)
      }
      submissionStarted = true
      try {
        await submit() // Any failure here is uncertain: never replay the click.
        if (page.url().toLowerCase().includes('signin')) throw guardedSubmissionUncertain()
        const submissionErrors = await pageErrors(page)
        if (page.url().toLowerCase().includes('signin')) throw guardedSubmissionUncertain()
        return { published: submissionErrors.length === 0, errors: submissionErrors, submissionAttempted: true, steps: [], linkedConversions }
      } catch {
        // KdpAuthError would make the surrounding browser context remove the
        // session and retry this whole callback. After an action attempt that
        // retry is unsafe. Translate *inside* the callback before the context
        // receives the error. The ledger must reconcile, not retry submission.
        throw guardedSubmissionUncertain()
      }
    })
  } catch (error) {
    // Context cleanup can also fail after the action. Never classify any
    // post-action exception as a proven preflight (safe-to-retry) error.
    if (submissionStarted) throw guardedSubmissionUncertain()
    if (error instanceof KdpGuardedPricePreflightError) throw error
    // Preserve only an existing stable internal reason code; never persist provider text.
    if (error instanceof KdpClientError && error.code) {
      throw new KdpGuardedPricePreflightError(
        'Exact-title pricing preflight could not be verified.',
        error.code,
      )
    }
    // A failure to start the signed-in browser is known to precede the publish action.
    if (error instanceof KdpAuthError) {
      throw new KdpGuardedPricePreflightError(
        'The authorised KDP session is unavailable for the exact-title price preflight.',
        'kdp_session_unavailable',
      )
    }
    const code = error instanceof Error && error.name === 'TimeoutError'
      ? 'pricing_preflight_timeout'
      : 'pricing_preflight_unverified'
    throw new KdpGuardedPricePreflightError(
      'Exact-title pricing preflight could not be verified.',
      code,
    )
  }
}


// Compatibility entry point for explicit UK-only callers and the original
// regression fixtures. The scheduled royalty worker uses the dual route.
export function publishGuardedUkKindlePrice(intent: ExactUkPriceIntent, deps?: Parameters<typeof publishGuardedKindlePriceRoute>[2]) {
  return publishGuardedKindlePriceRoute(intent, 'UK', deps)
}

const ALTERNATE_PRICE_ROUTE_CODES = new Set([
  'pricing_us_linkage_unverified', 'pricing_us_target_unmatched',
  'pricing_uk_linked_us', 'pricing_field_fill_failed',
  'pricing_other_marketplace_changed',
])

export async function publishGuardedMarketplaceKindlePrice(intent: ExactUkPriceIntent,
  deps?: Parameters<typeof publishGuardedKindlePriceRoute>[2]) {
  const primary = /^Amazon\.com$/i.test(intent.homeMarketplace?.trim() || '') ? 'US' : 'UK'
  let baseline: string | undefined
  const verifyBaseline = (fingerprint: string) => {
    if (baseline !== undefined && baseline !== fingerprint) {
      throw new KdpGuardedPricePreflightError('Persisted pricing changed before the alternate preview.', 'pricing_basis_changed')
    }
    baseline = fingerprint
  }
  try {
    return await publishGuardedKindlePriceRoute(intent, primary, deps, verifyBaseline)
  } catch (error) {
    // Only a proven pre-click, currency-specific failure permits an alternate
    // route. The new browser invocation reopens and revalidates the exact
    // persisted baseline; no preview edits or uncertain clicks are replayed.
    if (!(error instanceof KdpGuardedPricePreflightError) || !ALTERNATE_PRICE_ROUTE_CODES.has(error.code) ||
        error.fieldDrift?.nonPriceFields?.length) throw error
    return publishGuardedKindlePriceRoute(intent, primary === 'US' ? 'UK' : 'US', deps, verifyBaseline)
  }
}


function buildFillPayload(changes: KdpPricingChanges): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  if (changes.listPriceUsd !== undefined) payload.listPriceUsd = changes.listPriceUsd
  if (changes.prices !== undefined) payload.prices = changes.prices
  if (changes.territory !== undefined) payload.territory = changes.territory
  if (changes.royaltyPlan !== undefined) payload.royaltyPlan = changes.royaltyPlan
  if (changes.kdpSelect !== undefined) payload.kdpSelect = changes.kdpSelect
  return payload
}

function hasChanges(changes: KdpPricingChanges): boolean {
  return Object.keys(buildFillPayload(changes)).length > 0
}

async function fillPricingPage(
  page: Page,
  format: KdpBookFormat,
  changes: KdpPricingChanges,
): Promise<FillResult> {
  const payload = buildFillPayload(changes)
  return page.evaluate(
    `(${FILL_PRICING_FN})(${JSON.stringify(format)}, ${JSON.stringify(payload)})`,
  ) as Promise<FillResult>
}

async function clickSaveOnPricingPage(page: Page): Promise<void> {
  await clickKdpActionButton(page, {
    buttonIds: [],
    labels: ['Save as Draft', 'Save and Continue', 'Save'],
  })
}

/** Poll until KDP unlocks the pricing page (content processing complete). */
export async function waitForPricingPageReady(
  page: Page,
  format: KdpBookFormat,
  titleId: string,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 600_000
  const deadline = Date.now() + timeoutMs
  const pricingUrl = setupPageUrl(format, titleId, 'pricing')

  while (Date.now() < deadline) {
    const response = await kdpGoto(page, pricingUrl, {
      waitUntil: 'networkidle',
      timeout: 120_000,
    }).catch(() => null)

    if (response?.ok() && (await isPricingPageReady(page))) return true
    await page.waitForTimeout(10_000)
  }
  return false
}

async function isPricingPageReady(page: Page): Promise<boolean> {
  return page.evaluate(`(() => {
    if (document.title === 'Server Busy') return false
    return (
      !!document.getElementById('price-input-usd') ||
      !!document.querySelector('input[name="data[print_book][list_price][USD][amount]"]') ||
      !!document.querySelector('input[name="data[print_book][list_price][US][amount]"]') ||
      !!document.querySelector('input[name="data[hardcover_book][list_price][USD][amount]"]') ||
      !!document.querySelector('input[name="data[hardcover_book][list_price][US][amount]"]') ||
      !!document.querySelector('input[name="data[digital][royalty_plan]"]') ||
      !!document.querySelector('input[name="data[digital][channels][amazon][US][price_vat_inclusive]"]') ||
      !!document.querySelector('input[name="data[digital][royalty_rate]-radio"]') ||
      !!document.querySelector('input[name="data[is_select]-check"]')
    )
  })()`) as Promise<boolean>
}

async function openPricingPageWithRetry(
  page: Page,
  format: KdpBookFormat,
  titleId: string,
): Promise<void> {
  const pricingUrl = setupPageUrl(format, titleId, 'pricing')

  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await page.waitForTimeout(3000 + attempt * 2000)

    const response = await kdpGoto(page, pricingUrl, {
      waitUntil: 'networkidle',
      timeout: 120_000,
    })

    if (page.url().toLowerCase().includes('signin')) throw new KdpAuthError()
    if (!response?.ok()) {
      throw new KdpClientError(`Could not open KDP pricing page for ${titleId} (${format}).`)
    }

    if (await isPricingPageReady(page)) return
  }

  throw new KdpClientError(
    `KDP pricing page did not load for ${titleId} (${format}).`,
  )
}

export function pricingApplied(book: KdpBookMetadata, changes: KdpPricingChanges): boolean {
  if (changes.listPriceUsd !== undefined) {
    const actual = book.listPriceUsd || book.prices.USD || book.prices.US || ''
    if (!samePrice(actual, changes.listPriceUsd)) return false
  }
  if (changes.prices !== undefined) {
    for (const [key, expected] of Object.entries(changes.prices)) {
      const wantedMarket = kdpPriceBandForKey(key)?.marketplace
      const priceEntries = Object.entries(book.prices)
      const actualEntry = priceEntries.find(([actualKey]) => actualKey.toUpperCase() === key.toUpperCase())
        ?? priceEntries.find(([actualKey]) => {
          const actualMarket = kdpPriceBandForKey(actualKey)?.marketplace
          return Boolean(wantedMarket && actualMarket === wantedMarket)
        })
      const actual = actualEntry?.[1] ?? (
        wantedMarket === 'US' ? book.listPriceUsd : undefined
      )
      if (actual === undefined || !samePrice(actual, expected)) return false
    }
  }
  if (changes.kdpSelect !== undefined && book.kdpSelect !== changes.kdpSelect) {
    return false
  }
  if (changes.royaltyPlan !== undefined && book.royaltyPlan !== changes.royaltyPlan) {
    return false
  }
  if (changes.territory !== undefined && book.territory !== changes.territory) {
    return false
  }
  return true
}

function samePrice(actual: string, expected: string): boolean {
  const actualMinor = parseKdpPriceMinorUnits(actual)
  const expectedMinor = parseKdpPriceMinorUnits(expected)
  if (actualMinor !== null && expectedMinor !== null) return actualMinor === expectedMinor
  return actual.trim().toLowerCase() === expected.trim().toLowerCase()
}

export async function updateBookPricingOnPage(
  page: Page,
  titleId: string,
  format: KdpBookFormat,
  changes: KdpPricingChanges,
  dryRun: boolean,
  options: { skipOpen?: boolean } = {},
): Promise<KdpPricingUpdateResult> {
  const cache = await readMetadataCache()
  const cachedBook = cache?.books.find((book) => book.titleId === titleId && book.format === format)
  if (!options.skipOpen) {
    await openPricingPageWithRetry(page, format, titleId)
  }

  // A new KDP title may not be in the metadata cache yet. Prefer the actual
  // signed-in pricing page, including its delivery file size, before filling.
  const pagePricing = await page.evaluate(`(() => {
    const read = (name) => document.querySelector('input[name="' + name + '"]')?.value?.trim() || ''
    const bytes = read('data[digital][filesize_bytes]')
    const fileSizeKb = /^\\d+$/.test(bytes) && Number.isSafeInteger(Number(bytes))
      ? String(Math.ceil(Number(bytes) / 1024)) : ''
    const royaltyPlan =
      document.querySelector('input[name="data[digital][royalty_plan]"]:checked')?.value ||
      document.querySelector('input[name="data[digital][royalty_rate]-radio"]:checked')?.value ||
      document.querySelector('input[type="hidden"][name="data[digital][royalty_plan]"]')?.value?.trim() ||
      document.querySelector('input[type="hidden"][name="data[digital][royalty_rate]"]')?.value?.trim() || ''
    return { fileSizeKb, royaltyPlan }
  })()`) as { fileSizeKb: string; royaltyPlan: string }
  const pricePolicyErrors = validateKdpPriceChanges(
    format, changes, pagePricing.royaltyPlan || cachedBook?.royaltyPlan,
    pagePricing.fileSizeKb || cachedBook?.fileSizeKb,
  )
  if (pricePolicyErrors.length > 0) {
    throw new KdpClientError(pricePolicyErrors.join(' '))
  }

  const fillResult = await fillPricingPage(page, format, changes)

  if (changes.listPriceUsd !== undefined) {
    const usd = page.locator('#price-input-usd').first()
    if (await usd.isVisible({ timeout: 3000 }).catch(() => false)) {
      await usd.scrollIntoViewIfNeeded().catch(() => {})
      await usd.click({ timeout: 5000 }).catch(() => {})
      await usd.fill(changes.listPriceUsd)
      await page.waitForTimeout(300)
      if (!fillResult.filled.includes('listPriceUsd')) fillResult.filled.push('listPriceUsd')
      fillResult.skipped = fillResult.skipped.filter((s) => s !== 'listPriceUsd')
    }
  }

  if (changes.territory === 'worldwide') {
    const worldwide = page.locator('#worldwide-rights')
    if (await worldwide.isVisible({ timeout: 2000 }).catch(() => false)) {
      await worldwide.check({ timeout: 5000 }).catch(() => {})
    }
  }

  if (fillResult.skipped.includes('listPriceUsd') && changes.listPriceUsd !== undefined) {
    await page.evaluate(
      `(price) => {
        const el =
          document.getElementById('price-input-usd') ||
          document.querySelector('input[name="data[print_book][list_price][USD][amount]"]') ||
          document.querySelector('input[name="data[print_book][list_price][US][amount]"]')
        if (el) {
          el.value = price
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
      }`,
      changes.listPriceUsd,
    )
    if (!fillResult.filled.includes('listPriceUsd')) {
      fillResult.filled.push('listPriceUsd')
      fillResult.skipped = fillResult.skipped.filter((s) => s !== 'listPriceUsd')
    }
  }

  if (fillResult.skipped.length > 0 && fillResult.filled.length === 0) {
    throw new KdpClientError(
      `Could not find editable pricing fields: ${fillResult.skipped.join(', ')}`,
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

  await dismissKdpOverlays(page)

  const recoveryLog: RecoveryAttempt[] = []
  let refreshed: KdpBookMetadata | null = null
  let saved = false

  for (let attempt = 1; attempt <= 4; attempt++) {
    await dismissKdpOverlays(page)
    await clickSaveOnPricingPage(page)
    await page.waitForTimeout(5000)

    const parsePage = await page.context().newPage()
    try {
      refreshed = await fetchBookMetadata(page, parsePage, { titleId, format })
    } finally {
      await parsePage.close().catch(() => {})
    }

    if (refreshed && pricingApplied(refreshed, changes)) {
      saved = true
      break
    }

    if (attempt < 4) {
      const blockers = await gatherBlockers(page, ['Pricing changes were not verified after save.'])
      const recovery = await recoverFromBlockers(page, blockers, { step: 'pricing' })
      recovery.attempt = attempt
      recoveryLog.push(recovery)
      await page.waitForTimeout(1500)
    }
  }

  if (saved && refreshed && pricingApplied(refreshed, changes)) {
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
      recoveryLog: recoveryLog.length > 0 ? recoveryLog : undefined,
    }
  }

  return {
    titleId,
    format,
    dryRun: false,
    filled: fillResult.filled,
    skipped: fillResult.skipped,
    saved: false,
    errors: ['Pricing changes were not verified after save.'],
    book: refreshed,
    recoveryLog: recoveryLog.length > 0 ? recoveryLog : undefined,
  }
}

export async function updateBookPricing(
  titleId: string,
  format: KdpBookFormat,
  changes: KdpPricingChanges,
  options: KdpPricingUpdateOptions = {},
): Promise<KdpPricingUpdateResult> {
  if (!titleId.trim()) throw new KdpClientError('titleId is required.')
  if (!hasChanges(changes)) throw new KdpClientError('No pricing changes provided.')

  const dryRun = options.dryRun ?? false

  return withKdpPage(
    async (page) => updateBookPricingOnPage(page, titleId, format, changes, dryRun),
    { headless: true },
  )
}

export async function updateBookPricingBatch(
  updates: Array<{ titleId: string; format: KdpBookFormat; changes: KdpPricingChanges }>,
  options: KdpPricingUpdateOptions = {},
): Promise<{ dryRun: boolean; results: KdpPricingUpdateResult[]; succeeded: number; failed: number }> {
  const dryRun = options.dryRun ?? false
  const results: KdpPricingUpdateResult[] = []

  for (let i = 0; i < updates.length; i++) {
    if (i > 0) await kdpThrottle()
    try {
      results.push(await updateBookPricing(updates[i].titleId, updates[i].format, updates[i].changes, { dryRun }))
    } catch (e) {
      results.push({
        titleId: updates[i].titleId,
        format: updates[i].format,
        dryRun,
        filled: [],
        skipped: [],
        saved: false,
        errors: [e instanceof Error ? e.message : 'Update failed.'],
        book: null,
      })
    }
  }

  return {
    dryRun,
    results,
    succeeded: results.filter((r) => r.saved || (dryRun && r.filled.length > 0)).length,
    failed: results.filter((r) => !r.saved && !(dryRun && r.filled.length > 0)).length,
  }
}
