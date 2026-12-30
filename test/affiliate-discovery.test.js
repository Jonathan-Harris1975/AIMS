import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createImpactClient } from "../services/affiliate/impact.js";
import { runAffiliateSync } from "../services/affiliate/catalogue.js";
import { discoveryStatus } from "../services/affiliate/discovery.js";

const DAY = 86400000;
const NOW = Date.parse("2026-12-30T00:00:00Z");
const UD = { AdvertiserName: "Udemy", AdvertiserUrl: "https://www.udemy.com/", ContractStatus: "Active",
  CampaignId: "1", AllowsDeeplinking: true, DeeplinkDomains: ["www.udemy.com"], TrackingLink: "https://trk.udemy.com/test" };
const OTHER = { AdvertiserName: "New partner", ContractStatus: "Active", CampaignId: "2", AllowsDeeplinking: true };
const BOOKS = Array.from({length: 8}, (_,i) => ({ebookId: i+1,title: "Python programming " + (i+1),bookUrl: "https://jonathan-harris.online/ebooks/book-"+i+"/"}));
const item = { CampaignId: "1", CatalogId: "10", Id: "10-20", Name: "Python programming course",
  Description: "Learn Python", Url: "https://tracker.invalid/private-publisher-id", Manufacturer: "Unverified instructor", Numeric1: "4.9" };
