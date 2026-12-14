import test from 'node:test';
import assert from 'node:assert/strict';

import { emailValidationScore as filterEmailScore } from '../services/outreach/utils/filters.js';
import { OutreachAutomationService, classifyOutreachReplyText, emailValidationScore, outreachCampaignParameterSetVersion } from '../services/outreach/services/automationService.js';
import { outreachExactTurnKey } from "../services/outreach/services/operatorReply.js";
import { aiConfig } from '../services/shared/utils/ai-config.js';
import { COMMS_HUB_REQUIRED_MIGRATIONS } from '../services/comms-hub/migrations/manifest.js';

function service(env = {}, options = {}) {
  const context = {
    d1: { query: async () => ({ results: [] }), batch: async () => [] },
    config: { badLanguageBlockEnabled: true },
  };
  return new OutreachAutomationService({ context, env, aiRequest: async () => '{"body":"ok"}', ...options });
}

test('Guest Article campaign configuration changes produce a privacy-safe parameter version', () => {
  const base = { enabled: true, sendEnabled: false, followUpEnabled: false, followUpDays: 7, maxFollowUps: 1, minScore: 9.1 };
  const first = outreachCampaignParameterSetVersion(base);
  assert.equal(outreachCampaignParameterSetVersion(base), first);
  assert.notEqual(outreachCampaignParameterSetVersion({ ...base, minScore: 9.2 }), first);
  assert.match(first, /^outreach-campaign-[a-f0-9]{24}$/);
});

test('ZeroBounce status is translated into a meaningful lead score', () => {
  assert.equal(emailValidationScore({ status: 'valid' }), 1);
  assert.equal(filterEmailScore({ status: 'valid' }), 1);
  assert.equal(emailValidationScore({ status: 'catch-all' }), 0.65);
  assert.equal(emailValidationScore({ status: 'invalid' }), 0);
});

test('recipient eligibility defaults to validated role/business addresses only', () => {
  const s = service({ OUTREACH_ALLOW_NAMED_BUSINESS_CONTACTS: 'false', OUTREACH_ALLOW_CATCH_ALL: 'false' });
  assert.equal(s.recipientEligibility({ domain: 'example.com', email: 'editor@example.com', validation: { status: 'valid' } }).eligible, true);
  assert.equal(s.recipientEligibility({ domain: 'example.com', email: 'jane@example.com', validation: { status: 'valid' }, contact: { type: 'personal' } }).reason, 'named_contact_disabled');
  assert.equal(s.recipientEligibility({ domain: 'example.com', email: 'editor@gmail.com', validation: { status: 'valid' } }).eligible, false);
  assert.equal(s.recipientEligibility({ domain: 'example.com', email: 'editor@example.com', validation: { status: 'invalid' } }).eligible, false);
});

test('initial pitch rechecks suppression at the provider dispatch boundary', async () => {
  const s = service({ OUTREACH_SEND_ENABLED: 'true' }, { now: () => new Date('2026-11-30T09:00:00.000Z') });
  let providerCalls = 0;
  s.repository.createOutboundConversation = async () => ({ conversationId: 'conversation-1' });
  s.repository.isSuppressed = async () => ({ reason: 'opt_out' });
  s.repository.getTargetByEmail = async () => null;
  s.repository.getTargetByDomain = async () => null;
  s.repository.countInitialSendsSince = async () => 0;
  s.context.emailService = { send: async () => { providerCalls += 1; return { providerMessageId: 'msg-1' }; } };
  const lead = { email: 'editor@example.com', domain: 'example.com', validation: { status: 'valid' } };
  await assert.rejects(s.sendInitialPitch({ lead, keyword: 'AI governance', pitch: { subject: 'Pitch', body: 'Body' }, recipientType: 'role' }),
    (error) => error.code === 'OUTREACH_SUPPRESSED');
  assert.equal(providerCalls, 0);
});

test('initial pitch refuses dispatch if send mode is disabled after draft creation', async () => {
  const s = service({ OUTREACH_SEND_ENABLED: 'false' }, { now: () => new Date('2026-11-30T09:00:00.000Z') });
  let providerCalls = 0;
  s.repository.createOutboundConversation = async () => ({ conversationId: 'conversation-1' });
  s.context.emailService = { send: async () => { providerCalls += 1; } };
  const lead = { email: 'editor@example.com', domain: 'example.com', validation: { status: 'valid' } };
  await assert.rejects(s.sendInitialPitch({ lead, keyword: 'AI governance', pitch: { subject: 'Pitch', body: 'Body' }, recipientType: 'role' }),
    (error) => error.code === 'OUTREACH_DISPATCH_DISABLED');
  assert.equal(providerCalls, 0);
});

