import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  scanCompleteBookshelf, verifiedRefAsin, assertBookshelfCoverage, normalizeRefs,
  collectBookshelfRefsViaBrowser, requireExactBookshelfRef, selectAllBookshelfTitles
} from '../services/kdp/engine/kdpMetadata.ts';

const source = fs.readFileSync(new URL('../services/kdp/engine/browser/scanBookshelf.js', import.meta.url), 'utf8');
const edit = (id, format = 'kindle') => `/action/dualbookshelf.editkindledetails/en_US/title-setup/${format}/${id}/details`;
const retail = (asin) => `/amazon-dp-action/uk/dualbookshelf.marketplacelink/${asin}`;
function fixtureDocument(rowLinks, labels = []) {
  const rows = rowLinks.map((hrefs, index) => {
    const row = { id: 'GROUPROW123', innerText: labels[index], querySelectorAll: () => links };
    const links = hrefs.map((href) => ({ getAttribute: () => href, closest: () => row }));
    return { row, links };
  });
  const document = { querySelectorAll: (selector) => selector === 'a[href]' ? rows.flatMap((r) => r.links) : rows.map((r) => r.row) };
  return document;
}
function scan(rowLinks, labels) {
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(${source})()`, { document: fixtureDocument(rowLinks, labels) })));
}

test('bookshelf retains the actual edit ID and its explicitly linked retail ASIN, never a grouping row ID', () => {
  const result = scan([[edit('A31ZRJGLFAETHB'), edit('A31ZRJGLFAETHB'), retail('B0DMYF3YH3')]]);
  assert.deepEqual(result.refs, [{ titleId: 'A31ZRJGLFAETHB', format: 'kindle', asin: 'B0DMYF3YH3' }]);
  assert.deepEqual(result.titleIds, ['A31ZRJGLFAETHB']);
});

test('ambiguous editions, conflicting retail links and external links cannot supply an ASIN', () => {
  for (const links of [
    [edit('A31ZRJGLFAETHB'), edit('A25YKUAYB2XJF', 'paperback'), retail('B0DMYF3YH3')],
    [edit('A31ZRJGLFAETHB'), retail('B0DMYF3YH3'), retail('B0DQHSD858')],
    [edit('A31ZRJGLFAETHB'), 'https://example.org/dp/B0DMYF3YH3'],
  ]) assert.equal(scan([links]).refs[0].asin, undefined);
  assert.deepEqual(scan([[]]).refs, []);
  assert.equal(scan([[edit('A31ZRJGLFAETHB'), retail('B0DMYF3YH3')],
    [edit('A31ZRJGLFAETHB'), retail('B0DQHSD858')]]).refs[0].asin, undefined);
});

test('only exact existing-update text on the same unique Kindle row is a submission observation', () => {
  const links = [edit('A31ZRJGLFAETHB'), retail('B0DMYF3YH3')];
  assert.equal(scan([links], ['Live – Updates in review']).refs[0].bookshelfUpdateStatus, 'live - updates in review');
  for (const label of ['Live - with unpublished changes', 'In Review', 'Live - Updates in review - draft', 'Live']) {
    assert.equal(scan([links], [label]).refs[0].bookshelfUpdateStatus, undefined);
  }
  const mixed = scan([[...links, edit('A25YKUAYB2XJF', 'paperback')]], ['Live - Updates publishing']);
  assert.equal(mixed.refs[0].bookshelfUpdateStatus, undefined);
});

test('normalisation retains verified associations and clears cross-page conflicts', () => {
  const base = { titleId: 'A31ZRJGLFAETHB', format: 'kindle' };
  assert.equal(normalizeRefs([{ ...base, asin: 'B0DMYF3YH3' }])[0].asin, 'B0DMYF3YH3');
  const conflicted = normalizeRefs([{ ...base, asin: 'B0DMYF3YH3' }, { ...base, asin: 'B0DQHSD858' }]);
  assert.equal(conflicted[0].asin, undefined);
  assert.equal(normalizeRefs([...conflicted, { ...base, asin: 'B0DQHSD858' }])[0].asin, undefined);
});

function paginatedPage(size) {
  const page = { index: 0, url: () => 'https://kdp.amazon.com/en_US/bookshelf',
    locator: () => ({ first: () => ({ count: async () => page.index < size - 1 ? 1 : 0, click: async () => { page.index++; } }) }),
    waitForFunction: async (expression) => {
      const documentAt = (index) => fixtureDocument([[edit(`A1234567890${index}`), retail(`B01234567${index}`)]]);
      assert.equal(vm.runInNewContext(expression, { document: documentAt(page.index - 1) }), false);
      assert.equal(vm.runInNewContext(expression, { document: documentAt(page.index) }), true);
    }, waitForLoadState: async () => {},
  };
  return page;
}
const pageScan = (index) => ({ bookshelfRows: 1, titleIds: [`A1234567890${index}`],
  refs: [{ titleId: `A1234567890${index}`, format: 'kindle', asin: `B01234567${index}` }] });

test('bookshelf follows next controls beyond the initial page-number range', async () => {
  const result = await collectBookshelfRefsViaBrowser(paginatedPage(9), {
    scanPage: async (p) => pageScan(p.index), navigate: async () => {}, throttle: async () => {},
  });
  assert.equal(result.pagesScanned, 9);
  assert.equal(result.refs.length, 9);
  assert.equal(result.refs[8].asin, 'B012345678');
});

test('a stuck bookshelf page fails rather than replacing the cache with a partial scan', async () => {
  await assert.rejects(collectBookshelfRefsViaBrowser(paginatedPage(2), {
    scanPage: async () => pageScan(0), navigate: async () => {}, throttle: async () => {},
  }), /pagination did not advance/);
});

test('single-title refresh searches later pages before rejecting an exact setup ID', async () => {
  const partial = { ...pageScan(0), pagesScanned: 1 };
  const later = { ...pageScan(8), pagesScanned: 9 };
  let calls = 0;
  const complete = async () => { calls++; return later; };
  const ref = await requireExactBookshelfRef('A12345678908', 'kindle', partial, complete);
  assert.equal(ref.asin, 'B012345678');
  assert.equal(calls, 1);
  await requireExactBookshelfRef('A12345678900', 'kindle', partial, complete);
  assert.equal(calls, 1);
  await assert.rejects(requireExactBookshelfRef('GROUPROW123', 'kindle', partial, complete), /no exact kindle record/);
});

test('known-title fast path only accepts an independently observed signed-in pricing ASIN', async () => {
  const { requireFreshPricingAsin } = await import('../services/kdp/engine/kdpMetadata.ts');
  assert.equal(requireFreshPricingAsin('B0DMYF3YH3', 'B0DMYF3YH3'), 'B0DMYF3YH3');
  assert.equal(requireFreshPricingAsin('b0dmyf3yh3', 'B0DMYF3YH3'), 'B0DMYF3YH3');
  assert.throws(() => requireFreshPricingAsin('', 'B0DMYF3YH3'), /independently confirm/);
  assert.throws(() => requireFreshPricingAsin('B0DQHSD858', 'B0DMYF3YH3'), /independently confirm/);
  assert.throws(() => requireFreshPricingAsin('not-an-asin', 'B0DMYF3YH3'), /independently confirm/);
});

test('a pricing form without an ASIN needs one fresh Kindle association and all exact setup paths', async () => {
  const { assertKindleBookshelfIdentity, requireKindlePricingFormIdentity, pricingFormIdentityFailureCode, setupPageUrl } = await import('../services/kdp/engine/kdpMetadata.ts');
  const ref = { titleId: 'A12345678900', format: 'kindle', asin: 'B0DMYF3YH3' };
  assert.doesNotThrow(() => assertKindleBookshelfIdentity([ref], ref.titleId, ref.asin));
  assert.throws(() => assertKindleBookshelfIdentity([ref, { ...ref, titleId: 'A12345678901' }], ref.titleId, ref.asin), /uniquely bind/);
  assert.throws(() => assertKindleBookshelfIdentity([{ ...ref, asinConflict: true }], ref.titleId, ref.asin), /uniquely bind/);
  const url = step => setupPageUrl('kindle', ref.titleId, step);
  const form = { title: 'Exact title', details: url('details'), content: url('content') };
  const page = { url: () => url('pricing'), evaluate: async () => form };
  await requireKindlePricingFormIdentity(page, ref.titleId, form.title);
  assert.equal(pricingFormIdentityFailureCode(form, ref.titleId, form.title, url('pricing')), null);
  assert.equal(pricingFormIdentityFailureCode({ ...form, title: '' }, ref.titleId, form.title, url('pricing')),
    'pricing_identity_visible_title_missing');
  assert.equal(pricingFormIdentityFailureCode({ ...form, title: 'Different title' }, ref.titleId, form.title, url('pricing')),
    'pricing_identity_visible_title_mismatch');
  assert.equal(pricingFormIdentityFailureCode(form, ref.titleId, form.title, url('details')),
    'pricing_identity_pricing_route_mismatch');
  assert.equal(pricingFormIdentityFailureCode({ ...form, details: url('content') }, ref.titleId, form.title, url('pricing')),
    'pricing_identity_details_link_mismatch');
  assert.equal(pricingFormIdentityFailureCode({ ...form, content: url('pricing') }, ref.titleId, form.title, url('pricing')),
    'pricing_identity_content_link_mismatch');
  form.content = 'https://example.test' + new URL(form.content).pathname;
  await assert.rejects(requireKindlePricingFormIdentity(page, ref.titleId, form.title), /exact setup identity/);
  await assert.rejects(requireKindlePricingFormIdentity(page, ref.titleId, form.title),
    { code: 'pricing_identity_content_link_mismatch' });
});

test('overlapping full metadata consumers share one scan and a later caller can retry its failure', async () => {
  const { syncAllBookMetadata } = await import('../services/kdp/engine/kdpMetadata.ts');
  let scans = 0;
  let failScan;
  const start = () => {
    scans++;
    return new Promise((_resolve, reject) => { failScan = reject; });
  };
  const first = syncAllBookMetadata(start);
  assert.equal(syncAllBookMetadata(start), first);
  assert.equal(scans, 1);
  failScan(new Error('temporary provider failure'));
  await assert.rejects(first, /temporary provider failure/);

  const recovered = { books: [], stats: { complete: true } };
  assert.equal(await syncAllBookMetadata(async () => { scans++; return recovered; }), recovered);
  assert.equal(scans, 2);
});

test('Bookshelf follows a verified same-origin next-page URL instead of a flaky click', async () => {
  const page = {
    index: 0,
    url: () => 'https://kdp.amazon.com/en_US/bookshelf?page=' + (page.index + 1),
    locator: () => ({ first: () => ({
      count: async () => page.index === 0 ? 1 : 0,
      getAttribute: async () => '/en_US/bookshelf?page=2',
      click: async () => { throw new Error('same-origin href must be used instead of click'); },
    }) }),
    waitForFunction: async () => {},
  };
  const navigated = [];
  const result = await collectBookshelfRefsViaBrowser(page, {
    scanPage: async p => pageScan(p.index),
    navigate: async (_, url) => {
      navigated.push(url);
      if (url.includes('page=2')) page.index = 1;
    },
    throttle: async () => {},
  });
  assert.equal(result.pagesScanned, 2);
  assert.equal(result.refs.length, 2);
  assert.deepEqual(navigated.filter(url => String(url).includes('page=2')),
    ['https://kdp.amazon.com/en_US/bookshelf?page=2']);
});

test('fragment pagination retries once only while the exact source page remains selected', async () => {
  let index = 0, selected = 1, clicks = 0;
  const page = {
    url: () => 'https://kdp.amazon.com/en_US/bookshelf',
    locator: (selector) => selector === '.a-pagination:visible' ? {
      locator: () => ({ count: async () => 1, textContent: async () => String(selected) }),
      getByRole: (_role, { name, exact }) => ({
        count: async () => exact && Number(name) === selected + 1 ? 1 : 0,
        getAttribute: async () => `#${name}`,
        click: async () => {
          clicks++;
          if (clicks === 2) { index++; selected++; }
        },
      }),
    } : { first: () => ({
      count: async () => index === 0 ? 1 : 0,
      getAttribute: async () => '#next',
      click: async () => assert.fail('generic Next must not be used for fragment pagination'),
    }) },
    waitForFunction: async () => {
      if (index === 0) throw Object.assign(new Error('rows unchanged'), { name: 'TimeoutError' });
    },
  };
  const result = await collectBookshelfRefsViaBrowser(page, {
    scanPage: async () => pageScan(index), navigate: async () => {}, throttle: async () => {},
  });
  assert.equal(result.pagesScanned, 2);
  assert.equal(result.refs.length, 2);
  assert.equal(clicks, 2);
});