const schemas = ["001_catalogue.sql","002_discovery.sql"].map(file => readFileSync(new URL("../services/affiliate/migrations/"+file,import.meta.url),"utf8"));
function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON");
  for (const schema of schemas) sqlite.exec(schema);
  sqlite.exec("INSERT INTO affiliate_programs(provider,network,approval_status) VALUES ('udemy','impact','reported_approved')");
  return { sqlite, async query(sql, params=[]) {
    const st = sqlite.prepare(sql);
    if (/^\s*SELECT/i.test(sql) || /\bRETURNING\b/i.test(sql)) return {results: st.all(...params)};
    return {results:[],meta:{changes:st.run(...params).changes}};
  } };
}
function simulatedClient({programmes=[UD,OTHER], catalogues=[{Id:"10",CampaignId:"1"},{Id:"20",CampaignId:"2"}], items=[item], failSearch=false}={}) {
  const requests=[];
  const impact=createImpactClient({sid:"fixture-sid",token:"fixture-token", fetchImpl:async(raw,init) => {
    const url=new URL(raw);
    requests.push({path:url.pathname,params:url.searchParams});
    assert.equal(url.origin,"https://api.impact.com");
    assert.equal(init.method,"GET");
    assert.equal(init.redirect,"error");
    let body,status=200;
    if (url.pathname.endsWith("/Campaigns")) body={Campaigns:programmes};
    else if (url.pathname.endsWith("/Catalogs")) body={Catalogs:catalogues};
    else if (url.pathname.endsWith("/ItemSearch")) {
      assert.equal(url.searchParams.get("PageSize"),"20");
      assert.equal(url.searchParams.get("Page"),"1");
      assert.ok(url.searchParams.get("Keyword"));
      body={Items:items};
      if (failSearch) status=429;
    } else assert.fail("Unexpected request");
    return new Response(JSON.stringify(body),{status});
  }});
  return {impact,requests};
}
function run(db,impact,now=NOW,options={}) {
  return runAffiliateSync({db,impact,listBooks:async()=>BOOKS,now:()=>now,id:()=>String(now),
    fetchImpl:async()=>{assert.fail("Unexpected external landing page request");},...options});
}
test("default-off worker leaves new discovery untouched; phase 1 still reconciles books", async()=>{
  const db=fixture(); const {impact,requests}=simulatedClient();
  await run(db,impact);
  assert.equal(requests.length,1);
  assert.equal((await discoveryStatus(db)).research_candidates,0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_ebooks").get().n,8);
});
test("scheduled entry point uses bounded GETs, new partner snapshots, safe research observations and rotates books",async()=>{
  const db=fixture();
  let {impact,requests}=simulatedClient({items:[item,{...item,Id:"foreign",CampaignId:"99"},
    {...item,Id:"wrong-cat",CatalogId:"20"}, {...item,Id:"not-course",Name:"Python cable",Description:"Cable"}]});
  const first=await run(db,impact,NOW,{discoveryEnabled:true});
  assert.equal(first.discovery.status,"bounded_observation_completed");
  assert.equal(requests.length,8);
  const summary=await discoveryStatus(db);
  assert.equal(summary.observed_active_programmes,2);
  assert.equal(summary.programme_review_pending,1);
  assert.equal(summary.books_observed,6);
  assert.equal(summary.research_candidates,6);
  const candidates=db.sqlite.prepare("SELECT * FROM affiliate_discovery_candidates").all();
  assert.equal(candidates.length,6);
  assert.doesNotMatch(JSON.stringify(candidates), /tracker|private-publisher|instructor|4\.9/);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_courses").get().n,0);
  db.sqlite.exec("UPDATE affiliate_discovery_candidates SET review_status='reviewed' WHERE ebook_id=1");
  ({impact,requests}=simulatedClient({programmes:[UD],items:[{...item,Name:"Python course changed"}]}));
  const second=await run(db,impact,NOW+DAY,{discoveryEnabled:true});
  assert.equal(second.discovery.status,"bounded_observation_completed");
  assert.equal((await discoveryStatus(db)).books_observed,8);
  assert.equal(db.sqlite.prepare("SELECT observation_status FROM affiliate_discovery_programmes WHERE campaign_id='2'").get().observation_status,"not_observed_active");
  assert.equal(db.sqlite.prepare("SELECT title FROM affiliate_discovery_candidates WHERE ebook_id=1").get().title,item.Name);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_candidates").get().n,8);
});
test("pending or uncertain queue and protective pause prevent discovery",async()=>{
  for (const status of ["pending","uncertain"]) {
    const db=fixture();
    db.sqlite.prepare(`INSERT INTO affiliate_courses(course_id,provider,canonical_url,title,creator,link_status,availability_checked_at)
      VALUES ('x','udemy','https://www.udemy.com/course/x/','x','x',?,?)`).run(status,new Date(NOW).toISOString());
    const {impact,requests}=simulatedClient();
    // Pending queue takes original programme/link path (mock no mutation), not discovery.
    impact.createCourseLink=async()=> "https://trk.udemy.com/generated";
    await run(db,impact,NOW,{discoveryEnabled:true});
    assert.equal(requests.length,1);
  }
  const db=fixture(); const {impact,requests}=simulatedClient();
  db.sqlite.prepare("INSERT INTO affiliate_sync_state(state_key,state_value) VALUES ('impact_paused_until',?)").run(new Date(NOW+DAY).toISOString());
  await run(db,impact,NOW,{discoveryEnabled:true});
  assert.equal(requests.length,0);
});
test("catalogue 429 preserves pause, no provider POST and no false completion",async()=>{
  const db=fixture(); const {impact,requests}=simulatedClient({failSearch:true});
  const result=await run(db,impact,NOW,{discoveryEnabled:true});
  assert.equal(result.reason,"impact_cooldown");
  assert.equal(result.discovery.reason,"impact_http_429");
  assert.equal(requests.length,3);
  const summary=await discoveryStatus(db);
  assert.equal(summary.lastSuccess,"");
  assert.equal(summary.research_candidates,0);
  assert.ok(Date.parse(db.sqlite.prepare("SELECT state_value FROM affiliate_sync_state WHERE state_key='impact_paused_until'").get().state_value)>NOW);
});
test("malformed programme snapshot does not mark previous partner absent",async()=>{
  const db=fixture(); let {impact}=simulatedClient();
  await run(db,impact,NOW,{discoveryEnabled:true});
  ({impact}=simulatedClient({programmes:[UD,{...UD,CampaignId:"not-numeric"}]}));
  const result=await run(db,impact,NOW+DAY,{discoveryEnabled:true});
  assert.equal(result.discovery.reason,"impact_discovery_invalid_programmes");
  assert.equal(db.sqlite.prepare("SELECT observation_status FROM affiliate_discovery_programmes WHERE campaign_id='2'").get().observation_status,"observed_active");
});

test("new leads rotate oldest pending at capacity and retain evidence, never reviewed/dismissed", async()=>{
  const db=fixture(); let {impact}=simulatedClient();
  await run(db,impact,NOW,{discoveryEnabled:true});
  const add=db.sqlite.prepare(`INSERT INTO affiliate_discovery_candidates
    (ebook_id,campaign_id,catalog_id,item_id,title,evidence_terms,first_seen_at,last_seen_at,review_status)
    VALUES (1,'1','10',?,'Retained evidence','[]',?,?,?)`);
  const older=new Date(NOW-DAY*30).toISOString();
  for(let i=0;i<19;i++) add.run("stale-"+String(i).padStart(2,"0"),older,older,"pending");
  for(let i=0;i<20;i++) add.run("reviewed-"+i,older,older,"reviewed");
  add.run("dismissed",older,older,"dismissed");
  ({impact}=simulatedClient({items:[{...item,Id:"new-item"}]}));
  await run(db,impact,NOW+DAY,{discoveryEnabled:true});
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_candidates WHERE ebook_id=1 AND review_status='pending'").get().n,20);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_candidates WHERE ebook_id=1 AND review_status='reviewed'").get().n,20);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_candidates WHERE ebook_id=1 AND review_status='dismissed'").get().n,1);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_candidates WHERE ebook_id=1 AND item_id='new-item'").get().n,1);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_candidates WHERE ebook_id=1 AND item_id='stale-00'").get().n,0);
  const expired=db.sqlite.prepare("SELECT * FROM affiliate_discovery_expirations WHERE ebook_id=1").get();
  assert.equal(expired.item_id,"stale-00");
  assert.equal(expired.title,"Retained evidence");
  assert.equal(expired.reason,"pending_capacity_rotation");
  assert.equal((await discoveryStatus(db)).expired_pending_candidates,1);
  // Duplicate pending refresh should not rotate again; reviewed duplicate must not mutate.
  ({impact}=simulatedClient({items:[{...item,Id:"new-item"}, {...item,Id:"reviewed-1",Name:"Python course changed"}]}));
  await run(db,impact,NOW+2*DAY,{discoveryEnabled:true});
  assert.equal(db.sqlite.prepare("SELECT expired_pending_count FROM affiliate_discovery_retention WHERE ebook_id=1").get().expired_pending_count,1);
  assert.equal(db.sqlite.prepare("SELECT title FROM affiliate_discovery_candidates WHERE ebook_id=1 AND item_id='reviewed-1'").get().title,"Retained evidence");
  // Explicit recent evidence retention remains bounded while lifetime counter persists.
  for(let i=0;i<25;i++) add.run("fresh-"+i,new Date(NOW+3*DAY).toISOString(),new Date(NOW+3*DAY).toISOString(),"pending");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_expirations WHERE ebook_id=1").get().n,20);
  assert.equal(db.sqlite.prepare("SELECT expired_pending_count FROM affiliate_discovery_retention WHERE ebook_id=1").get().expired_pending_count,26);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_candidates WHERE ebook_id=1 AND review_status!='pending'").get().n,21);
});