test('guest article sends fail closed when dispatch flags are absent', async () => {
  const s = service();
  const status = await s.status();
  assert.equal(status.sendEnabled, false);
  assert.equal(status.followUpEnabled, false);
  assert.equal(status.articleAutoSendEnabled, false);
  let providerCalls = 0;
  s.context.emailService = { send: async () => { providerCalls += 1; } };
  await assert.rejects(s.sendThreadReply({ conversation_id: 'conversation-1' }, 'Reply', { idempotencyKey: 'reply-1' }),
    (error) => error.code === 'OUTREACH_DISPATCH_DISABLED');
  assert.equal(providerCalls, 0);
});

test('follow-up settings enforce at least seven days and at most one message', () => {
  const s = service({ OUTREACH_FOLLOW_UP_DAYS: '2', OUTREACH_MAX_FOLLOW_UPS: '3' });
  assert.equal(s.config().followUpDays, 7);
  assert.equal(s.config().maxFollowUps, 1);
});

test('follow-up provider path honours the global send switch', async () => {
  const s = service({ OUTREACH_FOLLOW_UP_ENABLED: 'true' }, { now: () => new Date('2026-11-30T09:00:00.000Z') });
  s.context.d1.query = async () => ({ results: [{ id: 'target-1', email: 'editor@example.com', domain: 'example.com',
    conversation_id: 'conversation-1', state: 'contacted', follow_up_count: 0, last_sent_at: '2026-11-20T09:00:00.000Z' }] });
  let providerCalls = 0;
  s.context.emailService = { send: async () => { providerCalls += 1; } };
  const result = await s.processFollowUp({ targetId: 'target-1' });
  assert.deepEqual(result, { skipped: true, reason: 'dispatch_disabled' });
  assert.equal(providerCalls, 0);
});

test('follow-up is deferred until at least seven full days have elapsed', async () => {
  const s = service({ OUTREACH_SEND_ENABLED: 'true', OUTREACH_FOLLOW_UP_ENABLED: 'true' },
    { now: () => new Date('2026-11-30T09:00:00.000Z') });
  s.context.d1.query = async () => ({ results: [{ id: 'target-1', email: 'editor@example.com', domain: 'example.com',
    conversation_id: 'conversation-1', state: 'contacted', follow_up_count: 0, last_sent_at: '2026-11-24T09:00:00.000Z' }] });
  const decisions = [];
  const outcomes = [];
  s.context.intelligenceLedger = { enabled: true,
    async recordDecision(decision) { decisions.push(decision); return 'ind-follow-up-deferred'; },
    async recordOutcome(outcome) { outcomes.push(outcome); } };
  let providerCalls = 0;
  s.context.emailService = { send: async () => { providerCalls += 1; } };
  const result = await s.processFollowUp({ targetId: 'target-1' });
  assert.equal(result.deferred, true);
  assert.equal(result.reason, 'follow_up_not_due');
  assert.equal(providerCalls, 0);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].proposedAction, 'outreach_follow_up');
  assert.equal(decisions[0].eligible, false);
  assert.equal(JSON.stringify(decisions[0]).includes('editor@example.com'), false);
  assert.equal(outcomes[0].eventType, 'delivery_deferred');
});

test('follow-up rechecks replies immediately before provider hand-off', async () => {
  const s = service({ OUTREACH_SEND_ENABLED: 'true', OUTREACH_FOLLOW_UP_ENABLED: 'true' },
    { now: () => new Date('2026-11-30T09:00:00.000Z') });
  let reads = 0;
  s.context.d1.query = async () => ({ results: [{ id: 'target-1', email: 'editor@example.com', domain: 'example.com',
    conversation_id: 'conversation-1', state: 'contacted', follow_up_count: 0,
    last_sent_at: '2026-11-23T09:00:00.000Z', last_reply_at: reads++ === 0 ? null : '2026-11-29T14:00:00.000Z' }] });
  s.repository.isSuppressed = async () => null;
  let providerCalls = 0;
  s.context.emailService = { send: async () => { providerCalls += 1; } };
  const result = await s.processFollowUp({ targetId: 'target-1' });
  assert.deepEqual(result, { skipped: true, reason: 'follow_up_not_needed' });
  assert.equal(reads, 2);
  assert.equal(providerCalls, 0);
});

