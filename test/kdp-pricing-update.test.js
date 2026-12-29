import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { KdpGuardedPricePreflightError, pricingApplied, publishGuardedMarketplaceKindlePrice, publishGuardedUkKindlePrice } from '../services/kdp/engine/kdpPricingUpdate.ts'
import { normalizeBookMetadata } from '../services/kdp/engine/metadataStore.ts'

function book(overrides = {}) {
  return normalizeBookMetadata({
    titleId: 'test-title',
    format: 'kindle',
    title: 'Test title',
    syncedAt: new Date().toISOString(),
    ...overrides,
  })
}

test('KDP pricing verification requires persisted values for every requested field', () => {
  const requested = {
    listPriceUsd: '4.99',
    prices: { US: '4.99', GB: '1.77' },
    territory: 'worldwide',
    royaltyPlan: '70_PERCENT',
    kdpSelect: true,
  }

  assert.equal(
    pricingApplied(
      book({
        listPriceUsd: '4.99',
        prices: { US: '4.99', GB: '1.77' },
        territory: 'worldwide',
        royaltyPlan: '70_PERCENT',
        kdpSelect: true,
      }),
      requested,
    ),
    true,
  )

  for (const field of ['listPriceUsd', 'territory', 'royaltyPlan', 'kdpSelect']) {
    const persisted = {
      listPriceUsd: '4.99',
      prices: { US: '4.99', GB: '1.77' },
      territory: 'worldwide',
      royaltyPlan: '70_PERCENT',
      kdpSelect: true,
    }
    persisted[field] = field === 'kdpSelect' ? false : 'not-saved'
    assert.equal(
      pricingApplied(book(persisted), requested),
      false,
      `must reject a persisted mismatch for ${field}`,
    )
  }

  assert.equal(
    pricingApplied(
      book({
        listPriceUsd: '4.99',
        prices: { US: '4.99', GB: '1.50' },
        territory: 'worldwide',
        royaltyPlan: '70_PERCENT',
        kdpSelect: true,
      }),
      requested,
    ),
    false,
    'must reject an unsaved price in any requested marketplace',
  )
})

test('KDP pricing verification prefers exact storefront values and matches legacy UK aliases', () => {
  assert.equal(
    pricingApplied(
      book({ prices: { USD: '4.99', US: '3.99' } }),
      { prices: { US: '4.99' } },
    ),
    false,
  )
  assert.equal(
    pricingApplied(
      book({ prices: { UK: '1.77' } }),
      { prices: { GBP: '1.77' } },
    ),
    true,
  )
})

function guardedPage({ liveAsin = 'B012345678', ukPrice = '4.99', changeOtherPrice = false } = {}) {
  const intent = { titleId: 'A123456789012', asin: 'B012345678', previousMinor: 499, targetMinor: 647 }
  const signedIn = { asin: liveAsin, royaltyPlan: '70_PERCENT', fileSizeKb: '400',
    prices: { UK: ukPrice, US: '7.99', DE: '6.49', AU: '9.99', BR: '29.99', CA: '9.99', ES: '6.49',
      FR: '6.49', IN: '499', IT: '6.49', JP: '1000', MX: '129.00', NL: '6.49' } }
  let url, clicks = 0, fills = 0
  const page = { url: () => url, waitForFunction: async () => {}, waitForTimeout: async () => {}, evaluate: async () => structuredClone(signedIn),
    context: () => ({ newPage: async () => ({ close: async () => {} }) }) }
  const deps = {
    usePage: fn => fn(page),
    navigate: async (_, dest) => { url = dest; return { ok: () => true } },
    fill: async (_, format, changes) => {
      fills++
      assert.equal(format, 'kindle')
      assert.deepEqual(changes, { prices: { GBP: '6.47' } })
      signedIn.prices.UK = changes.prices.GBP
      if (changeOtherPrice) signedIn.prices.DE = '6.89'
      return { filled: ['prices'], skipped: [] }
    },
    prepareSubmit: async () => async () => { clicks++ },
    pageErrors: async () => [],
  }
  return { intent, deps, clicks: () => clicks, fills: () => fills }
}