test('Bookshelf timeout after a failed page transition reports a bounded identity error', async () => {
  let reloads = 0;
  const page = {
    index: 0, url: () => 'https://kdp.amazon.com/en_US/bookshelf',
    locator: () => ({ first: () => ({
      count: async () => 1,
      getAttribute: async () => 'javascript:void(0)',
      click: async () => {},
    }) }),
    waitForFunction: async () => { const e = new Error('Timeout 18000ms'); e.name = 'TimeoutError'; throw e; },
    reload: async () => { reloads++; },
  };
  await assert.rejects(
    collectBookshelfRefsViaBrowser(page, {
      scanPage: async p => pageScan(p.index),
      navigate: async () => {}, throttle: async () => {},
    }),
    { code: 'bookshelf_pagination_stalled', message: /Bookshelf pagination stalled after page 1/ },
  );
  assert.equal(reloads, 0, 'click-only pagination must not reset to an unverified first page');
});


test('browser rejects a superficially changed page which repeats any stable title/format', async () => {
  const page = paginatedPage(2);
  await assert.rejects(collectBookshelfRefsViaBrowser(page, {
    scanPage: async p => p.index ? { ...pageScan(1), refs: [...pageScan(0).refs, ...pageScan(1).refs] } : pageScan(0),
    navigate: async () => {}, throttle: async () => {},
  }), /repeated a title\/format/);
});

