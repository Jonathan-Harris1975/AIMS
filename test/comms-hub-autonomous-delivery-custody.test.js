import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {validateStatement} from '../workers/comms-hub-data-plane/worker.js';
import {loadCommsHubConfig} from '../services/comms-hub/config.js';
import {COMMS_HUB_REQUIRED_MIGRATIONS} from '../services/comms-hub/migrations/manifest.js';
import {CommsHubRepository} from '../services/comms-hub/repositories/commsRepository.js';
import {CommsOperationsRepository} from '../services/comms-hub/repositories/commsOperationsRepository.js';
import {CommsAiRepository} from '../services/comms-hub/repositories/commsAiRepository.js';
import {CommsHubAuditService} from '../services/comms-hub/auditService.js';
import {CommsHubAiWorkflowService} from '../services/comms-hub/aiWorkflowService.js';
import {CommsHubGovernanceService} from '../services/comms-hub/governanceService.js';
import {CommsHubWorkflowEngineService} from '../services/comms-hub/workflowEngineService.js';
import {CommsHubEmailService} from '../services/comms-hub/emailService.js';
import {CommsHubFormProcessingService} from '../services/comms-hub/formProcessingService.js';
import {CommsHubReplyDeliveryService} from '../services/comms-hub/replyDeliveryService.js';
import {CommsHubDelayedActionWorker} from '../services/comms-hub/workers/delayedActionWorker.js';
import {CommsHubChatService} from '../services/comms-hub/chatService.js';

globalThis.fetch=async()=>{throw new Error('Synthetic acceptance: external network denied')};
const actualDefaults=Object.fromEntries(readFileSync(new URL('../config/production.defaults.env',import.meta.url),'utf8')
  .split(/\r?\n/).map(s=>s.match(/^([A-Z_0-9]+)=(.*)$/)).filter(Boolean).map(x=>[x[1],x[2]]));