test('guarded royalty submission touches only the verified UK price then clicks Publish once', async () => {
  const p = guardedPage()
  const r = await publishGuardedUkKindlePrice(p.intent, p.deps)
  assert.equal(r.published, true)
  assert.equal(p.clicks(), 1)
  assert.equal(p.fills(), 1)
})

test('guarded royalty preflight refuses a changed ASIN or stale current price before editing', async () => {
  for (const bad of [{ liveAsin: 'B099999999' }, { ukPrice: '5.99' }]) {
    const p = guardedPage(bad)
    await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps), KdpGuardedPricePreflightError)
    assert.equal(p.fills(), 0)
    assert.equal(p.clicks(), 0)
  }
})

test('pricing without a form ASIN requires a fresh Bookshelf binding and checks the form twice', async () => {
  const p = guardedPage({ liveAsin: '' })
  p.intent.title = 'Exact signed-in title'
  const checks = []
  p.deps.verifyBookshelf = async (_, titleId, asin) => {
    assert.equal(titleId, p.intent.titleId)
    assert.equal(asin, p.intent.asin)
    checks.push('Bookshelf')
  }
  p.deps.verifyForm = async (_, titleId, title) => {
    assert.equal(titleId, p.intent.titleId)
    assert.equal(title, p.intent.title)
    checks.push('form')
  }
  assert.equal((await publishGuardedUkKindlePrice(p.intent, p.deps)).published, true)
  assert.deepEqual(checks, ['form', 'Bookshelf', 'form'])
  assert.equal(p.clicks(), 1)
})

test('pricing without a form ASIN refuses missing or conflicting fresh identity evidence', async () => {
  for (const failing of ['verifyForm', 'verifyBookshelf']) {
    const p = guardedPage({ liveAsin: '' })
    p.intent.title = 'Exact signed-in title'
    p.deps.verifyForm = async () => {}
    p.deps.verifyBookshelf = async () => {}
    p.deps[failing] = async () => { throw new Error('identity conflict') }
    await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps), KdpGuardedPricePreflightError)
    assert.equal(p.fills(), 0)
    assert.equal(p.clicks(), 0)
  }
})

test('guarded pricing blocks an auto-recomputed foreign marketplace price', async () => {
  const p = guardedPage({ changeOtherPrice: true })
  await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps), /outside the intended marketplace/)
  assert.equal(p.fills(), 1)
  assert.equal(p.clicks(), 0)
})

test('guarded price preflight preserves stable reason codes and never writes on identity or timeout failure', async () => {
  const wrongAsin = guardedPage({ liveAsin: 'B099999999' })
  await assert.rejects(publishGuardedUkKindlePrice(wrongAsin.intent, wrongAsin.deps), error => {
    assert.equal(error.code, 'pricing_form_asin_unverified')
    assert.doesNotMatch(error.message, /private/)
    return true
  })
  assert.equal(wrongAsin.fills(), 0)
  assert.equal(wrongAsin.clicks(), 0)

  const staleBasis = guardedPage({ ukPrice: '5.99' })
  await assert.rejects(publishGuardedUkKindlePrice(staleBasis.intent, staleBasis.deps),
    error => error.code === 'pricing_basis_changed')
  assert.equal(staleBasis.fills(), 0)
  assert.equal(staleBasis.clicks(), 0)

  const timedOut = guardedPage()
  const originalUsePage = timedOut.deps.usePage
  timedOut.deps.usePage = fn => originalUsePage(page => {
    page.waitForFunction = async () => { const error = new Error('private browser detail'); error.name = 'TimeoutError'; throw error }
    return fn(page)
  })
  await assert.rejects(publishGuardedUkKindlePrice(timedOut.intent, timedOut.deps), error => {
    assert.equal(error.code, 'pricing_preflight_timeout')
    assert.doesNotMatch(error.message, /private browser detail/)
    return true
  })
  assert.equal(timedOut.fills(), 0)
  assert.equal(timedOut.clicks(), 0)
})

