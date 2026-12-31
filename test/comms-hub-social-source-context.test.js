import test from "node:test";
import assert from "node:assert/strict";
import { stableId } from "../services/comms-hub/domain/ids.js";
import { ensureSocialPostContext } from "../services/comms-hub/socialPostContextService.js";
import { buildLiveContentContext } from "../services/comms-hub/liveContentAwarenessService.js";

const family = "meta", platform = "facebook", account = "synthetic-account", post = "native-post", root = "root-comment", comment = "child-comment";
const providerThread = `${post}:${root}`;
const conversationId = stableId("cnv", "zernio", family, platform, account, providerThread);
const threadId = stableId("sth", "zernio", family, platform, "comment", account, providerThread);
const messageId = stableId("msg", "zernio", family, platform, account, comment);
const source = { postId: post, title: "Synthetic Source", text: "The exact approved post describes a measured workflow.", permalink: "https://example.invalid/post" };
function fixture() {
  return {
    id: conversationId,
    provider: "zernio",
    channel: "social_comment",
    workflow: "social_comment_moderation",
    source_reference: `zernio:${family}:${platform}:comment:${account}:${providerThread}`,
    metadata_json: {provider:"zernio", credentialFamily:family, platform, accountId:account, threadType:"comment"},
    socialThread: {
      id:threadId, credential_family:family, platform, thread_type:"comment", account_id:account,
      provider_thread_id:providerThread, provider_post_id:post, root_comment_id:root,
      metadata_json:{postContext:{...source}},
    },
    messages:[{id:messageId, direction:"inbound", provider_message_id:`zernio:${family}:${platform}:${account}:${comment}`,
      body_text:"How?", metadata_json:{parentId:root, postContext:{postId:post, title:null, text:null, permalink:null}}}],
  };
}
const options={editorialLedger:{events:[]}, zernioState:{quiz:{scheduled:[]}}, now:new Date("2026-12-31T12:00:00Z")};
function offline() {
  let calls=0, writes=0;
  return { context:{zernio:{meta:{async listCommentedPosts(){calls++;return {data:[],pagination:{hasMore:false}};}}},
    repository:{async mergeSocialPostContext(){writes++;}}}, calls:()=>calls, writes:()=>writes };
}
test("exact sparse comment fallback recovers stored source and model grounding without provider reads or writes",async()=>{
  const c=fixture(), o=offline();
  const guard=await ensureSocialPostContext({context:o.context,conversation:c});
  assert.equal(guard.available,true);
  assert.equal(guard.context.text,source.text);
  const grounding=await buildLiveContentContext(c,options);
  assert.equal(grounding.exactPost.text,source.text);
  assert.equal(grounding.exactPost.sourceReference,source.permalink);
  assert.equal(o.calls(),0);
  assert.equal(o.writes(),0);
});
test("sparse fallback remains held when exact identity fails",async()=>{
  for(const mutate of [
    c=>c.id="wrong",c=>c.source_reference="wrong",c=>c.metadata_json.accountId="wrong",
    c=>c.socialThread.id="wrong",c=>c.socialThread.root_comment_id="other",
    c=>c.messages[0].id="wrong",c=>c.messages[0].provider_message_id="zernio:video:facebook:synthetic-account:child-comment",
    c=>c.messages[0].metadata_json.parentId="other",c=>c.messages[0].metadata_json.postContext.postId=null,
    c=>c.socialThread.metadata_json.postContext.postId="another-post",c=>c.messages[0].metadata_json.postContext.id="another-post",
    c=>c.socialThread.metadata_json.postContext.platformPostId="another-post",
  ]){
    const c=fixture(),o=offline();mutate(c);
    const guard=await ensureSocialPostContext({context:o.context,conversation:c});
    assert.equal(guard.available,false);
    const grounding=await buildLiveContentContext(c,options);
    assert.notEqual(grounding.exactPost?.text,source.text);
    assert.equal(o.calls(),1);
    assert.equal(o.writes(),0);
  }
});
test("a usable latest source remains authoritative, and ordinary DM selection is unchanged",async()=>{
  const c=fixture(),o=offline();c.messages[0].metadata_json.postContext.text="Latest exact content.";
  assert.equal((await ensureSocialPostContext({context:o.context,conversation:c})).context.text,"Latest exact content.");
  assert.equal((await buildLiveContentContext(c,options)).exactPost.text,"Latest exact content.");
  const dm=fixture();dm.socialThread.thread_type="dm";dm.channel="social_dm";
  const guard=await ensureSocialPostContext({context:o.context,conversation:dm});
  assert.equal(guard.required,false);
  assert.equal(guard.available,false);
  assert.equal(o.calls(),0);
});