class D1{
  db=new DatabaseSync(':memory:');
  constructor(){
    for(const m of COMMS_HUB_REQUIRED_MIGRATIONS)this.db.exec(readFileSync(new URL('../services/comms-hub/migrations/'+m+'.sql',import.meta.url),'utf8'));
    this.db.exec("UPDATE comms_hub_audit_forward_head SET started_at='2026-12-30T00:00:00.000Z'");
  }
  query(sql,params=[]){return {success:true,results:this.db.prepare(validateStatement({sql,params}).sql).all(...params)}}
  batch(items){this.db.exec('BEGIN');try{const out=items.map(i=>this.query(i.sql,i.params||[]));this.db.exec('COMMIT');return out}catch(error){this.db.exec('ROLLBACK');throw error}}
}
function context(){
 const fixtureKeys = ("D1_UUID D1_API_KEY JOTFORM_API_KEY R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY ZERNIO_META_API_KEY " +
   "ZERNIO_META_WEBHOOK_SECRET COMMS_HUB_D1_PROXY_TOKEN ZERNIO_VIDEO_API_KEY ZERNIO_VIDEO_WEBHOOK_SECRET CLOUDFLARE_AI_SEARCH_API_TOKEN " +
   "COMMS_HUB_ATTACHMENT_SCANNER_TOKEN ONECOM_INFO_PASSWORD ONECOM_ADMIN_PASSWORD ONECOM_NEWSLETTER_PASSWORD COGNIPAL_WEBHOOK_SECRET").split(" ");
 const d1 = new D1();
 const config = loadCommsHubConfig({...actualDefaults,...Object.fromEntries(fixtureKeys.map(k=>[k,"synthetic-fixture-only"]))});
 const receipts=[], messages={id:null};
 const ctx={d1,config,repository:new CommsHubRepository(d1),operationsRepository:new CommsOperationsRepository(d1),aiRepository:new CommsAiRepository(d1),
 quarantineService:{async quarantine(x){console.log("test quarantine",x.errorCode,x.errorMessage);return x}}, notificationService:{async create(v){assert.equal(v.emailRequested,false); return v}},
 oneComMail:{async sendMessage(v){assert.ok(v.to.every(s=>s.endsWith('@example.invalid')));
   const messageId='<synthetic-'+(receipts.length+1)+'@example.invalid>';receipts.push({kind:'smtp',messageId});return{messageId,responseCode:250,accepted:v.to,dsnRequested:false}}},
 aiSearch:{async searchApproved(){return[{indexId:'jonathan_harris_online',sourceReference:'https://jonathan-harris.online/',title:'Practical AI literacy',
    excerpt:'A small measurable workflow with human review helps people verify the output of AI.',score:.98,contentSha256:'f'.repeat(64),metadata:{approved:true}}]}},
 };
 ctx.auditService=new CommsHubAuditService({repository:ctx.operationsRepository});
 ctx.governanceService=new CommsHubGovernanceService({context:ctx});
 ctx.workflowEngineService=new CommsHubWorkflowEngineService({context:ctx});
 ctx.emailService=new CommsHubEmailService({context:ctx});
 ctx.formProcessingService=new CommsHubFormProcessingService({context:ctx});
 ctx.replyDelivery=new CommsHubReplyDeliveryService({context:ctx});
 ctx.chatService=new CommsHubChatService({context:ctx});
 ctx.aiWorkflowService=new CommsHubAiWorkflowService({context:ctx,aiRequest:async route=>{
   const intent=messages.channel==='social'?'social_engagement':'general_enquiry';
   const data=route==='commsHubTriage'?{intent,confidence:.99,urgency:.05,commercialValue:.05,reputationalRisk:.03,customerImpact:.05,rationale:'Low-risk practical question'}:
      route==='commsHubModeration'?{sentiment:'neutral',abuseLabel:'none',confidence:.99,severity:0,rationale:'Safe',recommendedAction:'reply'}:
      route==='commsHubSummary'?{summary:'Practical AI question',unresolvedActions:[],sourceMessageIds:[messages.id],nextAction:'Answer with approved source',
        followUpNeeded:false,followUpReason:'',followUpHours:0}:
      {bodyText:'Start with a small measurable workflow, keep human review, and verify the output before using it.',evidenceSourceReferences:[]};
   return {content:JSON.stringify(data),providerId:'synthetic-model',model:'fixture',routeKey:route};
 }});
 return {ctx,d1,receipts,messages};
}
const question='What practical step should a small business take first when introducing AI?';
test('integrated exact email intake, AI draft, policy, delayed worker, mocked SMTP, receipt and audit',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-31T09:00:00Z')});
 const {ctx,d1,receipts,messages}=context();
 t.after(() => d1.db.close());
 const parsed={from:{address:'email@example.invalid',name:'Synthetic reader'},to:[{address:ctx.config.oneComEmailAddress}],cc:[],subject:'Practical AI',
   text:question,html:'',messageId:'<in-email@example.invalid>',inReplyTo:'',references:[],
   receivedAt:new Date().toISOString(),rawSha256:'a'.repeat(64),attachments:[]};
 const intake=await ctx.emailService.persistFetched({uid:1,parsed,automationEnabled:true});
 messages.id=intake.messageId;messages.channel='email';
 assert.equal((await ctx.repository.getConversation(intake.conversationId)).messages.length,1);
 const worker=new CommsHubDelayedActionWorker({context:ctx});
 await worker.runOnce({limit:1});
 const d=d1.db.prepare('SELECT id,status,due_at FROM comms_hub_delayed_actions WHERE action_type=\'reply_draft\'').get();
 assert.ok(d,'expected initial reply scheduling');
 assert.equal(receipts.length,0);
 t.mock.timers.setTime(Date.parse(d.due_at)+1);
 const record = ctx.auditService.record.bind(ctx.auditService);
 let failOnce = true;
 ctx.auditService.record = async (event) => {
   if (event.action === 'autonomous_reply_sent' && failOnce) {
     failOnce = false;
     throw new Error('Synthetic one-time audit persistence outage');
   }
   return record(event);
 };
 await worker.runOnce({limit:10});
 assert.equal(receipts.length,1);
 const recovery = d1.db.prepare("SELECT id,due_at FROM comms_hub_delayed_actions WHERE idempotency_key LIKE 'autonomous-audit-repair:%'").get();
 assert.ok(recovery, 'provider receipt survives audit failure and schedules exact receipt-only recovery');
 t.mock.timers.setTime(Date.parse(recovery.due_at)+1);
 await worker.runOnce({limit:10});

 assert.equal(receipts.length,1);
 const actions=d1.db.prepare('SELECT status,provider_message_id FROM comms_hub_channel_outbound_actions').all();
 assert.equal(actions.length,1);assert.equal(actions[0].status,'complete');assert.equal(actions[0].provider_message_id,receipts[0].messageId);
 const transcript=await ctx.repository.getConversation(intake.conversationId);
 assert.equal(transcript.messages.filter(x=>x.direction==='outbound').length,1);
 const audit=d1.db.prepare("SELECT action,object_type,outcome FROM comms_hub_audit_events WHERE conversation_id=? ORDER BY occurred_at").all(intake.conversationId);
 const count=await ctx.operationsRepository.countAutonomousSendsSince('full-email-low-risk','2026-12-31T00:00:00.000Z');
 assert.equal(audit.filter(x=>x.action==='autonomous_reply_sent').length,1,'actual accepted delayed delivery needs audit');
 assert.equal(count,1,'hourly policy must count delayed delivery');
});