test('the only submission click is never retried after an ambiguous result', async () => {
  const p = guardedPage()
  let clicks = 0
  p.deps.prepareSubmit = async () => async () => { clicks++; throw new Error('response lost during submit') }
  await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps),
    error => error.code === 'pricing_submission_uncertain' && !error.message.includes('response lost'))
  assert.equal(clicks, 1)
})


test('auth retry wrapper cannot replay a price submission after an error from Publish or acknowledgement', async () => {
  for (const stage of ['click', 'ack', 'signin', 'teardown', 'retry-any']) {
    const p = guardedPage()
    const use = p.deps.usePage
    let submits = 0
    let replays = 0
    const authError = () => Object.assign(new Error('private provider auth context'), { name: 'KdpAuthError' })
    p.deps.prepareSubmit = async page => async () => {
      submits++
      if (stage === 'click' || stage === 'retry-any') throw authError()
      if (stage === 'signin') page.url = () => 'https://www.amazon.com/ap/signin'
    }
    if (stage === 'ack') p.deps.pageErrors = async () => { throw authError() }
    p.deps.usePage = fn => use(async page => {
      try {
        const result = await fn(page)
        if (stage === 'teardown') throw new KdpGuardedPricePreflightError('context cleanup', 'preflight')
        return result
      } catch (error) {
        // Same retry criterion as withKdpBrowserContextOnce. Even a broader
        // caller retry must not be able to enter the callback after Publish.
        if (error.name !== 'KdpAuthError' && stage !== 'retry-any') throw error
        replays++
        return fn(page)
      }
    })
    await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps), error => {
      assert.equal(error.code, 'pricing_submission_uncertain')
      assert.notEqual(error.name, 'KdpAuthError')
      assert.equal(error instanceof KdpGuardedPricePreflightError, false)
      assert.doesNotMatch(error.message, /private|cleanup/)
      return true
    })
    assert.equal(replays, stage === 'retry-any' ? 1 : 0)
    assert.equal(submits, 1)
    assert.equal(p.fills(), 1)
  }
})

test('guarded primary pricing fills and blurs exactly one editable UK Kindle input', async () => {
  const p = guardedPage()
  const stubFill = p.deps.fill
  delete p.deps.fill
  const originalUsePage = p.deps.usePage
  const actions = []
  p.deps.usePage = fn => originalUsePage(page => {
    page.locator = selector => {
      assert.equal(selector, 'input[name="data[digital][channels][amazon][UK][price_vat_inclusive]"]')
      return {
        count: async () => 1, isVisible: async () => true, isEditable: async () => true,
        fill: async (value, options) => {
          assert.equal(options.timeout, 6_000)
          actions.push('fill')
          await stubFill(page, 'kindle', { prices: { GBP: value } })
        },
        blur: async () => { actions.push('blur') },
      }
    }
    return fn(page)
  })
  assert.equal((await publishGuardedUkKindlePrice(p.intent, p.deps)).published, true)
  assert.deepEqual(actions, ['fill', 'blur'])
  assert.equal(p.clicks(), 1)
})

test('guarded pricing refuses ambiguous, hidden or readonly exact UK input', async () => {
  for (const [count, visible, editable] of [[2, true, true], [1, false, true], [1, true, false]]) {
    const p = guardedPage()
    delete p.deps.fill
    const originalUsePage = p.deps.usePage
    p.deps.usePage = fn => originalUsePage(page => {
      page.locator = () => ({
        count: async () => count, isVisible: async () => visible, isEditable: async () => editable,
        fill: async () => { assert.fail('must not fill') },
      })
      return fn(page)
    })
    await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps),
      error => error.code === 'pricing_field_fill_failed')
    assert.equal(p.clicks(), 0)
  }
})