test('follow-up defers to the overlap between authorised sessions and configured business hours', async () => {
  const s = service({ OUTREACH_SEND_ENABLED: 'true', OUTREACH_FOLLOW_UP_ENABLED: 'true' },
    { now: () => new Date('2026-11-30T09:00:00.000Z') });
  s.context.config.businessStartHour = 10;
  s.context.d1.query = async () => ({ results: [{ id: 'target-1', email: 'editor@example.com', domain: 'example.com',
    conversation_id: 'conversation-1', state: 'contacted', follow_up_count: 0,
    last_sent_at: '2026-11-23T09:00:00.000Z' }] });
  let providerCalls = 0;
  s.context.emailService = { send: async () => { providerCalls += 1; } };
  const result = await s.processFollowUp({ targetId: 'target-1' });
  assert.equal(result.deferred, true);
  assert.equal(result.dueAt, '2026-11-30T10:00:00.000Z');
  assert.equal(providerCalls, 0);
});

test('follow-up is blocked when configured business hours do not overlap the authorised session', async () => {
  const s = service({ OUTREACH_SEND_ENABLED: 'true', OUTREACH_FOLLOW_UP_ENABLED: 'true' },
    { now: () => new Date('2026-11-30T09:00:00.000Z') });
  s.context.config.businessStartHour = 11;
  s.context.d1.query = async () => ({ results: [{ id: 'target-1', email: 'editor@example.com', domain: 'example.com',
    conversation_id: 'conversation-1', state: 'contacted', follow_up_count: 0,
    last_sent_at: '2026-11-23T09:00:00.000Z' }] });
  let providerCalls = 0;
  s.context.emailService = { send: async () => { providerCalls += 1; } };
  const result = await s.processFollowUp({ targetId: 'target-1' });
  assert.deepEqual(result, { skipped: true, reason: 'no_authorised_business_hours_overlap' });
  assert.equal(providerCalls, 0);
});

test('deterministic reply routing recognises opt-out, decline, paid placement and article request', () => {
  assert.equal(classifyOutreachReplyText('Please remove me from your list.'), 'opt_out');
  assert.equal(classifyOutreachReplyText('No thanks, this is not a fit.'), 'decline');
  assert.equal(classifyOutreachReplyText('Our guest post fee is £250.'), 'paid_placement');
  assert.equal(classifyOutreachReplyText('Yes, please send the full article.'), 'guidelines_or_article_request');
  assert.equal(classifyOutreachReplyText('Could you send a short outline first?'), 'outline_request');
});

test('outreach premium model routes exist and remain under commsHub privacy routing namespace', () => {
  for (const route of ['commsHubOutreachPitch','commsHubOutreachReply','commsHubOutreachArticle','commsHubOutreachArticleReview']) {
    assert.ok(Array.isArray(aiConfig.routeModels[route]));
    assert.ok(aiConfig.routeModels[route].length >= 1);
  }
});

test('migration manifest includes outreach automation', () => {
  assert.ok(COMMS_HUB_REQUIRED_MIGRATIONS.includes('0009_outreach_automation'));
  assert.ok(COMMS_HUB_REQUIRED_MIGRATIONS.includes('0016_social_conversation_delivery'));
});

