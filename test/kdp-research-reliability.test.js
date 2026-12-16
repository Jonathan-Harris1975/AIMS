import test from 'node:test';
import assert from 'node:assert/strict';
import { runResearchTick, runResearchBatch, researchFailureDetail } from '../services/kdp/researchWorker.js';

const date = new Date('2026-11-17T12:05:00Z');
const env = {
  TAVILY_SEARCH_API: 'test',
  R2_ENDPOINT: 'test', R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test',
  R2_BUCKET_META_SYSTEM: 'test', KDP_RESEARCH_BATCH_SIZE: '1',
};
const audit = { mode: 'public', ok: true, complete: true, runId: 'audit-1',
  createdAt: '2026-11-16T12:00:00Z', completedAt: '2026-11-16T12:05:00Z' };
const book = { ebookId: 1, asin: 'B012345678', title: 'A useful guide' };

function completeMetadata(at = date) {
  return { cacheVersion: 3, syncedAt: at.toISOString(), books: [{ asin: book.asin, titleId: 'A123456789012', format: 'kindle', syncedAt: at.toISOString() }],
    stats: { complete: true, pagesScanned: 1, discoveredRefs: 1, syncedCount: 1, skippedCount: 0 } };
}

function setup(overrides = {}) {
  let saved = null;
  const events = [];
  const options = {
    now: () => date, env,
    claim: async () => ({ claimed: true, lease: { backend: 'r2', token: 'test' } }),
    release: async () => { events.push('released'); },
    getAudit: async () => audit, getBooks: async () => [book],
    getMetadata: async () => completeMetadata(),
    refreshMetadata: async () => { throw new Error('unexpected refresh'); },
    saveMetadata: async () => { throw new Error('unexpected persistence'); },
    readState: async () => saved && structuredClone(saved),
    writeState: async (state) => { saved = structuredClone(state); },
    archive: async () => {},
    discover: async (b) => ({ ebookId: b.ebookId, competitors: { US: [], UK: [] } }),
    captureEvidence: async () => ({ markets: { US: { status: 'no_candidates' },
      UK: { status: 'no_candidates' } } }),
    draft: async () => ({ status: 'approved', titleId: 'A123456789012',
      keywords: ['research phrase'], prices: {}, description: null }),
    queueUpdate: async () => ({ status: 'prepared' }),
    updateTick: async () => { events.push('updateTick'); return { ok: true, status: 'processed' }; },
    ...overrides,
  };
  return { options, events, state: () => saved };
}

test('approved optimisation is dispatched in the same permitted window, not stranded overnight', async () => {
  const h = setup();
  const result = await runResearchTick(h.options);
  assert.equal(result.status, 'optimisation_verification_pending');
  assert.equal(result.researchComplete, true);
  assert.equal(result.awaitingVerification, 1);
  assert.equal(result.listingUpdates, 0);
  assert.equal(h.state().results[0].update.status, 'prepared');
  assert.equal(h.state().results[0].updateDispatch.ok, true);
  assert.equal(h.events.filter((e) => e === 'updateTick').length, 2);
  assert.equal(h.state().cursor, 1);
});

test('provider failure retries the same book once, then records technical failure and fails the batch', async () => {
  let calls = 0;
  const h = setup({ draft: async () => {
    calls++;
    const error = new Error('private provider message is not for a report');
    error.code = 'KDP_RESEARCH_INFERENCE_UNAVAILABLE';
    error.freeFailure = 'AIEmptyCompletionError';
    error.paidFailure = 'OPENROUTER_TIMEOUT';
    throw error;
  } });
  const first = await runResearchTick(h.options);
  assert.equal(first.status, 'pending');
  assert.equal(first.technicalRetryScheduled, true);
  assert.equal(h.state().cursor, 0);
  assert.equal(h.state().pending.length, 1);
  const second = await runResearchTick(h.options);
  assert.equal(second.status, 'complete');
  assert.equal(second.technicalFailures, 1);
  assert.equal(calls, 2);
  assert.equal(h.state().results[0].optimisation.failure.freeFailure, 'AIEmptyCompletionError');
  assert.equal(h.state().results[0].optimisation.failure.paidFailure, 'OPENROUTER_TIMEOUT');
  assert.equal(JSON.stringify(h.state()).includes('private provider message'), false);
  assert.equal((await runResearchBatch({ tick: async () => second })).ok, false);
});

test('missing audit, exhausted search budget and blocked storefronts are not reported as successes', async () => {
  for (const status of ['monday_audit_unavailable', 'research_monthly_limit', 'amazon_blocked', 'search_not_configured']) {
    const result = await runResearchBatch({ tick: async () => ({ status }) });
    assert.equal(result.ok, false, status);
  }
  assert.equal((await runResearchBatch({ tick: async () => ({
    status: 'already_complete', technicalFailures: 0 }) })).ok, true);
});