test("a book with all reviewed/dismissed prior records still accepts new discoveries",async()=>{
  const db=fixture(); let {impact}=simulatedClient();
  await run(db,impact,NOW,{discoveryEnabled:true});
  db.sqlite.exec("UPDATE affiliate_discovery_candidates SET review_status='dismissed' WHERE ebook_id=1");
  const add=db.sqlite.prepare(`INSERT INTO affiliate_discovery_candidates
    (ebook_id,campaign_id,catalog_id,item_id,title,evidence_terms,first_seen_at,last_seen_at,review_status)
    VALUES (1,'1','10',?,'Reviewed evidence','[]',?,?,'reviewed')`);
  for(let i=0;i<20;i++) add.run("retained-"+i,new Date(NOW).toISOString(),new Date(NOW).toISOString());
  ({impact}=simulatedClient({items:[{...item,Id:"new-item"}]}));
  await run(db,impact,NOW+DAY,{discoveryEnabled:true});
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_candidates WHERE ebook_id=1").get().n,22);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_candidates WHERE ebook_id=1 AND item_id='new-item'").get().n,1);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_discovery_expirations WHERE ebook_id=1").get().n,0);
});

test("partial active-programme pagination must not remove observed partner", async()=>{
  const db=fixture(); const {impact}=simulatedClient();
  await run(db,impact,NOW,{discoveryEnabled:true});
  const requests=[];
  const incomplete=createImpactClient({sid:"fixture-sid",token:"fixture-token",fetchImpl:async(raw,init)=>{
    requests.push(raw);
    assert.equal(init.method,"GET");
    return new Response(JSON.stringify({Campaigns:[UD],"@nextpageuri":"/Mediapartners/fixture-sid/Campaigns?InsertionOrderStatus=Active"}));
  }});
  const result=await run(db,incomplete,NOW+DAY,{discoveryEnabled:true});
  assert.equal(result.reason,"impact_pagination_loop");
  assert.equal(requests.length,1);
  assert.equal(db.sqlite.prepare("SELECT observation_status FROM affiliate_discovery_programmes WHERE campaign_id='2'").get().observation_status,"observed_active");
});

test("42 pending courses use the existing bounded link queue, not discovery",async()=>{
  const db=fixture();
  const add=db.sqlite.prepare(`INSERT INTO affiliate_courses(course_id,provider,canonical_url,title,creator,availability_checked_at)
    VALUES (?,'udemy',?,'Course','Educator',?)`);
  for(let i=0;i<42;i++) add.run("course-"+i,"https://www.udemy.com/course/example-"+i+"/",new Date(NOW).toISOString());
  const {impact,requests}=simulatedClient();
  let writes=0;
  impact.createCourseLink=async()=> "https://trk.udemy.com/generated-"+(++writes);
  const result=await run(db,impact,NOW,{discoveryEnabled:true});
  assert.equal(result.generated,12);
  assert.equal(writes,12);
  assert.equal(requests.length,1);
  assert.equal((await discoveryStatus(db)).lastAttempt,"");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM affiliate_courses WHERE link_status='pending'").get().n,30);
});