function priceReadback(p, transform) {
  const originalUsePage = p.deps.usePage
  p.deps.usePage = fn => originalUsePage(page => {
    const originalEvaluate = page.evaluate
    page.evaluate = async () => transform(await originalEvaluate(), p.fills())
    return fn(page)
  })
}

test('price formatting change alone is not a foreign marketplace price change', async () => {
  const p = guardedPage()
  priceReadback(p, (pricing, changed) => {
    pricing.prices.DE = changed ? ' 6,49 ' : '6.49'
    pricing.prices.JP = changed ? '150.00' : '150'
    return pricing
  })
  assert.equal((await publishGuardedUkKindlePrice(p.intent, p.deps)).published, true)
  assert.equal(p.clicks(), 1)
})

test('price guard reports redacted drift, including changed rights', async () => {
  const p = guardedPage({ changeOtherPrice: true })
  priceReadback(p, (pricing, changed) => {
    pricing.territory = changed ? 'individual' : 'worldwide'
    return pricing
  })
  await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps), error => {
    assert.equal(error.code, 'pricing_other_marketplace_changed')
    assert.deepEqual(error.fieldDrift, { marketFields: ['DE'], nonPriceFields: ['territory'] })
    return true
  })
  assert.equal(p.clicks(), 0)
})


test('price guard waits for a complete settled baseline before entering the target', async () => {
  const p = guardedPage()
  let beforeReads = 0, afterReads = 0
  priceReadback(p, (pricing, changed) => {
    if (!changed) {
      beforeReads++
      if (beforeReads === 1) delete pricing.prices.DE
      if (beforeReads === 2) pricing.prices.DE = '6.00'
    } else {
      afterReads++
      if (afterReads === 1) pricing.prices.DE = '6.00'
    }
    return pricing
  })
  assert.equal((await publishGuardedUkKindlePrice(p.intent, p.deps)).published, true)
  assert.ok(beforeReads >= 5)
  assert.ok(afterReads >= 4)
  assert.equal(p.fills(), 1)
  assert.equal(p.clicks(), 1)
})

test('incomplete or repeatedly recalculated storefront prices never reach Publish', async () => {
  for (const stage of ['before', 'after']) {
    for (const issue of ['incomplete', 'unstable']) {
      const p = guardedPage()
      let reads = 0
      priceReadback(p, (pricing, changed) => {
        if ((stage === 'after') === Boolean(changed)) {
          if (issue === 'incomplete') delete pricing.prices.US
          else pricing.prices.DE = ++reads % 2 ? '6.00' : '6.49'
        }
        return pricing
      })
      await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps),
        error => error.code === 'pricing_storefront_snapshot_' + issue)
      assert.equal(p.fills(), stage === 'after' ? 1 : 0)
      assert.equal(p.clicks(), 0)
    }
  }
})

test('the stable baseline requires the USD alias and whole-yen amount to agree with canonical prices', async () => {
  for (const prices of [{ USD: '7.98' }, { JP: '1000.25' }]) {
    const p = guardedPage()
    priceReadback(p, pricing => { Object.assign(pricing.prices, prices); return pricing })
    await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps),
      error => error.code === 'pricing_storefront_snapshot_incomplete')
    assert.equal(p.fills(), 0)
    assert.equal(p.clicks(), 0)
  }
})

test('price guard rejects a conflicting UK alias before any edit', async () => {
  const p = guardedPage()
  priceReadback(p, pricing => { pricing.prices.GBP = '0.99'; return pricing })
  await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps), error => error.code === 'pricing_basis_changed')
  assert.equal(p.fills(), 0)
  assert.equal(p.clicks(), 0)
})

