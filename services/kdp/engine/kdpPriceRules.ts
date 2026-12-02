import type { KdpBookMetadata } from './metadataStore.ts'

/**
 * Official KDP 70% eBook price bands, reviewed against the KDP help page on
 * 2026-10-25. Refresh these rules when Amazon changes its published bands.
 */
export const KDP_PRICE_RULES_REVIEWED_AT = '2026-11-12'
export const KDP_PRICE_RULES_SOURCE = 'https://kdp.amazon.com/en_US/help/topic/G200634560'
export const KDP_UK_TARGET_ROYALTY_MINOR = 450
export const KDP_UK_QUALIFYING_EBOOK_VAT_PERCENT = 0
export const KDP_UK_ROYALTY_POLICY_SOURCE = 'https://kdp.amazon.com/en_US/help/topic/G200634500'

export function isKdp70RoyaltyPlan(plan: unknown): boolean {
  return /^(?:70|70_PERCENT)$/.test(String(plan ?? '').trim())
}

/** UK form fields are configured in GBP; do not strip arbitrary price text. */
export function parseKdpUkPriceMinor(raw: unknown): number | null {
  const value = String(raw ?? '').trim()
  return /^(?:£\s*)?\d+(?:[.,]\d{1,2})?$/.test(value) ? parseKdpPriceMinorUnits(value) : null
}

/**
 * Minimum UK list-price floor yielding at least £4.50 at the
 * 70% royalty rate, calculated as the ceiling of (£4.50 / 0.70) plus
 * verified KDP delivery cost, without crossing KDP's 70% band.
 * This single floor is shared by the royalty worker and market optimiser
 * so a subsequent research update cannot undo a compliant correction.
 * KDP delivery charge is £0.10/MB, rounded to a penny. The signed-in KDP
 * parser rounds the exact byte count up to KB before this calculation.
 * A missing file size cannot establish a royalty guarantee.
 */
function deliveryCostMinorForKb(kb: number): number {
  return Math.max(1, Math.round((kb * 10) / 1024))
}

export function uk70RoyaltyFloorMinor(fileSizeKb: string | number | null | undefined): number | null {
  const raw = String(fileSizeKb ?? '').trim()
  if (!/^\d+$/.test(raw)) return null
  const kb = Number(raw)
  if (!Number.isSafeInteger(kb) || kb <= 0 || kb > 1_000_000) return null
  const deliveryMinor = deliveryCostMinorForKb(kb)
  const minimumMinor = Math.ceil((KDP_UK_TARGET_ROYALTY_MINOR * 10) / 7) + deliveryMinor
  return minimumMinor
}

/**
 * Commercial UK test range for a specific signed-in Kindle delivery file.
 * The minimum is the lowest penny price meeting the mandatory £4.50 estimated
 * 70% royalty safeguard.
 * The maximum is a conservative, file-size-tiered EXPERIMENT ceiling, not
 * Amazon's published maximum and not a claim that larger files are better.
 * Market evidence selects a price inside these bounds; do not raise to the
 * ceiling simply because a file is larger.
 *
 * For the observed 309–464 KB catalogue, minima vary with the calculated
 * delivery charge. Missing sizes fail closed.
 */
export function uk70RoyaltyPriceRange(fileSizeKb: string | number | null | undefined) {
  const minimumMinor = uk70RoyaltyFloorMinor(fileSizeKb)
  if (minimumMinor === null || minimumMinor > 1299) return null
  const kb = Number(String(fileSizeKb).trim())
  const deliveryCostMinor = deliveryCostMinorForKb(kb)
  const sizeTier = Math.min(6, Math.max(1, 1 + Math.floor((kb - 300) / 50)))
  const maximumMinor = Math.min(1299, minimumMinor + sizeTier * 100)
  return {
    fileSizeKb: kb, deliveryCostMinor, minimumMinor, maximumMinor,
    ukVatPercent: KDP_UK_QUALIFYING_EBOOK_VAT_PERCENT, royaltyPolicySource: KDP_UK_ROYALTY_POLICY_SOURCE,
    minimumPrice: (minimumMinor / 100).toFixed(2),
    maximumPrice: (maximumMinor / 100).toFixed(2),
    estimatedRoyaltyAtMinimum: Number((0.70 * (minimumMinor - deliveryCostMinor) / 100).toFixed(2)),
    priceRangeBasis: 'verified_kdp_file_size_uk_70_percent',
    priceRationale: `UK 70% eBook: ${kb} KB KDP delivery file, ${(deliveryCostMinor / 100).toFixed(2)} GBP estimated delivery; ` +
      '£4.50 minimum royalty determines the lower limit. A conservative size-tiered testing allowance ' +
      'sets the upper limit, capped at the official £12.99 70% price-band maximum. ' +
      'File size does not measure content quality or customer demand.',
    rulesReviewedAt: KDP_PRICE_RULES_REVIEWED_AT,
    rulesSource: KDP_PRICE_RULES_SOURCE,
  }
}

