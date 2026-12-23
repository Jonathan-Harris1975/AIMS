import test from "node:test";
import assert from "node:assert/strict";
import { publishBook, publishBlockers, publishGuardedKindleOptimisation } from "../services/kdp/engine/kdpPublish.ts";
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
    usePage: async (fn) => fn(page),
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