test('pre-existing research conclusions remain unchanged if the drafter finds no supported update', async () => {
  const h = setup({ draft: async () => ({ status: 'blocked', reason: 'insufficient_content_or_dated_sources' }),
    queueUpdate: async () => { throw new Error('no queue should be created'); } });
  const result = await runResearchTick(h.options);
  assert.equal(result.technicalFailures, 0);
  assert.equal(result.proposalCounts.blocked, 1);
  assert.equal(h.state().results[0].optimisation.reason, 'insufficient_content_or_dated_sources');
});

test('failure records sanitise provider error metadata, never store raw bodies', () => {
  const error = new Error('secret body');
  error.code = 'bad model<>/error';
  error.statusCode = 429;
  assert.deepEqual(researchFailureDetail(error, 'proposal'), {
    stage: 'proposal', code: 'badmodelerror', httpStatus: 429,
  });
});

test('the next week resumes unfinished titles and bounded technical failures before new titles', async () => {
  const previous = { week: '2026-11-09', cursor: 1, completed: false,
    pending: [{ ebookId: 2, asin: 'B012345679' }],
    results: [{ ebookId: 1, optimisation: { technical: true, reason: 'technical_failure' } }] };
  let initialPlan = null;
  const titles = [1, 2, 3].map((ebookId) => ({
    ebookId, asin: 'B0' + String(ebookId).padStart(8, '0'),
  }));
  const h = setup({
    getBooks: async () => titles, readState: async () => structuredClone(previous),
    writeState: async (state) => {
      if (state.week === '2026-11-16' && state.results?.length === 0 && !initialPlan) {
        initialPlan = state.pending.map((row) => row.ebookId);
      }
    },
    draft: async () => ({ status: 'blocked', reason: 'no_grounded_proposal' }),
  });
  await runResearchTick({ ...h.options, env: { ...env, KDP_RESEARCH_BATCH_SIZE: '3' } });
  assert.deepEqual(initialPlan, [2, 1, 3]);
});

test('Amazon competitor block cannot starve metadata review or the next book', async () => {
  let metadataReviewerCalls = 0;
  const originalCompetitor = { asin: 'B012345679', status: 'captured',
    title: 'A competing book', description: 'An unverified comparable', price: '$9.99',
    priceSource: 'kindle_price_element' };
  const h = setup({
    captureEvidence: async () => ({ markets: {
      US: { status: 'blocked', listings: [originalCompetitor] },
      UK: { status: 'skipped_after_block', listings: [] },
    } }),
    draft: async (candidateBook, research) => {
      metadataReviewerCalls++;
      assert.equal(candidateBook.ebookId, 1);
      assert.equal(research.competitorEvidence.markets.US.listings.length, 0);
      assert.equal(research.competitorEvidence.markets.UK.listings.length, 0);
      return { status: 'approved', titleId: 'A123456789012',
        keywords: ['evidence-supported search phrase'], description: null, prices: {} };
    },
  });
  const result = await runResearchTick(h.options);
  assert.equal(result.status, 'optimisation_verification_pending');
  assert.equal(metadataReviewerCalls, 1);
  assert.equal(h.state().cursor, 1);
  assert.equal(h.state().pending.length, 0);
  assert.equal(h.state().results.length, 1);
  assert.equal(h.state().results[0].competitorEvidence.markets.US.status, 'blocked');
  assert.deepEqual(h.state().results[0].competitorEvidence.markets.US.listings, [originalCompetitor]);
  assert.match(h.state().results[0].limitations.at(-1), /comparable-price proposals disabled/);
  assert.equal(h.state().results[0].update.status, 'prepared');
  assert.equal(h.events.filter(e => e === 'updateTick').length, 2);
});

test('Amazon competitor block records an honest no-change result when evidence is inadequate', async () => {
  let queued = 0;
  const h = setup({
    captureEvidence: async () => ({ markets: {
      US: { status: 'blocked', listings: [] },
      UK: { status: 'skipped_after_block', listings: [] },
    } }),
    draft: async () => ({ status: 'blocked', reason: 'insufficient_content_or_dated_sources' }),
    queueUpdate: async () => { queued++; },
  });
  const result = await runResearchTick(h.options);
  assert.equal(result.status, 'complete');
  assert.equal(h.state().results[0].optimisation.reason, 'insufficient_content_or_dated_sources');
  assert.equal(queued, 0);
  assert.equal(h.state().pending.length, 0);
});