export type KdpPriceBand = {
  marketplace: string
  currency: string
  minimum: number
  maximum: number
}

const MARKET_BANDS: Record<string, KdpPriceBand> = {
  US: { marketplace: 'US', currency: 'USD', minimum: 2.99, maximum: 12.99 },
  GB: { marketplace: 'GB', currency: 'GBP', minimum: 1.77, maximum: 12.99 },
  UK: { marketplace: 'GB', currency: 'GBP', minimum: 1.77, maximum: 12.99 },
  CA: { marketplace: 'CA', currency: 'CAD', minimum: 2.99, maximum: 12.99 },
  BR: { marketplace: 'BR', currency: 'BRL', minimum: 5.99, maximum: 31.99 },
  IN: { marketplace: 'IN', currency: 'INR', minimum: 99, maximum: 599 },
  JP: { marketplace: 'JP', currency: 'JPY', minimum: 250, maximum: 1650 },
  MX: { marketplace: 'MX', currency: 'MXN', minimum: 34.99, maximum: 199.99 },
  AU: { marketplace: 'AU', currency: 'AUD', minimum: 3.99, maximum: 15.99 },
  DE: { marketplace: 'DE', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  FR: { marketplace: 'FR', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  ES: { marketplace: 'ES', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  IT: { marketplace: 'IT', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  NL: { marketplace: 'NL', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  BE: { marketplace: 'BE', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  IE: { marketplace: 'IE', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  AT: { marketplace: 'AT', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  LU: { marketplace: 'LU', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  PT: { marketplace: 'PT', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  FI: { marketplace: 'FI', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  GR: { marketplace: 'GR', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  EE: { marketplace: 'EE', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  LV: { marketplace: 'LV', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  LT: { marketplace: 'LT', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  SI: { marketplace: 'SI', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  SK: { marketplace: 'SK', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  MT: { marketplace: 'MT', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
  CY: { marketplace: 'CY', currency: 'EUR', minimum: 2.69, maximum: 12.99 },
}

const CURRENCY_MARKET: Record<string, string> = {
  USD: 'US', GBP: 'GB', CAD: 'CA', BRL: 'BR', INR: 'IN',
  JPY: 'JP', MXN: 'MX', AUD: 'AU', EUR: 'DE',
}

export type KdpPriceFloorIssue = {
  titleId: string
  format: string
  title: string
  market: string
  currency: string | null
  listPrice: string
  minimum: number | null
  maximum: number | null
  severity: 'error' | 'warning'
  code: 'below_70_percent_minimum' | 'above_70_percent_maximum' | 'marketplace_price_unreadable' | 'marketplace_price_unmapped' | 'below_target_royalty' | 'target_royalty_unverifiable' | 'target_royalty_requires_70_percent'
  recommendedPrice: number | null
  message: string
}

export type KdpPriceFloorAnalysis = {
  rulesReviewedAt: string
  rulesSource: string
  bookCount: number
  issueCount: number
  belowMinimumCount: number
  aboveMaximumCount: number
  unverifiedPriceCount: number
  issues: KdpPriceFloorIssue[]
}

/** Parse a KDP list-price field into integer minor units; reject ambiguous data. */
export function parseKdpPriceMinorUnits(raw: string | number): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 100) : null
  }

  let value = raw.trim().replace(/[^\d.,-]/g, '')
  if (!value || !/^-?[\d.,]+$/.test(value)) return null
  if (value.includes(',') && value.includes('.')) {
    const decimalSeparator = value.lastIndexOf(',') > value.lastIndexOf('.') ? ',' : '.'
    const thousandsSeparator = decimalSeparator === ',' ? '.' : ','
    value = value.replaceAll(thousandsSeparator, '').replace(decimalSeparator, '.')
  } else {
    value = value.replace(',', '.')
  }
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(value)) return null
  const amount = Number(value)
  return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) : null
}

/** Resolve a KDP currency key (USD/GBP/EUR) or storefront code (US/GB/DE). */
export function kdpPriceBandForKey(key: string): KdpPriceBand | null {
  const normalized = key.trim().toUpperCase()
  const market = MARKET_BANDS[normalized] ? normalized : CURRENCY_MARKET[normalized]
  return market ? MARKET_BANDS[market] : null
}

export function validateKdpPriceChanges(
  format: KdpBookMetadata['format'],
  changes: { listPriceUsd?: string; prices?: Record<string, string>; royaltyPlan?: string },
  currentRoyaltyPlan?: string,
  fileSizeKb?: string,
): string[] {
  if (format !== 'kindle') return []
  const errors: string[] = []
  const proposed = Object.entries(changes.prices || {})
  if (changes.listPriceUsd !== undefined) proposed.push(['USD', changes.listPriceUsd])
  const effectiveRoyaltyPlan = changes.royaltyPlan ?? currentRoyaltyPlan
  const require70Maximum = isKdp70RoyaltyPlan(effectiveRoyaltyPlan)
  const royaltyPlanUnknown = !/^(?:35|35_PERCENT|70|70_PERCENT)$/.test(String(effectiveRoyaltyPlan ?? '').trim())

  for (const [key, raw] of proposed) {
    const band = kdpPriceBandForKey(key)
    if (!band) {
      errors.push(`Cannot verify ${key.toUpperCase()} against KDP's 70% eBook price band; refusing the price update.`)
      continue
    }
    const value = parseKdpPriceMinorUnits(raw)
    if (value === null) {
      errors.push(`Cannot safely parse the ${band.marketplace} eBook price; refusing the price update.`)
      continue
    }
    if (value < Math.round(band.minimum * 100)) {
      errors.push(`${band.marketplace} eBook price must be at least ${band.minimum} ${band.currency} for the 70% royalty price band.`)
    }
    if (band.marketplace === 'GB') {
      const royaltyFloor = uk70RoyaltyFloorMinor(fileSizeKb)
      if (!require70Maximum) errors.push('GB eBook pricing requires a verified 70% royalty plan for the £4.50 minimum royalty target.')
      if (royaltyFloor === null) {
        errors.push('Cannot verify the GB £4.50 royalty floor without a KDP delivery file size; refusing the price update.')
      } else if (value < royaltyFloor) {
        errors.push(`GB eBook price must be at least £${(royaltyFloor / 100).toFixed(2)} for a £4.50 estimated 70% royalty at the recorded delivery size.`)
      }
    }
    if (require70Maximum && value > Math.round(band.maximum * 100)) {
      errors.push(`${band.marketplace} eBook price cannot exceed ${band.maximum} ${band.currency} while selecting the 70% royalty option.`)
    } else if (royaltyPlanUnknown && value > Math.round(band.maximum * 100)) {
      errors.push(`Cannot verify the current royalty plan for a ${band.marketplace} eBook price above ${band.maximum} ${band.currency}; refusing the price update.`)
    }
  }
  return errors
}

function analyzePriceEntry(
  book: KdpBookMetadata,
  key: string,
  value: string,
  enforceMaximum: boolean,
): KdpPriceFloorIssue | null {
  const band = kdpPriceBandForKey(key)
  if (!band) {
    return {
      titleId: book.titleId,
      format: book.format,
      title: book.title,
      market: key.toUpperCase(),
      currency: null,
      listPrice: value,
      minimum: null,
      maximum: null,
      severity: 'warning',
      code: 'marketplace_price_unmapped',
      recommendedPrice: null,
      message: `No 70% price rule is configured for marketplace/currency ${key.toUpperCase()}; review it manually.`,
    }
  }

  const actual = parseKdpPriceMinorUnits(value)
  if (actual === null) {
    return {
      titleId: book.titleId,
      format: book.format,
      title: book.title,
      market: band.marketplace,
      currency: band.currency,
      listPrice: value,
      minimum: band.minimum,
      maximum: band.maximum,
      severity: 'warning',
      code: 'marketplace_price_unreadable',
      recommendedPrice: null,
      message: `Could not safely parse the ${band.marketplace} list price; review it manually.`,
    }
  }

  const minimum = Math.round(band.minimum * 100)
  const maximum = Math.round(band.maximum * 100)
  if (actual < minimum) {
    return {
      titleId: book.titleId,
      format: book.format,
      title: book.title,
      market: band.marketplace,
      currency: band.currency,
      listPrice: value,
      minimum: band.minimum,
      maximum: band.maximum,
      severity: 'error',
      code: 'below_70_percent_minimum',
      recommendedPrice: band.minimum,
      message: `${band.marketplace} list price is below the 70% royalty minimum of ${band.minimum} ${band.currency}.`,
    }
  }
  if (band.marketplace === 'GB') {
    const royaltyFloor = uk70RoyaltyFloorMinor(book.fileSizeKb)
    if (!enforceMaximum) return {
      titleId: book.titleId, format: book.format, title: book.title, market: band.marketplace, currency: band.currency, listPrice: value,
      minimum: royaltyFloor === null ? null : royaltyFloor / 100, maximum: band.maximum, severity: 'warning',
      code: 'target_royalty_requires_70_percent', recommendedPrice: null,
      message: 'UK £4.50 minimum royalties require the verified 70% royalty plan.',
    }
    if (royaltyFloor === null) return {
      titleId: book.titleId, format: book.format, title: book.title, market: band.marketplace, currency: band.currency, listPrice: value,
      minimum: null, maximum: band.maximum, severity: 'warning', code: 'target_royalty_unverifiable',
      recommendedPrice: null, message: 'UK £4.50 royalty floor cannot be verified without the KDP delivery file size.',
    }
    if (actual < royaltyFloor) return {
      titleId: book.titleId, format: book.format, title: book.title, market: band.marketplace, currency: band.currency, listPrice: value,
      minimum: royaltyFloor / 100, maximum: band.maximum, severity: 'error', code: 'below_target_royalty',
      recommendedPrice: royaltyFloor / 100,
      message: `GB list price is below the £${(royaltyFloor / 100).toFixed(2)} minimum for a £4.50 estimated 70% royalty.`,
    }
  }
  if (enforceMaximum && actual > maximum) {
    return {
      titleId: book.titleId,
      format: book.format,
      title: book.title,
      market: band.marketplace,
      currency: band.currency,
      listPrice: value,
      minimum: band.minimum,
      maximum: band.maximum,
      severity: 'error',
      code: 'above_70_percent_maximum',
      recommendedPrice: band.maximum,
      message: `${band.marketplace} list price is above the 70% royalty maximum of ${band.maximum} ${band.currency}.`,
    }
  }
  return null
}

export function analyzeKdpPriceFloors(books: KdpBookMetadata[]): KdpPriceFloorAnalysis {
  const issues: KdpPriceFloorIssue[] = []
  for (const book of books) {
    if (book.format !== 'kindle') continue
    const entries = Object.entries(book.prices || {}).filter(([, value]) => String(value ?? '').trim())
    if (book.listPriceUsd.trim() && !entries.some(([key]) => ['USD', 'US'].includes(key.toUpperCase()))) {
      entries.push(['USD', book.listPriceUsd])
    }

    entries.sort(([left], [right]) => {
      const leftBand = kdpPriceBandForKey(left)
      const rightBand = kdpPriceBandForKey(right)
      const leftIsStorefront = leftBand?.marketplace === left.toUpperCase()
      const rightIsStorefront = rightBand?.marketplace === right.toUpperCase()
      return Number(rightIsStorefront) - Number(leftIsStorefront)
    })

    // The parser can expose both the USD input and US storefront field. Treat
    // those as one price so a single violation is reported once.
    const seenMarkets = new Set<string>()
    for (const [key, rawValue] of entries) {
      const band = kdpPriceBandForKey(key)
      const marketKey = band?.marketplace ?? key.toUpperCase()
      if (seenMarkets.has(marketKey)) continue
      seenMarkets.add(marketKey)
      const enforceMaximum = /70/.test(String(book.royaltyPlan || ''))
      const issue = analyzePriceEntry(book, key, String(rawValue), enforceMaximum)
      if (issue) issues.push(issue)
    }
  }

  return {
    rulesReviewedAt: KDP_PRICE_RULES_REVIEWED_AT,
    rulesSource: KDP_PRICE_RULES_SOURCE,
    bookCount: books.filter((book) => book.format === 'kindle').length,
    issueCount: issues.length,
    belowMinimumCount: issues.filter((issue) => issue.code === 'below_70_percent_minimum' || issue.code === 'below_target_royalty').length,
    aboveMaximumCount: issues.filter((issue) => issue.code === 'above_70_percent_maximum').length,
    unverifiedPriceCount: issues.filter((issue) => issue.code === 'marketplace_price_unmapped' || issue.code === 'marketplace_price_unreadable' || issue.code === 'target_royalty_unverifiable' || issue.code === 'target_royalty_requires_70_percent').length,
    issues,
  }
}

export const __kdpPriceRuleTestHooks = { MARKET_BANDS, CURRENCY_MARKET, analyzePriceEntry }
