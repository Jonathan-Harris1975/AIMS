import test from "node:test";
import assert from "node:assert/strict";

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

function restore() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) process.env[key] = value;
  globalThis.fetch = ORIGINAL_FETCH;
}

test.afterEach(restore);

test("website audit fails fast when RAMS handoff credentials are absent", async () => {
  process.env.WEBSITE_AUDIT_TRIGGER_RAMS = "true";
  process.env.RAMS_BASE_URL = "http://rams.static-helaina.internal:8000";
  process.env.RAMS_PRIVATE_MESH = "true";
  delete process.env.RAMS_API_KEY;
  delete process.env.RMS_API_KEY;
  const { assertRamsWebsiteDispatchConfigured } = await import(`../audits/utils/ramsWebsiteDispatch.js?missing=${Date.now()}`);
  assert.throws(() => assertRamsWebsiteDispatchConfigured(), /RAMS_API_KEY or RMS_API_KEY is not configured/);
});

test("AIMS persists pending RAMS work instead of an in-memory report waiter", async () => {
  let polls = 0;
  globalThis.fetch = async () => { polls += 1; return new Response('{}', { status: 202 }); };
  const { __ramsWebsiteDispatchTestHooks } = await import('../audits/utils/ramsWebsiteDispatch.js');
  const result = await __ramsWebsiteDispatchTestHooks.waitForRamsRunCompletion({
    config: { baseUrl: "https://mod.example.test", apiKey: "test-key", timeoutMs: 1000 }, runId: "run-1",
  });
  assert.equal(result.status, "pending");
  assert.equal(polls, 1);
});

test("website and content dispatch use the exact production private origin, and malformed configuration sends nothing",async()=>{
  const {DEFAULT_RAMS_BASE_URL,ROLLBACK_RAMS_BASE_URL}=await import("../audits/utils/ramsOrigin.js");
  const {dispatchWebsiteAuditToRams}=await import("../audits/utils/ramsWebsiteDispatch.js");
  const {dispatchContentAuditToRams}=await import("../audits/utils/ramsContentDispatch.js");
  Object.assign(process.env,{NODE_ENV:"production",RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:DEFAULT_RAMS_BASE_URL,
    RAMS_API_KEY:"fixture-auth",WEBSITE_AUDIT_TRIGGER_RAMS:"true",CONTENT_AUDIT_TRIGGER_RAMS:"true",
    RAMS_WAIT_FOR_COMPLETION:"true",RAMS_DISPATCH_MAX_ATTEMPTS:"1"});
  delete process.env.RMS_BASE_URL;
  const calls=[];
  globalThis.fetch=async(url,opts)=>{
    calls.push([new URL(url).origin,new URL(url).pathname,opts.method||"GET"]);
    assert.equal(opts.redirect,"manual");
    assert.equal(opts.headers.authorization,"Bearer fixture-auth");
    return new Response(JSON.stringify({runId:"fixture-run"}),{status:202});
  };
  const website={sessionId:"fixture-web",auditJsonKey:"audits/website/2026-12/fixture-web/website-audit.json"};
  const content={sessionId:"fixture-content",auditJsonKey:"audits/content-master/2026-12/fixture-content/content-audit.json"};
  assert.equal((await dispatchWebsiteAuditToRams(website)).status,"awaiting-remediation");
  assert.equal((await dispatchContentAuditToRams(content)).status,"awaiting-remediation");
  assert.deepEqual(calls,[
    [DEFAULT_RAMS_BASE_URL,"/rebuild/website/run","POST"],
    [DEFAULT_RAMS_BASE_URL,"/remediation/website/fixture-run","GET"],
    [DEFAULT_RAMS_BASE_URL,"/rebuild/content/run","POST"],
  ]);
  // A deliberate exact rollback is still supported while the public hold remains.
  process.env.RAMS_PRIVATE_MESH="false";process.env.RAMS_BASE_URL=ROLLBACK_RAMS_BASE_URL;
  assert.equal((await dispatchContentAuditToRams(content)).status,"awaiting-remediation");
  assert.equal(calls.at(-1)[0],ROLLBACK_RAMS_BASE_URL);
  const count=calls.length;
  process.env.RAMS_BASE_URL="https://untrusted.example";
  await assert.rejects(dispatchWebsiteAuditToRams(website),/RAMS/);
  await assert.rejects(dispatchContentAuditToRams(content),/RAMS/);
  delete process.env.RAMS_BASE_URL;
  await assert.rejects(dispatchWebsiteAuditToRams(website),/RAMS/);
  await assert.rejects(dispatchContentAuditToRams(content),/RAMS/);
  assert.equal(calls.length,count);
});