function publishButtonFixture(p, { count = 1, visible = true, enabled = true, trialError = null } = {}) {
  const actions = []
  delete p.deps.prepareSubmit
  const originalUsePage = p.deps.usePage
  p.deps.usePage = fn => originalUsePage(page => {
    page.getByRole = (role, { name }) => {
      assert.equal(role, 'button')
      assert.equal(name.test('Publish Your Kindle eBook'), true)
      for (const unrelated of ['Publish', 'Save and Publish', 'Publish Your Paperback Book']) {
        assert.equal(name.test(unrelated), false)
      }
      return {
        count: async () => count, isVisible: async () => visible, isEnabled: async () => enabled,
        click: async options => {
          assert.equal(Object.hasOwn(options, 'force'), false)
          actions.push(options)
          if (options.trial && trialError) throw trialError
        },
      }
    }
    return fn(page)
  })
  return actions
}

test('guarded pricing uses one normal click on the exact Kindle publish action', async () => {
  const p = guardedPage()
  const actions = publishButtonFixture(p)
  assert.equal((await publishGuardedUkKindlePrice(p.intent, p.deps)).published, true)
  assert.deepEqual(actions, [{ trial: true, timeout: 6_000 }, { timeout: 15_000 }])
})

test('guarded pricing refuses unavailable, generic or blocked publication actions without attempting a click', async () => {
  for (const bad of [{ count: 0 }, { count: 2 }, { visible: false }, { enabled: false }]) {
    const p = guardedPage()
    const actions = publishButtonFixture(p, bad)
    await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps),
      error => error.code === 'pricing_publish_action_unavailable')
    assert.deepEqual(actions, [])
  }

  const p = guardedPage()
  const trialError = Object.assign(new Error('modal covers the action'), { name: 'TimeoutError' })
  const actions = publishButtonFixture(p, { trialError })
  await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps),
    error => error.code === 'pricing_preflight_timeout')
  assert.deepEqual(actions, [{ trial: true, timeout: 6_000 }])
})

test('drift probe observes exact storefronts without treating control state as automatic conversion', async () => {
  const p = guardedPage({ changeOtherPrice: true })
  const control = (market, flags = {}) => ({
    name: `data[digital][channels][amazon][${market}][price_vat_inclusive]`,
    type: flags.hidden ? 'hidden' : 'text',
    value: 'must never be retained',
    getClientRects: () => flags.hidden ? [] : [{}],
    matches: selector => { assert.equal(selector, ':disabled'); return flags.disabled === true },
    readOnly: flags.readOnly === true,
  })
  const originalUsePage = p.deps.usePage
  p.deps.usePage = fn => originalUsePage(page => {
    const originalEvaluate = page.evaluate
    page.evaluate = async script => {
      if (typeof script !== 'function') return originalEvaluate(script)
      const rows = [control('DE', { disabled: true }), control('US'), control('UK'), control('UK', { hidden: true }),
        { ...control('FR'), name: 'other-input-name' }]
      return vm.runInNewContext(`(${script})()`, {
        document: { querySelectorAll: () => rows },
        getComputedStyle: () => ({ visibility: 'visible' }),
      })
    }
    return fn(page)
  })
  await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps), error => {
    assert.equal(error.code, 'pricing_other_marketplace_changed')
    assert.deepEqual(JSON.parse(JSON.stringify(error.storefrontPriceProbe)), [
      { marketplace: 'DE', count: 1, visible: true, editable: false, disabled: true, providerPricingMode: 'unverified',
        beforeMinor: 649, afterMinor: 689 },
      { marketplace: 'UK', count: 2, visible: true, editable: false, disabled: false, providerPricingMode: 'unverified',
        beforeMinor: 499, afterMinor: 647 },
      { marketplace: 'US', count: 1, visible: true, editable: true, disabled: false, providerPricingMode: 'unverified',
        beforeMinor: 799, afterMinor: 799 },
    ])
    assert.doesNotMatch(JSON.stringify(error.storefrontPriceProbe), /must never be retained|other-input-name/)
    return true
  })
  assert.equal(p.clicks(), 0)
})

