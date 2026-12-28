import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_RAMS_BASE_URL, ramsOrigin } from "../audits/utils/ramsOrigin.js";
import { getWebsiteAuditReadiness } from "../audits/utils/websiteAuditReadiness.js";
const origin="http://rams.fixture-app.internal:8000";
const mesh={RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:origin};
test("existing default and content missing-origin behavior are preserved",()=>{
  assert.equal(ramsOrigin({}),DEFAULT_RAMS_BASE_URL);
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