test('outreach migration extends delayed actions without dropping earlier action types', async (t) => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { t.skip('node:sqlite unavailable'); return; }
  const fs = await import('node:fs');
  const db = new DatabaseSync(':memory:');
  for (const name of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(fs.readFileSync(new URL(`../services/comms-hub/migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='comms_hub_delayed_actions'").get().sql;
  assert.match(sql, /outreach_follow_up/);
  assert.match(sql, /outreach_reply_process/);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='comms_hub_outreach_targets'").get());
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='comms_hub_outreach_articles'").get());
});

test('outreach status reports configured route assignments without independent display defaults', async () => {
  const names = ['OPENROUTER_API_KEY', 'OUTREACH_PITCH_MODEL', 'OUTREACH_ARTICLE_FALLBACK_MODEL'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const savedRoute = aiConfig.routeModels.commsHubOutreachPitch;
  try {
    process.env.OPENROUTER_API_KEY = 'test-only';
    process.env.OUTREACH_PITCH_MODEL = 'test/configured-pitch';
    process.env.OUTREACH_ARTICLE_FALLBACK_MODEL = 'test/configured-fallback';
    aiConfig.routeModels.commsHubOutreachPitch = ['outreachPitch', 'outreachFallback'];
    const status = await service().status();
    assert.equal(status.models.pitch, 'test/configured-pitch');
    assert.deepEqual(status.modelChains.pitch, ['test/configured-pitch', 'test/configured-fallback']);
    assert.equal(status.models.fallback, 'test/configured-fallback');
  } finally {
    aiConfig.routeModels.commsHubOutreachPitch = savedRoute;
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

function dialogue(body, { extra = [], sender = 'editor@example.com', workflow = 'outreach_guest_article', models, mode } = {}) {
  const target = { id: 'target', email: 'editor@example.com', domain: 'example.com', conversation_id: 'thread',
    state: 'contacted', metadata_json: '{"proposedTitle":"A practical AI guide"}' };
  const first = { id: 'pitch', direction: 'outbound', body_text: 'I can share a short outline before writing the full draft.' };
  const inbound = { id: 'inbound', direction: 'inbound', sender, body_text: body };
  const conversation = { id: 'thread', channel: 'email', workflow, contact: { primary_email: target.email },
    messages: [first, inbound, ...extra], attachments: [] };
  const writes = [];
  const suppressions = [];
  const sent = [];
  const intelligence = { decisions: [], outcomes: [] };
  const s = service({ OUTREACH_SEND_ENABLED: 'true' }, { aiRequest: models });
  s.context.intelligenceLedger = { enabled: true,
    recordDecision: async (decision) => { intelligence.decisions.push(decision); return decision.decisionKey; },
    recordOutcome: async (outcome) => { intelligence.outcomes.push(outcome); return true; } };
  s.context.repository = { getConversation: async () => conversation };
  s.context.emailService = { send: async (request) => {
    assert.equal(typeof request.beforeProviderHandoff, 'function');
    if (!await request.beforeProviderHandoff()) throw new Error('handoff denied');
    sent.push(request);
    return { providerMessageId: 'provider-ack' };
  } };
  s.repository.getTargetByConversation = async () => target;
  s.repository.isSuppressed = async () => suppressions.find((item) => item.email === target.email) || null;
  s.repository.suppress = async (item) => suppressions.push(item);
  s.repository.updateTarget = async (_id, patch) => writes.push(patch);
  s.controls.mode = mode || (async () => ({ effective: 'pilot', killSwitch: false, approvalActor: 'operator', version: 3 }));
  return { s, target, conversation, writes, suppressions, sent, intelligence };
}

test('outreach uses the exact inbound sender and does not answer a newer or already answered turn', async () => {
  const { s, writes, sent } = dialogue('Yes', { extra: [{ id: 'newer', direction: 'inbound', body_text: 'Sorry, one moment.' }] });
  for (const id of ['expired', 'pitch']) assert.equal((await s.processReply({ conversationId: 'thread', messageId: id })).reason, 'reply_missing');
  assert.equal((await s.processReply({ conversationId: 'thread', messageId: 'inbound' })).reason, 'outreach_reply_superseded');
  const forged = dialogue('Yes', { sender: 'other@example.com' });
  assert.equal((await forged.s.processReply({ conversationId: 'thread', messageId: 'inbound' })).reason, 'outreach_reply_not_correlated');
  const controlled = dialogue('Yes', { workflow: 'outreach_guest_article_test' });
  assert.equal((await controlled.s.processReply({ conversationId: 'thread', messageId: 'inbound' })).reason, 'outreach_reply_not_correlated');
  assert.equal(writes.length + sent.length + forged.writes.length + controlled.writes.length, 0);
});

test('older explicit opt-out stops outreach, but quoted copy and thanks do not trigger a send or suppression', async () => {
  const stop = dialogue('Please remove me from your list.\n\nOn Mon, John wrote:\n> My pitch',
    { extra: [{ id: 'newer', direction: 'inbound', body_text: 'Received.' }] });
  assert.equal((await stop.s.processReply({ conversationId: 'thread', messageId: 'inbound' })).suppressed, true);
  assert.equal(stop.suppressions[0]?.email, 'editor@example.com');
  const ack = dialogue('Thanks!\n\n-----Original Message-----\nNo thanks; unsubscribe.');
  assert.equal((await ack.s.processReply({ conversationId: 'thread', messageId: 'inbound' })).category, 'acknowledgement');
  assert.equal(ack.suppressions.length + ack.sent.length + stop.sent.length, 0);
});

test('controlled or assessment mode blocks legacy thread replies before transport', async () => {
  for (const effective of ['disabled', 'assessment', 'controlled_test', 'suspended']) {
    const { s, sent } = dialogue('Yes', { mode: async () => ({ effective, killSwitch: false, approvalActor: 'operator', version: 3 }) });
    assert.equal((await s.processReply({ conversationId: 'thread', messageId: 'inbound' })).reason, 'dispatch_disabled');
    assert.equal(sent.length, 0);
  }
});

test('verified pilot thread answers an explicit question with reviewed dialogue context', async () => {
  const calls = [];
  const { s, sent, intelligence } = dialogue('Could I see the structure before the full draft?', { models: async (route, input) => {
    calls.push([route, JSON.parse(input.messages.at(-1).content)]);
    return calls.length === 1 ? { category: 'question', confidence: 0.95 }
      : calls.length === 2 ? { body: 'Yes, I can share a short outline first.' } : { passed: true };
  } });
  assert.equal((await s.processReply({ conversationId: 'thread', messageId: 'inbound' })).replied, true);
  assert.equal(calls[1][1].priorMessage, 'I can share a short outline before writing the full draft.');
  assert.equal(calls[2][0], 'commsHubOutreachArticleReview');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].idempotencyKey, outreachExactTurnKey('thread', 'inbound'));
  assert.deepEqual(sent[0].recipients, ['editor@example.com']);
  assert.equal(intelligence.decisions.length, 2);
  assert.ok(intelligence.decisions.some(({ proposedAction }) => proposedAction === 'outreach_reply'));
  assert.ok(intelligence.outcomes.some(({ eventType }) => eventType === 'reply_classified'));
  assert.ok(intelligence.outcomes.some(({ eventType }) => eventType === 'delivery_accepted'));
});

test('low confidence or failed independent answer QA never sends', async () => {
  for (const outputs of [
    [{ category: 'question', confidence: 0.5 }],
    [{ category: 'positive', confidence: 1 }],
    [{ category: 'question', confidence: 0.95 }, { body: 'I can guarantee your project launch this month.' }, { passed: false }],
  ]) {
    let i = 0;
    const { s, sent, writes } = dialogue('Can you answer my question?', { models: async () => outputs[i++] });
    const result = await s.processReply({ conversationId: 'thread', messageId: 'inbound' });
    assert.equal(result.escalated, true);
    assert.equal(sent.length, 0);
    assert.equal(writes.at(-1).state, 'reply_review_required');
    assert.equal(writes.at(-1).metadata.proposedTitle, 'A practical AI guide');
  }
});

test('send handoff rechecks the exact mode version, suppression and latest inbound', async () => {
  const { s, target, conversation, suppressions, sent } = dialogue('Yes');
  const options = { idempotencyKey: 'reply:inbound', replyMessageId: 'inbound' };
  let calls = 0;
  s.controls.mode = async () => ({ effective: 'pilot', killSwitch: false, approvalActor: 'operator', version: ++calls });
  await assert.rejects(s.sendThreadReply(target, 'I can share an outline.', options), /handoff denied/);
  s.controls.mode = async () => ({ effective: 'pilot', killSwitch: false, approvalActor: 'operator', version: 9 });
  conversation.messages.push({ id: 'newer', direction: 'inbound', body_text: 'No thanks.' });
  await assert.rejects(s.sendThreadReply(target, 'I can share an outline.', options), /handoff denied/);
  conversation.messages.pop();
  s.context.emailService.send = async (request) => {
    suppressions.push({ email: target.email });
    assert.equal(await request.beforeProviderHandoff(), false);
    return { skipped: true };
  };
  await s.sendThreadReply(target, 'I can share an outline.', options);
  assert.equal(sent.length, 0);
});