test('after a next URL is reached with stale rows, do not click Next and skip an unseen page', async () => {
  let url = 'https://kdp.amazon.com/en_US/bookshelf?page=1';
  let clicks = 0;
  const page = {
    url: () => url,
    locator: () => ({ first: () => ({
      count: async () => 1, getAttribute: async () => '/en_US/bookshelf?page=2', click: async () => { clicks++; },
    }) }),
    waitForFunction: async () => { throw new Error('rows incomplete'); }, reload: async () => {},
  };
  await assert.rejects(collectBookshelfRefsViaBrowser(page, {
    scanPage: async () => pageScan(0),
    navigate: async (_, next) => { url = String(next).includes('page=2') ? next : url; },
    throttle: async () => {},
  }), /pagination stalled/);
  assert.equal(clicks, 0);
});

test('a terminated browser scan cannot be complete below the signed-in catalogue count', () => {
  assert.throws(() => assertBookshelfCoverage(20, 40), /incomplete inventory/);
  assert.doesNotThrow(() => assertBookshelfCoverage(40, 40));
});


test('a timed-out direct next URL can recover on that verified URL without another click', async () => {
  let index = 0, clicks = 0, reloads = 0;
  let url = 'https://kdp.amazon.com/en_US/bookshelf?page=1';
  const page = {
    url: () => url,
    locator: () => ({ first: () => ({
      count: async () => index === 0 ? 1 : 0, getAttribute: async () => '/en_US/bookshelf?page=2', click: async () => { clicks++; },
    }) }),
    reload: async () => { assert.match(url, /page=2/); reloads++; index = 1; },
  };
  const result = await collectBookshelfRefsViaBrowser(page, {
    scanPage: async () => pageScan(index),
    navigate: async (_, next) => {
      if (!next.includes('page=2')) return;
      url = next;
      throw new Error('navigation timed out after URL committed');
    },
    throttle: async () => {},
  });
  assert.equal(result.pagesScanned, 2);
  assert.equal(reloads, 1);
  assert.equal(clicks, 0);
});