test('unavailable drift probe cannot mask the guarded price failure', async () => {
  const p = guardedPage({ changeOtherPrice: true })
  const originalUsePage = p.deps.usePage
  p.deps.usePage = fn => originalUsePage(page => {
    const originalEvaluate = page.evaluate
    page.evaluate = async script => {
      if (typeof script === 'function') throw new Error('diagnostic unavailable')
      return originalEvaluate(script)
    }
    return fn(page)
  })
  await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps),
    error => error.code === 'pricing_other_marketplace_changed' && error.storefrontPriceProbe === undefined)
  assert.equal(p.clicks(), 0)
})


test('only explicit UK-primary conversion linkage in both price inspections permits foreign drift', async () => {
  for (const scenario of ['linked', 'unknown-before', 'unknown-after', 'out-of-band', 'non-price-drift', 'conflicting-primary']) {
    const p = guardedPage({ changeOtherPrice: true })
    const use = p.deps.usePage
    p.deps.usePage = fn => use(page => {
      const evaluate = page.evaluate
      page.evaluate = async script => {
        const filled = p.fills() > 0
        if (typeof script !== 'function') {
          const result = await evaluate(script)
          if (filled && scenario === 'out-of-band') result.prices.DE = '99.99'
          if (filled && scenario === 'non-price-drift') result.territory = 'individual'
          return result
        }
        const controls = [
          { marketplace: 'UK', count: 1, visible: true, editable: true, disabled: false, providerPricingMode: 'primary' },
          { marketplace: 'DE', count: 1, visible: true, editable: true, disabled: false,
            providerPricingMode: scenario === 'unknown-before' && !filled || scenario === 'unknown-after' && filled ? 'unverified' : 'linked_uk' },
        ]
        if (scenario === 'conflicting-primary') controls.push({
          marketplace: 'US', count: 1, visible: true, editable: true, disabled: false, providerPricingMode: 'primary',
        })
        return controls
      }
      return fn(page)
    })
    let durable = false
    p.intent.recordLinkedConversions = async rows => { assert.equal(rows[0].marketplace, 'DE'); assert.equal(p.clicks(), 0); durable = true }
    if (scenario === 'linked') {
      const result = await publishGuardedUkKindlePrice(p.intent, p.deps)
      assert.equal(result.published, true)
      assert.equal(result.linkedConversions[0].marketplace, 'DE')
      assert.equal(result.linkedConversions[0].afterMinor, 689)
      assert.equal(durable, true)
      assert.equal(p.clicks(), 1)
    } else {
      await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps), error => error.code === 'pricing_other_marketplace_changed')
      assert.equal(p.clicks(), 0)
    }
  }
})