function legacyBlocked() {
  return {
    week: '2026-11-16', cursor: book.ebookId, completed: true, pending: [],
    results: [{
      ebookId: book.ebookId, asin: book.asin,
      trendSources: { US: [{ url: 'https://example.org/evidence' }], UK: [] },
      optimisation: { status: 'blocked', reason: 'kdp_identity_unmatched' },
    }],
  };
}

test('legacy completed identity hold migrates in place and retries saved research without paid discovery', async () => {
  let stored = legacyBlocked();
  let time = date;
  let metadataAvailable = false;
  let draftCalls = 0;
  const h = setup({
    now: () => time,
    getMetadata: async () => completeMetadata(time),
    readState: async () => structuredClone(stored),
    writeState: async (state) => { stored = structuredClone(state); },
    discover: async () => assert.fail('legacy evidence may not be searched again'),
    captureEvidence: async () => assert.fail('legacy evidence may not be recaptured'),
    getMetadata: async () => metadataAvailable ? completeMetadata(time) : null,
    draft: async (candidate, evidence, metadata) => {
      draftCalls++;
      assert.equal(candidate.asin, book.asin);
      assert.deepEqual(evidence.trendSources.US, [{ url: 'https://example.org/evidence' }]);
      return metadata ? { status: 'approved' } : { status: 'blocked', reason: 'kdp_identity_unmatched' };
    },
    queueUpdate: async () => ({ status: 'unchanged' }),
  });
  const first = await runResearchTick(h.options);
  assert.equal(first.status, 'optimisation_blocked');
  assert.equal(first.researchComplete, true);
  assert.equal(first.metadataRetriesPending, 1);
  assert.equal(stored.metadataRecovery[book.ebookId].attempts, 0);
  assert.equal((await runResearchBatch({ tick: () => runResearchTick(h.options) })).ok, false);
  assert.equal(draftCalls, 0);
  time = new Date('2026-11-18T12:05:00Z');
  metadataAvailable = true;
  const recovered = await runResearchTick(h.options);
  assert.equal(recovered.status, 'already_complete');
  assert.equal(recovered.metadataRetriesPending, 0);
  assert.equal(recovered.verifiedPublications, 0);
  assert.equal(stored.results[0].update.status, 'unchanged');
  assert.equal(draftCalls, 1);
});

test('saved approved recovery proposal survives queue failure and publication is separately verified', async () => {
  let stored = legacyBlocked();
  let time = date;
  let calls = 0;
  let verified = false, legacy = false;
  let queueCalls = 0;
  const key = 'research/updates/2026-11-16/1.json';
  const h = setup({
    now: () => time,
    readState: async () => structuredClone(stored),
    writeState: async (state) => { stored = structuredClone(state); },
    discover: async () => assert.fail('never rediscover during recovery'),
    captureEvidence: async () => assert.fail('never recapture during recovery'),
    draft: async () => { calls++; return { status: 'approved' }; },
    queueUpdate: async () => {
      if (++queueCalls === 1) throw new Error('durable queue unavailable');
      return { status: 'prepared', key };
    },
    updateTick: async ({ trackedKeys }) => ({ ok: true, results: trackedKeys.map((tracked) =>
      (legacy ? { key: tracked, status: 'legacy_keyword_evidence_unverified', intentStatus: 'complete', publicationVerified: false } :
        { key: tracked, status: verified ? 'complete' : 'submission_uncertain' })) }),
  });
  assert.equal((await runResearchTick(h.options)).status, 'optimisation_blocked');
  assert.equal(stored.metadataRecovery[book.ebookId].stage, 'ready_to_queue');
  time = new Date('2026-11-18T12:05:00Z');
  const pending = await runResearchTick(h.options);
  assert.equal(pending.status, 'optimisation_verification_pending');
  assert.equal(pending.verifiedPublications, 0);
  assert.equal(calls, 1);
  verified = true;
  const complete = await runResearchTick(h.options);
  assert.equal(complete.status, 'already_complete');
  assert.equal(complete.verifiedPublications, 1);
  assert.equal(complete.listingUpdates, 1);
  legacy = true;
  const held = await runResearchTick(h.options);
  assert.equal(held.status, 'optimisation_update_failed');
  assert.equal(held.verifiedPublications, 0);
  assert.equal(held.listingUpdates, 0);
  assert.equal(held.updateFailures, 1);
  assert.equal(calls, 1);
});