for (const movedLink of [false, true]) {
  test(movedLink ? 'Bookshelf never clicks a different next target after a stale navigation'
    : 'Bookshelf can recover a stale direct URL through the verified original page control', async () => {
    const initial = 'https://kdp.amazon.com/en_US/bookshelf'
    const later = initial + '?page=2'
    let url = initial, index = 0, restored = false, clicks = 0
    const page = {
      url: () => url,
      locator: () => ({ first: () => ({
        count: async () => index === 0 ? 1 : 0,
        getAttribute: async () => restored && movedLink ? '?page=3' : '?page=2',
        click: async () => {
          assert.equal(url, initial, 'must not click Next on the stale later URL')
          clicks++
          url = later
          index = 1
        },
      }) }),
      reload: async () => {},
      waitForFunction: async () => {
        if (index === 0) throw Object.assign(new Error('unchanged rows'), { name: 'TimeoutError' })
      },
    }
    const visit = []
    const run = collectBookshelfRefsViaBrowser(page, {
      scanPage: async () => pageScan(index),
      navigate: async (_, target) => {
        visit.push(target)
        restored = target === initial && visit.length > 1
        url = target
      },
      throttle: async () => {},
    })
    if (movedLink) {
      await assert.rejects(run, /pagination stalled after page 1/)
      assert.equal(clicks, 0)
    } else {
      const result = await run
      assert.equal(result.pagesScanned, 2)
      assert.equal(result.refs.length, 2)
      assert.equal(clicks, 1)
    }
    assert.deepEqual(visit, [initial, later, initial])
  })
}


