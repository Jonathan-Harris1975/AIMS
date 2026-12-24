import test from "node:test";
import assert from "node:assert/strict";
import { publishBook, publishBlockers, publishGuardedKindleOptimisation } from "../services/kdp/engine/kdpPublish.ts";
import { saveGuardedKindleOptimisation } from "../services/kdp/engine/kdpMetadataUpdate.ts";
import { clickPublish } from "../services/kdp/engine/kdpWizard.ts";

test("publishing is blocked on failed steps even when their error list is empty", () => {
  assert.deepEqual(publishBlockers([{ step: "pricing", success: false, errors: [] }], []), ["Step failed: pricing"]);
  assert.deepEqual(publishBlockers([{ step: "details", success: true, errors: [] }], ["validation error"]), ["validation error"]);
  assert.deepEqual(publishBlockers([{ step: "details", success: true, errors: [] }], []), []);
});

test("publishing never falls back to an arbitrary visible submit button", async () => {
  const page = {
    keyboard: { press: async () => {} },
    locator: () => ({ isVisible: async () => false }),
    evaluate: async () => null,
    getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
    waitForTimeout: async () => {},
  };
  await assert.rejects(clickPublish(page), /Could not click KDP button/);
});

test("KDP print dry-runs cannot allocate new title creation slots", async () => {
  for (const format of ["paperback", "hardcover"]) {
    await assert.rejects(
      publishBook({ format, create: true, dryRun: true, publish: false }),
      /Dry-run cannot create a KDP title/,
    );
  }
});

const titleId = 'A12345678901';
const request = { titleId, format: 'kindle', create: false, publish: true,
  details: { description: 'Updated description', keywords: ['cloud computing'] } };

function metadataFixture({ redirectPricing = false, saved = true } = {}) {
  const calls = [];
  let url;
  const page = { url: () => url, waitForURL: async predicate => {
    if (!predicate(new URL(url))) throw new Error('wrong continuation');
  } };
  const options = {
    usePage: async (fn, browserOptions) => {
      assert.equal(browserOptions.retryExpired, false, 'guarded mutation must never retry the full browser callback');
      return fn(page);
    },
    navigate: async (_page, target) => {
      calls.push(target.split('/').at(-1));
      url = redirectPricing && target.endsWith('/pricing') ? target.replace(titleId, 'A12345678902') : target;
      return { ok: () => true };
    },
    save: async (_page, id, changes) => {
      calls.push('save:' + id);
      assert.deepEqual(changes, request.details);
      if (saved) url = url.replace(/\/details$/, '/content');
      return { saved, errors: saved ? [] : ['Readback mismatch'] };
    },
    click: async (_page, action) => {
      calls.push(action);
      if (action === 'save') url = url.replace(/\/content$/, '/pricing').replace(titleId, redirectPricing ? 'A12345678902' : titleId);
      return action;
    },
  };
  return { options, calls };
}

test('existing Kindle metadata path permits only requested fields and requires saved exact-title readback', async () => {
  const { options, calls } = metadataFixture();
  const result = await publishGuardedKindleOptimisation(request, options);
  assert.deepEqual(calls, ['details', 'save:' + titleId, 'save', 'publish']);
  assert.equal(result.published, true);
  assert.deepEqual(result.steps.at(-1).detail, { action: 'clicked' });
  const guarded = metadataFixture({ saved: false });
  assert.equal((await publishGuardedKindleOptimisation(request, guarded.options)).published, false);
  assert.deepEqual(guarded.calls, ['details', 'save:' + titleId]);
});

test('a wrong pricing route or out-of-scope change can never click Publish', async () => {
  const { options, calls } = metadataFixture({ redirectPricing: true });
  await assert.rejects(publishGuardedKindleOptimisation(request, options), { code: 'metadata_setup_route_mismatch' });
  assert.equal(calls.includes('publish'), false);
  await assert.rejects(publishGuardedKindleOptimisation({ ...request, details: { title: 'Other' } }, options));
  assert.equal(calls.includes('publish'), false);
});