test('interrupted recovery proposal is not replayed and leaves actionable durable reason', async () => {
  let stored = legacyBlocked();
  stored.metadataRecovery = { 1: {
    research: { ebookId: 1, asin: book.asin, trendSources: {} },
    stage: 'proposal_running', attempts: 1, nextRetryAt: date.toISOString(),
  } };
  const h = setup({
    readState: async () => structuredClone(stored),
    writeState: async (state) => { stored = structuredClone(state); },
    draft: async () => assert.fail('ambiguous billable outcome must not be replayed'),
  });
  const outcome = await runResearchTick(h.options);
  assert.equal(outcome.status, 'optimisation_blocked');
  assert.equal(outcome.metadataRetryExhausted, 1);
  assert.equal(stored.metadataRecovery[1].reason, 'previous_proposal_outcome_unknown');
});

test('an exhausted recovery title does not consume the limited weekly selection', async () => {
  const other = { ...book, ebookId: 2, asin: 'B012345679' };
  let stored = { week: '2026-11-09', cursor: 2, completed: true, results: [], metadataRecovery: {
    1: { stage: 'needs_attention', attempts: 4 },
  } };
  const discovered = [];
  const h = setup({
    readState: async () => structuredClone(stored),
    writeState: async (state) => { stored = structuredClone(state); },
    getBooks: async () => [book, other],
    discover: async (item) => { discovered.push(item.ebookId); return { ebookId: item.ebookId, competitors: { US: [], UK: [] } }; },
  });
  await runResearchTick(h.options);
  assert.deepEqual(discovered, [2]);
  assert.equal(stored.cursor, 2);
  assert.equal(stored.completion.metadataRetryExhausted, 1);
});

test('confirmed Amazon publication survives website trouble and reporting retries', async () => {
  const key = 'research/updates/2026-11-16/1.json';
  let stored = { week: '2026-11-16', completed: true, pending: [],
    results: [{ ebookId: book.ebookId, update: { key, status: 'prepared' } }] };
  let outcome = { key, status: 'website_rebuild_pending', intentStatus: 'catalogue_updated', publicationVerified: true };
  const h = setup({
    readState: async () => structuredClone(stored),
    writeState: async (state) => { stored = structuredClone(state); },
    updateTick: async () => ({ results: [outcome] }),
  });
  const first = await runResearchTick(h.options);
  assert.equal(first.verifiedPublications, 1);
  assert.equal(first.awaitingVerification, 0);
  outcome = { key, status: 'retry_pending' };
  const second = await runResearchTick(h.options);
  assert.equal(second.verifiedPublications, 1);
  assert.equal(stored.results[0].update.observedStatus, 'catalogue_updated');
});


test('missing shared snapshot refreshes once, requires durable readback and resumes saved research', async () => {
  let stored = legacyBlocked();
  let snapshot = null;
  let refreshes = 0;
  const h = setup({
    readState: async () => structuredClone(stored),
    writeState: async (state) => { stored = structuredClone(state); },
    getMetadata: async () => snapshot,
    refreshMetadata: async () => { refreshes++; return completeMetadata(); },
    saveMetadata: async (value) => { snapshot = value; return 'r2://kdp/metadata/latest.json'; },
    discover: async () => assert.fail('saved research must not be repeated'),
    draft: async (_book, _research, metadata) => {
      assert.equal(metadata, snapshot);
      return { status: 'approved' };
    },
    queueUpdate: async () => ({ status: 'unchanged' }),
  });
  const result = await runResearchTick(h.options);
  assert.equal(refreshes, 1);
  assert.equal(result.metadataRetriesPending, 0);
  assert.equal(result.verifiedPublications, 0);
  assert.equal(stored.sharedMetadataRecovery, undefined);
});

test('failed snapshot readback defers title without consuming retry budget or repeating refresh', async () => {
  let stored = legacyBlocked();
  let refreshes = 0;
  const h = setup({
    readState: async () => structuredClone(stored),
    writeState: async (state) => { stored = structuredClone(state); },
    getMetadata: async () => null,
    refreshMetadata: async () => { refreshes++; return completeMetadata(); },
    saveMetadata: async () => 'r2://kdp/metadata/latest.json',
    draft: async () => assert.fail('unverified snapshot must not be used'),
  });
  const result = await runResearchTick(h.options);
  assert.equal(result.status, 'optimisation_blocked');
  assert.equal(stored.metadataRecovery[1].attempts, 0);
  assert.equal(stored.metadataRecovery[1].reason, 'metadata_snapshot_unavailable');
  assert.equal(stored.sharedMetadataRecovery.failure.code, 'metadata_snapshot_persistence_unverified');
  await runResearchTick(h.options);
  assert.equal(refreshes, 1);
  assert.equal(stored.metadataRecovery[1].attempts, 0);
});