test('atomic provider claim holds shared cap across concurrent channel and social custody', async t => {
  const {ctx, d1} = context();
  t.after(() => d1.db.close());
  const at = '2026-12-31T09:00:00.000Z';
  const later = '2026-12-31T10:00:01.000Z';
  const policyKey = 'full-email-low-risk';
  d1.db.prepare('UPDATE comms_hub_autonomous_reply_policies SET maximum_per_hour = 1 WHERE policy_key = ?').run(policyKey);
  d1.db.prepare('INSERT INTO comms_hub_contacts(id,created_at,updated_at) VALUES(?,?,?)').run('synthetic-contact', at, at);
  for (const [id, channel, provider] of [['synthetic-email','email','one.com'],['synthetic-social','facebook','zernio']]) {
    d1.db.prepare(`INSERT INTO comms_hub_conversations(id,channel,provider,workflow,status,contact_id,subject,source_reference,created_at,updated_at,last_message_at,metadata_json)
      VALUES(?,?,?,'synthetic','open','synthetic-contact','Synthetic',?, ?,?,?,'{}')`).run(id,channel,provider,id,at,at,at);
  }
  const claimEmail = () => ctx.operationsRepository.claimChannelOutboundAction({
    id:'action-email',idempotencyKey:'email-key',conversationId:'synthetic-email',channel:'email',actionType:'reply',
    requestSha256:'a'.repeat(64),at,autonomousCustody:{policyKey,draftId:'draft-email'},
  });
  const claimSocial = (now) => ctx.repository.claimOutboundAction({
    id:'action-social',idempotencyKey:'social-key',conversationId:'synthetic-social',family:'meta',platform:'facebook',actionType:'reply',
    requestSha256:'b'.repeat(64),now,autonomousCustody:{policyKey,draftId:'draft-social'},
  });
  const [email,social] = await Promise.allSettled([claimEmail(),claimSocial(at)]);
  assert.equal(email.status,'fulfilled');
  assert.equal(social.status,'rejected');
  assert.equal(social.reason.code,'autonomous_reply_rate_limited');
  await assert.rejects(claimSocial(later),{code:'autonomous_reply_rate_limited'},'in-flight custody never ages out');
  await ctx.operationsRepository.completeChannelOutboundAction({idempotencyKey:'email-key',providerMessageId:'smtp-synthetic',at});
  assert.equal((await claimEmail()).duplicate,true,'same completed scope is idempotent');
  await assert.rejects(claimSocial(at),{code:'autonomous_reply_rate_limited'});
  assert.equal((await claimSocial(later)).acquired,true);
  assert.equal(await ctx.operationsRepository.countAutonomousSendsSince(policyKey,'2026-12-31T09:00:01.000Z'),1);
});

import {processJotformIntake} from '../services/comms-hub/intakeService.js';
test('verified Jotform normal path to processed reply receipt',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-31T09:00:00Z')});
 const {ctx,d1,receipts,messages}=context();
 t.after(()=>d1.db.close());
 const formId='260281179574362',submissionId='900001';
 ctx.jotform={verifySubmission:async input=>{
   assert.equal(input.formId,formId);assert.equal(input.submissionId,submissionId);
   return {id:submissionId,form_id:formId,status:'ACTIVE',created_at:'2026-12-31 09:00:00',answers:{
    "1":{name:'fullName',text:'Name',type:'control_fullname',answer:{first:'Synthetic',last:'Reader'}},
    "2":{name:'email',text:'Email',type:'control_email',answer:'form@example.invalid'},
    "3":{name:'subject',text:'Subject',type:'control_textbox',answer:'Practical AI'},
    "4":{name:'message',text:'Message',type:'control_textarea',answer:question},
   }};
 }};
 const result=await processJotformIntake({envelope:{formID:formId,submissionID:submissionId},correlationId:'synthetic-form',context:ctx});
 messages.id=result.intake.messageId;messages.channel='form';
 const worker=new CommsHubDelayedActionWorker({context:ctx});
 t.mock.timers.setTime(Date.parse(result.formProcessingAction.due_at)+1);
 await worker.runOnce({limit:10});
 const d=d1.db.prepare("SELECT id,status,due_at FROM comms_hub_delayed_actions WHERE action_type='reply_draft'").get();
 assert.ok(d);
 t.mock.timers.setTime(Date.parse(d.due_at)+1);
 await worker.runOnce({limit:10});
 assert.equal(receipts.length,1);
 assert.equal(d1.db.prepare("SELECT count(*) n FROM comms_hub_audit_events WHERE action='autonomous_reply_sent'").get().n,1);
 assert.equal((await ctx.operationsRepository.getFormProcessing(result.intake.conversationId)).status,'replied');
 assert.equal((await ctx.repository.getConversation(result.intake.conversationId)).messages.filter(m=>m.direction==='outbound').length,1);
});

