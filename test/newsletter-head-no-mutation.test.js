import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { createNewsletterSubscriptionRouter } from '../services/newsletter/routes/subscriptions.js';
import worker from '../workers/newsletter-confirm-proxy/worker.js';

test('actual newsletter router and branded HEAD return no token lookups, withdrawal or sends', async () => {
  let calls = 0;
  const forbidden = async () => { calls++; throw new Error('unexpected mutation'); };
  const app = express(); app.use('/newsletter', createNewsletterSubscriptionRouter({ confirm: forbidden, withdraw: forbidden, deliverIssue: forbidden,
    d1Provider: forbidden, mailer: forbidden }));
  for (const action of ['confirm','unsubscribe']) {
    const token = 't'.repeat(43);
    await request(app).head(`/newsletter/${action}/${token}`).expect(204);
    await request(app).head(`/newsletter/${action}/invalid`).expect(404);
    const response = await worker.fetch(new Request(`https://confirm.jonathan-harris.online/newsletter/${action}/${token}`, { method: 'HEAD' }),
      { AIMS_SAGE: { fetch: forbidden }, AIMS_NEWSLETTER_SAGE_BINDING_TOKEN: 'a'.repeat(43) });
    assert.equal(response.status, 204);
  }
  assert.equal(calls,0);
});