test('guarded keyword Save waits for exact content continuation before any readback', async () => {
  const start = `https://kdp.amazon.com/en_US/title-setup/kindle/${titleId}/details`;
  for (const wrong of [start, start.replace(titleId, 'A12345678902').replace('/details','/content')]) {
    let where = start, saves = 0, reads = 0;
    const page = {
      url: () => where,
      evaluate: async fn => typeof fn === 'string'
        ? { filled: ['keywords'], skipped: [] } : ['cloud computing', '', '', '', '', '', ''],
      getByRole: () => ({ count: async () => 1, nth: () => ({
        isVisible: async () => true, isEnabled: async () => true,
        click: async () => { saves++; where = wrong; },
      }) }),
      waitForURL: async predicate => { if (!predicate(new URL(where))) throw Error('wrong continuation'); },
      context: () => { reads++; throw Error('must not read or advance'); },
    };
    await assert.rejects(saveGuardedKindleOptimisation(page, titleId, { keywords: ['cloud computing'] }),
      { code: 'metadata_save_continuation_unverified' });
    assert.equal(saves, 1);
    assert.equal(reads, 0);
  }
});

test('guarded Kindle post-Publish read occurs inside original page context with action already returned to optimiser', async () => {
  const { options, calls } = metadataFixture();
  const asin = 'B012345678';
  const result = await publishGuardedKindleOptimisation(request, {
    ...options,
    afterGuardedPublish: async (clicked, read) => {
      assert.equal(clicked.published, true);
      assert.deepEqual(calls, ['details', 'save:' + titleId, 'save', 'publish']);
      calls.push('durable-click');
      const observed = await read(asin);
      assert.equal(observed.asin, asin);
    },
    readPostPublish: async (_page, id, expectedAsin) => {
      assert.equal(id, titleId); assert.equal(expectedAsin, asin);
      assert.equal(calls.at(-1), 'durable-click');
      calls.push('read');
      return { titleId, asin, format: 'kindle' };
    },
  });
  assert.equal(result.published, true);
  assert.deepEqual(calls.slice(-3), ['publish', 'durable-click', 'read']);
});

test('guarded Kindle Save reads persisted fields only after the exact content transition', async () => {
  const detailsUrl = `https://kdp.amazon.com/en_US/title-setup/kindle/${titleId}/details`;
  const contentUrl = detailsUrl.replace('/details','/content');
  const keywords = ['cloud computing', 'data analysis', '', '', '', '', ''];
  let where = detailsUrl, saves = 0, reads = 0, continued = false;
  const parse = {
    setContent: async () => {},
    evaluate: async () => ({ title: 'Synthetic title', subtitle: '', description: 'Old descriptive text',
      keywords: keywords.filter(Boolean), kindleKeywordSlots: keywords, publishingStatus: 'Live', categories: [] }),
    close: async () => {},
  };
  const page = {
    url: () => where,
    evaluate: async fn => typeof fn === 'string' ? { filled: ['keywords'], skipped: [] } : keywords,
    getByRole: () => ({ count: async () => 1, nth: () => ({
      isVisible: async () => true, isEnabled: async () => true,
      click: async () => { saves++; },
    }) }),
    waitForURL: async predicate => { where = contentUrl; assert.equal(predicate(new URL(where)), true); continued = true; },
    context: () => ({ newPage: async () => parse }),
    request: { get: async url => {
      assert.equal(url, detailsUrl); assert.equal(continued, true); reads++;
      return { url: () => url, ok: () => true, text: async () => 'synthetic exact authenticated details '.repeat(4) };
    } },
  };
  const result = await saveGuardedKindleOptimisation(page, titleId, { keywords: keywords.filter(Boolean) });
  assert.equal(result.saved, true);
  assert.equal(result.fieldEvidence.keywords, 'matched');
  assert.equal(saves, 1);
  assert.equal(reads, 1);
});
