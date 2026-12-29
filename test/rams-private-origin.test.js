import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_RAMS_BASE_URL, ROLLBACK_RAMS_BASE_URL, ramsOrigin } from "../audits/utils/ramsOrigin.js";
import { getWebsiteAuditReadiness } from "../audits/utils/websiteAuditReadiness.js";
const origin="http://rams.fixture-app.internal:8000";
const mesh={RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:origin};
test("missing origin never implicitly selects a public destination",()=>{
  assert.throws(()=>ramsOrigin({}),/RAMS/);
  assert.equal(ramsOrigin({},{allowEmpty:true}),"");
  assert.equal(ramsOrigin({RMS_BASE_URL:"https://sage.example/"}),"https://sage.example");
});
test("private mode is scoped to the provisioned RAMS mesh origin with no fallback",()=>{
  assert.equal(ramsOrigin(mesh),origin);
  assert.equal(ramsOrigin({...mesh,RMS_BASE_URL:origin}),origin);
  for(const env of [
    {RAMS_PRIVATE_MESH:"true"},
    {RAMS_BASE_URL:origin},
    {...mesh,RMS_BASE_URL:"https://public.example"},
    ...["http://rams.fixture-app.internal:8001","http://other.fixture-app.internal:8000",
      "http://rams.fixture-app.internal.evil.test:8000","https://sage.example",
      "http://user:pass@rams.fixture-app.internal:8000",origin+"/path",origin+"?x=1",
      origin+"#x","http://127.0.0.1:8000"].map(value=>({...mesh,RAMS_BASE_URL:value})),
  ]) assert.throws(()=>ramsOrigin(env),/RAMS/);
});
test("readiness refuses invalid private settings rather than reflecting unsafe destination",()=>{
  const result=getWebsiteAuditReadiness({RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:"http://rams.bad.example"});
  assert.equal(result.ready,false);
  assert.equal(result.ramsBaseUrl,"");
  assert.ok(result.checks.some(c=>c.name==="rams_base_url"&&!c.ok));
});


test("production defaults require exact private origin and explicit temporary rollback",()=>{
  const prod={NODE_ENV:"production",RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:DEFAULT_RAMS_BASE_URL};
  assert.equal(ramsOrigin(prod),DEFAULT_RAMS_BASE_URL);
  assert.equal(ramsOrigin({...prod,RMS_BASE_URL:DEFAULT_RAMS_BASE_URL}),DEFAULT_RAMS_BASE_URL);
  const rollback={NODE_ENV:"production",RAMS_PRIVATE_MESH:"false",RAMS_BASE_URL:ROLLBACK_RAMS_BASE_URL};
  assert.equal(ramsOrigin(rollback),ROLLBACK_RAMS_BASE_URL);
  assert.equal(ramsOrigin({...rollback,RMS_BASE_URL:ROLLBACK_RAMS_BASE_URL}),ROLLBACK_RAMS_BASE_URL);
  for(const env of [
    {NODE_ENV:"production"},
    {NODE_ENV:"production",RAMS_PRIVATE_MESH:"false"},
    {NODE_ENV:"production",RAMS_BASE_URL:ROLLBACK_RAMS_BASE_URL},
    {NODE_ENV:"production",RAMS_PRIVATE_MESH:"false",RMS_BASE_URL:ROLLBACK_RAMS_BASE_URL},
    {...prod,RAMS_BASE_URL:ROLLBACK_RAMS_BASE_URL},{...prod,RAMS_BASE_URL:origin},
    {...prod,RMS_BASE_URL:ROLLBACK_RAMS_BASE_URL},{...prod,RAMS_PRIVATE_MESH:"false"},
    {...rollback,RAMS_BASE_URL:"https://untrusted.example"},{...rollback,RMS_BASE_URL:"https://untrusted.example"},
    {...rollback,RAMS_PRIVATE_MESH:""}, {...rollback,RAMS_PRIVATE_MESH:"0"},
  ]) {
    assert.throws(()=>ramsOrigin(env),/RAMS/);
    assert.throws(()=>ramsOrigin(env,{allowEmpty:true}),/RAMS/);
  }
});

test("deployed defaults and curated templates select the same native route; explicit rollback survives defaults",async()=>{
  const { readFileSync }=await import("node:fs");
  const { fileURLToPath }=await import("node:url");
  const { loadEnv }=await import("../config/loadEnv.js");
  for(const name of ["config/production.defaults.env", ".env.example", "env.template", "services/comms-hub/env.template"]){
    const content=readFileSync(new URL("../"+name,import.meta.url),"utf8");
    assert.ok(content.includes("RAMS_BASE_URL="+DEFAULT_RAMS_BASE_URL+"\nRAMS_PRIVATE_MESH=true\n"));
    assert.ok(!content.includes("RAMS_BASE_URL="+ROLLBACK_RAMS_BASE_URL));
  }
  const path=fileURLToPath(new URL("../config/production.defaults.env",import.meta.url));
  const localEnvPath=fileURLToPath(new URL("../config/nonexistent-private-fixture.env",import.meta.url));
  const empty={};loadEnv({env:empty,defaultEnvPath:path,localEnvPath});
  assert.equal(empty.NODE_ENV,"production");
  assert.equal(ramsOrigin(empty),DEFAULT_RAMS_BASE_URL);
  const rollback={RAMS_PRIVATE_MESH:"false",RAMS_BASE_URL:ROLLBACK_RAMS_BASE_URL};
  loadEnv({env:rollback,defaultEnvPath:path,localEnvPath});
  assert.equal(ramsOrigin(rollback),ROLLBACK_RAMS_BASE_URL);
  const partial={RAMS_PRIVATE_MESH:"false"};loadEnv({env:partial,defaultEnvPath:path,localEnvPath});
  assert.throws(()=>ramsOrigin(partial),/RAMS/);
});