test('visible exact mode labels in a unique semantic row permit only documented UK conversion', async () => {
  for (const mode of ['confirmed', 'hidden', 'duplicate', 'cross-row', 'other-primary']) {
    const p = guardedPage({ changeOtherPrice: true })
    const control = (market, label) => {
      const hidden = market === 'DE' && mode === 'hidden'
      const exactLabel = { innerText: label, getClientRects: () => hidden ? [] : [{}], contains: () => false }
      const nodes = market === 'DE' && mode === 'duplicate' ? [exactLabel, { ...exactLabel }] : [exactLabel]
      const field = {
        name: `data[digital][channels][amazon][${market}][price_vat_inclusive]`,
        type: 'text', getClientRects: () => [{}], matches: () => false, readOnly: false,
        closest: selector => {
          assert.equal(selector, 'tr,[role="row"]')
          return {
            // Inline label text is joined to surrounding currency text, not on a separate line.
            innerText: hidden ? 'EUR' : 'Currency ' + label,
            querySelectorAll: selector => selector === '*' ? nodes
              : market === 'DE' && mode === 'cross-row' ? [field, {}] : [field],
          }
        },
      }
      return field
    }
    const use = p.deps.usePage
    p.deps.usePage = fn => use(page => {
      const evaluate = page.evaluate
      page.evaluate = async script => {
        if (typeof script !== 'function') return evaluate(script)
        const controls = [
          control('UK', 'All marketplaces are based on this price.'),
          control('DE', mode === 'other-primary' ? 'Based on Amazon.com' : 'Based on Amazon.co.uk'),
        ]
        return vm.runInNewContext(`(${script})()`, {
          document: { querySelectorAll: () => controls },
          getComputedStyle: () => ({ visibility: 'visible' }),
        })
      }
      return fn(page)
    })
    let durable = false
    p.intent.recordLinkedConversions = async rows => {
      assert.equal(rows[0].marketplace, 'DE')
      assert.equal(rows[0].providerPricingMode, 'linked_uk')
      assert.equal(p.clicks(), 0)
      durable = true
    }
    if (mode === 'confirmed') {
      assert.equal((await publishGuardedUkKindlePrice(p.intent, p.deps)).published, true)
      assert.equal(durable, true)
      assert.equal(p.clicks(), 1)
    } else {
      await assert.rejects(publishGuardedUkKindlePrice(p.intent, p.deps),
        error => error.code === 'pricing_other_marketplace_changed')
      assert.equal(durable, false)
      assert.equal(p.clicks(), 0)
    }
  }
})

function dualFixture({ homeMarketplace = 'Amazon.com', linked = true, foreignDrift = false, lostResponse = false } = {}) {
  const intent = { titleId: 'A123456789012', asin: 'B012345678', previousMinor: 499, targetMinor: 647, homeMarketplace }
  const events = []
  const baseline = { asin: intent.asin, royaltyPlan: '70_PERCENT', fileSizeKb: '400',
    prices: { UK: '4.99', US: '5.99', USD: '5.99', DE: '6.49', AU: '9.99', BR: '29.99', CA: '9.99',
      ES: '6.49', FR: '6.49', IN: '499', IT: '6.49', JP: '1000', MX: '129.00', NL: '6.49' } }
  const controls = [
    { marketplace: 'US', count: 1, visible: true, editable: true, disabled: false, providerPricingMode: linked ? 'primary' : 'unverified' },
    { marketplace: 'UK', count: 1, visible: true, editable: true, disabled: false, providerPricingMode: linked ? 'linked_us' : 'unverified' },
    { marketplace: 'DE', count: 1, visible: true, editable: true, disabled: false, providerPricingMode: 'unverified' },
  ]
  let state, url
  const page = { url: () => url, waitForFunction: async () => {}, waitForTimeout: async () => {},
    evaluate: async script => structuredClone(typeof script === 'function' ? controls : state) }
  intent.recordLinkedConversions = async rows => {
    assert.equal(events.includes('publish'), false)
    events.push('durable')
    assert.equal(rows.find(row => row.marketplace === 'US')?.afterMinor, Math.round(Number(state.prices.US) * 100))
  }
  const deps = { usePage: fn => fn(page), navigate: async (_, dest) => {
    events.push('navigate'); state = structuredClone(baseline); url = dest; return { ok: () => true }
  }, fill: async (_, format, changes) => {
    const currency = Object.keys(changes.prices)[0]
    events.push(currency)
    if (currency === 'USD') {
      state.prices.US = state.prices.USD = changes.prices.USD
      state.prices.UK = (Math.round(Number(changes.prices.USD) * 100 * 499 / 599) / 100).toFixed(2)
      if (foreignDrift) state.prices.DE = '7.99'
    } else state.prices.UK = changes.prices.GBP
    return { filled: ['prices'], skipped: [] }
  }, prepareSubmit: async () => async () => {
    events.push('publish')
    if (lostResponse) throw new Error('lost response')
  }, pageErrors: async () => [] }
  return { intent, deps, events }
}