import {stableId} from '../services/comms-hub/domain/ids.js';
test('synthetic CogniPal visitor, local reply, sync, takeover, correction, and renewed human-owned turn hold',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-31T11:00:00Z')});
 const {ctx,d1,receipts,messages}=context();
 t.after(()=>d1.db.close());
 ctx.config={...ctx.config,intelligenceLedgerEnabled:true}; // synthetic opt-in only, no production configuration change
 const seed={sessionId:'synthetic-session',visitorId:'synthetic-visitor',websiteId:'jonathan-harris.online'};
 ctx.coginPal={readWebhook:async req=>({payload:req,nonce:'synthetic-'+(req.message?.id||'sync')})};
 const start={...seed,message:{id:'synthetic-msg-1',text:question}};
 messages.id=stableId('msg','chat',start.message.id);messages.channel='chat';
 const intake=await ctx.chatService.acceptWebhook(start);
 assert.equal(intake.messageId,messages.id);
 const worker=new CommsHubDelayedActionWorker({context:ctx});
 await worker.runOnce({limit:10});
 assert.equal(d1.db.prepare("SELECT count(*) n FROM comms_hub_audit_events WHERE action='autonomous_reply_sent'").get().n,1);
 const sync=await ctx.chatService.syncWebhook(seed);
 assert.equal(sync.exists,true);
 assert.ok(sync.messages.some(m=>m.direction==='outbound'));
 await assert.rejects(ctx.chatService.syncWebhook({...seed,visitorId:'unrelated-test'}),{code:'chat_session_visitor_mismatch'});
 // Queue normal new visitor activity, then take over before its due action can run.
 t.mock.timers.setTime(Date.parse('2026-12-31T11:00:30Z'));
 const queued={...seed,message:{id:'synthetic-msg-queued',text:'Could you explain one more detail?'}};
 messages.id=stableId('msg','chat',queued.message.id);
 await ctx.chatService.acceptWebhook(queued);
 await ctx.chatService.takeover({conversationId:intake.conversationId,mode:'human',actor:'synthetic-operator'});
 const held=await worker.runOnce({limit:10});
 assert.equal(held.results[0].result.reason,'human_assigned');
 assert.equal(d1.db.prepare("SELECT count(*) n FROM comms_hub_audit_events WHERE action='autonomous_reply_sent'").get().n,1);
 // New autonomous handoff must be rejected independently of the AI worker.
 await assert.rejects(ctx.chatService.send({conversationId:intake.conversationId,message:'Synthetic forbidden reply',
   idempotencyKey:'synthetic-forbidden',autonomousCustody:{draftId:'synthetic-draft',policyKey:'full-chat-low-risk'}}),
   {code:'autonomous_reply_human_assigned'});
 await assert.rejects(ctx.operationsRepository.claimChannelOutboundAction({
   id:'synthetic-atomic-post-takeover', idempotencyKey:'synthetic-atomic-post-takeover', conversationId:intake.conversationId,
   channel:'chat', actionType:'reply', requestSha256:'c'.repeat(64),
   autonomousCustody:{draftId:'synthetic-draft',policyKey:'full-chat-low-risk'},
 }), {code:'autonomous_reply_rate_limited'});
 const manual=await ctx.chatService.send({conversationId:intake.conversationId,message:'Synthetic operator reply',idempotencyKey:'synthetic-operator'});
 assert.equal(manual.duplicate,false);

 assert.equal((await ctx.chatService.syncWebhook(seed)).humanConnected,true);
 const correction=await ctx.operationsRepository.recordLatestIntelligenceCorrectionForConversation({
   conversationId:intake.conversationId,correctionId:stableId('cor','synthetic-correction'),category:'tone',correctionType:'edited',actorRole:'operator',
 });
 assert.ok(correction);
 t.mock.timers.setTime(Date.parse('2026-12-31T11:01:00Z'));
 const next={...seed,message:{id:'synthetic-msg-2',text:'Thank you. Could you clarify the next step?'}};
 messages.id=stableId('msg','chat',next.message.id);
 await ctx.chatService.acceptWebhook(next);
 await worker.runOnce({limit:10});
 assert.equal(d1.db.prepare("SELECT count(*) n FROM comms_hub_audit_events WHERE action='autonomous_reply_sent'").get().n,1);
 assert.equal(receipts.length,0);
});
