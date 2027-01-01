import test from "node:test";
import assert from "node:assert/strict";
import { checkWeekendMaintenance } from "../services/newsletter/engine/weekendMaintenance.js";
import { readSageGithub, readSageOwnFeed, OWN_FEEDS } from "../services/shared/sage-read-egress.js";
import { fetchLatestPodcastEpisode } from "../services/zernio/utils/podcastRssFeed.js";
const key="g".repeat(43), feedKey="f".repeat(43);
const env={AIMS_GITHUB_READ_EGRESS_MODE:"sage",AIMS_GITHUB_READ_CALLER_TOKEN:key,AIMS_PUBLIC_FEED_EGRESS_MODE:"sage",AIMS_PUBLIC_FEED_CALLER_TOKEN:feedKey};
test("existing newsletter maintenance gate reads all eight repositories through SAGE and holds on denied/incomplete",async()=>{
 for(const failed of [false,true]){
 let n=0;const result=await checkWeekendMaintenance({env,token:"legacy",fetcher:async (url,opts)=>{
   n++;assert.match(url,/^https:\/\/sage\.jonathan-harris\.online\/v1\/egress\/aims\/github\/maintenance\//);assert.equal(opts.headers.authorization,"Bearer "+key);
   return failed?new Response("",{status:503}):Response.json({total_count:1,workflow_runs:[{id:1,name:"CI",path:".github/workflows/ci.yml"}]});
 }});
 assert.equal(n,8);assert.equal(result.ok,!failed);assert.equal(result.busy,!failed);
 }
});
test("fixed website issue read, alternate repo and shared identity denied, incomplete result held",async()=>{
 const actual=await readSageGithub("issue170",{env,fetcher:async url=>{
   assert.match(url,/\/github\/website-issue-170$/);
   return Response.json({number:170,state:"closed",updated_at:"2026-12-31T00:00:00Z",body:"proof"});
 }});
 assert.equal(actual.number,170);
 for(const options of [{repository:"Other",env},{repository:"AIMS",env:{...env,OTHER_TOKEN:key}}]) await assert.rejects(readSageGithub("maintenance",{...options,fetcher:()=>assert.fail("network")}));
 await assert.rejects(readSageGithub("maintenance",{env,repository:"AIMS",fetcher:async()=>Response.json({total_count:2,workflow_runs:[]})}));
});
test("published podcast parser uses selected fixed SAGE feed, rejects custom URL with zero calls",async()=>{
 const xml='<?xml version="1.0"?><rss version="2.0"><channel><title>Proof</title>' +
   '<item><title>Episode</title><link>https://example.invalid/ep</link>' +
   '<pubDate>Thu, 31 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>';
 const result=await fetchLatestPodcastEpisode({env,fetchImpl:async(url,opts)=>{
   assert.equal(url,"https://sage.jonathan-harris.online/v1/egress/aims/feed/podcast");
   assert.equal(opts.headers.authorization,"Bearer "+feedKey);
   return new Response(xml,{headers:{"content-type":"application/rss+xml"}});
 }});
 assert.equal(result.title,"Episode");
 await assert.rejects(fetchLatestPodcastEpisode({env,feedUrl:"https://evil.invalid/feed",fetchImpl:()=>assert.fail("network")}));
 const blog=await readSageOwnFeed("social_blog",{source:OWN_FEEDS.social_blog,cacheBustKey:"2027-01-01-1798760000000",env,fetcher:async url=>{
   assert.match(url,/\/feed\/social_blog\?fresh=2027-01-01-1798760000000$/);
   return new Response("<rss/>",{headers:{"content-type":"application/rss+xml"}});
 }});
 assert.equal(blog,"<rss/>");
 await assert.rejects(readSageOwnFeed("social_blog",{source:OWN_FEEDS.social_blog,cacheBustKey:"https://evil.invalid",env,fetcher:()=>assert.fail("network")}));
});

test("legacy podcast RSS uses only the fixed owned feed and refuses redirects", async () => {
 const env={AIMS_PUBLIC_FEED_EGRESS_MODE:"legacy"};
 let calls=0;
 const fetchImpl=async (url,opts)=>{
   calls++;
   assert.equal(url,OWN_FEEDS.podcast);
   assert.equal(opts.redirect,"manual");
   return new Response("<rss/>",{status:302,headers:{location:"https://evil.invalid/feed"}});
 };
 for(const feedUrl of ["http://127.0.0.1/feed","https://evil.invalid/feed","https://podcast-rss-feeds.jonathan-harris.online/turing-torch.xml?x=1"]){
   await assert.rejects(fetchLatestPodcastEpisode({env,feedUrl,fetchImpl}));
   assert.equal(calls,0,"unapproved URL must not reach the fetch implementation");
 }
 await assert.rejects(fetchLatestPodcastEpisode({env,feedUrl:OWN_FEEDS.podcast,fetchImpl}));
 assert.equal(calls,1);
});