test('US-primary route verifies converted UK floor and records exact USD before one publish', async () => {
  const f = dualFixture()
  const result = await publishGuardedMarketplaceKindlePrice(f.intent, f.deps)
  assert.equal(result.published, true)
  assert.deepEqual(f.events, ['navigate', 'USD', 'durable', 'publish'])
  assert.equal(result.linkedConversions[0].marketplace, 'US')
})

test('unverified US linkage falls back to a fresh GBP route without USD edits', async () => {
  const f = dualFixture({ linked: false })
  assert.equal((await publishGuardedMarketplaceKindlePrice(f.intent, f.deps)).published, true)
  assert.deepEqual(f.events, ['navigate', 'navigate', 'GBP', 'publish'])
})

test('UK-first hint falls back to US only after explicit linked UK detection', async () => {
  const f = dualFixture({ homeMarketplace: 'Amazon.co.uk' })
  assert.equal((await publishGuardedMarketplaceKindlePrice(f.intent, f.deps)).published, true)
  assert.deepEqual(f.events, ['navigate', 'navigate', 'USD', 'durable', 'publish'])
})

test('US preview refuses unverified foreign drift and never overrides explicitly linked UK', async () => {
  const f = dualFixture({ foreignDrift: true })
  await assert.rejects(publishGuardedMarketplaceKindlePrice(f.intent, f.deps), KdpGuardedPricePreflightError)
  assert.deepEqual(f.events, ['navigate', 'USD', 'navigate'])
})

test('ambiguous US publication never falls back or submits twice', async () => {
  const f = dualFixture({ lostResponse: true })
  await assert.rejects(publishGuardedMarketplaceKindlePrice(f.intent, f.deps),
    error => error.code === 'pricing_submission_uncertain')
  assert.deepEqual(f.events, ['navigate', 'USD', 'durable', 'publish'])
})

test('US primary and UK linked labels are recognised from exact visible provider DOM rows', async () => {
  const f = dualFixture()
  const originalUsePage = f.deps.usePage
  f.deps.usePage = fn => originalUsePage(page => {
    const evaluate = page.evaluate
    page.evaluate = async script => {
      if (typeof script !== 'function') return evaluate(script)
      const control = (market, label) => {
        const node = { innerText: label, getClientRects: () => [{}], contains: () => false }
        const field = { name: `data[digital][channels][amazon][${market}][price_vat_inclusive]`,
          type: 'text', getClientRects: () => [{}], matches: () => false, readOnly: false,
          closest: () => ({ innerText: 'Currency ' + label,
            querySelectorAll: selector => selector === '*' ? [node] : [field] }) }
        return field
      }
      const controls = [
        control('US', 'All marketplaces are based on this price.'),
        control('UK', 'Based on Amazon.com'),
      ]
      return vm.runInNewContext(`(${script})()`, {
        document: { querySelectorAll: () => controls },
        getComputedStyle: () => ({ visibility: 'visible' }),
      })
    }
    return fn(page)
  })
  assert.equal((await publishGuardedMarketplaceKindlePrice(f.intent, f.deps)).published, true)
  assert.deepEqual(f.events, ['navigate', 'USD', 'durable', 'publish'])
})

test('alternate route refuses a changed persisted baseline even if the UK price is unchanged', async () => {
  const f = dualFixture({ linked: false })
  const originalUsePage = f.deps.usePage
  f.deps.usePage = fn => originalUsePage(page => {
    const evaluate = page.evaluate
    page.evaluate = async script => {
      const result = await evaluate(script)
      if (typeof script !== 'function' && f.events.filter(x => x === 'navigate').length === 2) result.prices.DE = '7.49'
      return result
    }
    return fn(page)
  })
  await assert.rejects(publishGuardedMarketplaceKindlePrice(f.intent, f.deps), error => error.code === 'pricing_basis_changed')
  assert.deepEqual(f.events, ['navigate', 'navigate'])
})