test('Bookshelf waits for a delayed empty reload to hydrate at the verified next URL', async () => {
  const initial = 'https://kdp.amazon.com/en_US/bookshelf';
  const later = initial + '?page=2';
  let url = initial, index = 0, reloaded = false, clicks = 0;
  const page = {
    url: () => url,
    locator: () => ({ first: () => ({
      count: async () => index === 1 ? 0 : 1,
      getAttribute: async () => '?page=2',
      click: async () => { clicks++; },
    }) }),
    reload: async () => { reloaded = true; index = -1; },
    waitForFunction: async () => {
      assert.equal(reloaded, true);
      assert.equal(url, later);
      index = 1;
    },
  };
  const result = await collectBookshelfRefsViaBrowser(page, {
    scanPage: async () => index === -1 ? { bookshelfRows: 0, titleIds: [], refs: [] } : pageScan(index),
    navigate: async (_, target) => {
      url = target;
      if (target === later) throw Object.assign(new Error('navigation timeout'), { name: 'TimeoutError' });
    },
    throttle: async () => {},
  });
  assert.equal(result.pagesScanned, 2);
  assert.equal(result.refs.length, 2);
  assert.equal(clicks, 0);
});

for (const incorrectSelection of [false, true]) {
  test(incorrectSelection ? 'fragment pagination rejects changed rows under the wrong selected number'
    : 'Bookshelf navigates observed #next and numbered fragments without clicking generic Next', async () => {
    let index = 0;
    let selected = 1;
    const numberedClicks = [];
    const page = {
      url: () => 'https://kdp.amazon.com/en_US/bookshelf',
      locator: (selector) => selector === '.a-pagination:visible' ? {
        locator: () => ({ count: async () => 1, textContent: async () => String(selected) }),
        getByRole: (_role, { name, exact }) => ({
          count: async () => exact && Number(name) === index + 2 ? 1 : 0,
          getAttribute: async () => `#${name}`,
          click: async () => {
            numberedClicks.push(Number(name));
            index++;
            selected = incorrectSelection ? 4 : Number(name);
          },
        }),
      } : { first: () => ({
        count: async () => index < 3 ? 1 : 0,
        getAttribute: async () => '#next',
        click: async () => assert.fail('generic Next leaves the fragment-only page unchanged'),
      }) },
      waitForFunction: async () => {},
    };
    const result = collectBookshelfRefsViaBrowser(page, {
      scanPage: async () => pageScan(index), navigate: async () => {}, throttle: async () => {},
    });
    if (incorrectSelection) {
      await assert.rejects(result, { code: 'bookshelf_pagination_stalled', message: /transition=numbered-control/ });
      assert.deepEqual(numberedClicks, [2]);
    } else {
      assert.equal((await result).pagesScanned, 4);
      assert.deepEqual(numberedClicks, [2, 3, 4]);
    }
  });
}

test('account-wide Bookshelf sync selects the observed All titles view before scanning', async () => {
  let value = 'UNARCHIVED';
  const events = [];
  const view = {
    waitFor: async () => {},
    inputValue: async () => value,
    selectOption: async (option) => {
      assert.deepEqual(option, { value: 'ALL', label: 'All titles' });
      events.push('selected');
      value = 'ALL';
    },
  };
  const page = {
    url: () => 'https://kdp.amazon.com/en_US/bookshelf',
    locator: (selector) => selector === '#refreshedbookshelftable_view_input-option'
      ? view : { first: () => ({ count: async () => 0 }) },
  };
  const inventory = await collectBookshelfRefsViaBrowser(page, {
    allTitles: true,
    navigate: async () => {},
    scanPage: async () => {
      assert.equal(value, 'ALL');
      events.push('scanned');
      return pageScan(0);
    },
  });
  assert.equal(inventory.pagesScanned, 1);
  assert.deepEqual(events, ['selected', 'scanned', 'scanned']);
  await selectAllBookshelfTitles(page);
  assert.equal(events.filter(event => event === 'selected').length, 1);
});

test('account-wide Bookshelf rejects a view selection that fails to apply', async () => {
  const page = {
    locator: () => ({ waitFor: async () => {}, inputValue: async () => 'UNARCHIVED', selectOption: async () => {} }),
  };
  await assert.rejects(selectAllBookshelfTitles(page), { code: 'bookshelf_view_incomplete' });
});


test('incomplete All titles count gets one fresh independent scan, never a partial union', async () => {
  let scans = 0;
  const scanShelf = async (_, opts) => {
    assert.equal(opts.allTitles, true);
    return { uniqueTitleIds: ++scans === 1 ? 39 : 40, refs: [] };
  };
  const count = async () => 40;
  assert.equal((await scanCompleteBookshelf({}, { scanShelf, readCount: count })).uniqueTitleIds, 40);
  assert.equal(scans, 2);
  scans = 0;
  await assert.rejects(scanCompleteBookshelf({}, { scanShelf: async () => { scans++; return { uniqueTitleIds: 39 }; }, readCount: count }),
    error => error.code === 'bookshelf_coverage_incomplete');
  assert.equal(scans, 2);
});

test('format-specific retail ASINs retain valid numeric print identifiers without weakening Kindle validation', () => {
  assert.equal(verifiedRefAsin('', '123456789X', 'paperback'), '123456789X');
  assert.equal(verifiedRefAsin('', '123456789X', 'hardcover'), '123456789X');
  assert.equal(verifiedRefAsin('', '123456789X', 'kindle'), '');
  assert.equal(verifiedRefAsin('123456789X', '1234567890', 'hardcover'), '');
});
