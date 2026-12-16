import test from "node:test";
import assert from "node:assert/strict";
import { testCredential } from "./helpers/testCredentials.js";

test("Shadow free routes enforce ZDR, deny collection, deny fallback and bypass Headroom even under permissive global overrides", async () => {
  const overridden = {
    COMMS_HUB_MODEL_FREE_BACKUP: "vendor-b/shadow-critic:free",
    OPENROUTER_API_KEY: testCredential("openrouter"),
    OPENROUTER_API_BASE: "https://openrouter.example/api/v1",
    COMMS_HUB_OPENROUTER_DATA_COLLECTION: "allow",
    COMMS_HUB_OPENROUTER_ZDR_ONLY: "false",
    OPENROUTER_ENABLE_FALLBACKS: "true",
    OPENROUTER_REQUIRE_PARAMETERS: "false",
    HEADROOM_ENABLED: "true",
    HEADROOM_ROUTES: "commsHubShadowBackup",
    HEADROOM_BASE_URL: "https://headroom.example",
  };
  const prior = Object.fromEntries(Object.keys(overridden).map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, overridden);
  const network = [];
  try {
    globalThis.fetch = async (url, options) => {
      network.push({url:String(url),body:JSON.parse(options.body)});
      assert.ok(String(url).startsWith("https://openrouter.example/"));
      return {ok:true,json:async()=>({
        model: overridden.COMMS_HUB_MODEL_FREE_BACKUP, choices:[{message:{content:'{"verdict":"pass","defects":[],"confidence":1}'}}],usage:{},
      })};
    };
    const { resilientRequest, getProviderDiagnosticsForRoute } = await import("../services/shared/utils/ai-service.js");
    const route = "commsHubShadowBackup";
    const target = getProviderDiagnosticsForRoute(route).configuredProviders[0];
    assert.equal(target.model,overridden.COMMS_HUB_MODEL_FREE_BACKUP);
    assert.equal(target.configured,true);
    let attempts=0;
    await resilientRequest(route,{
      messages:[{role:"user",content:"Synthetic bounded evidence. ".repeat(200)}],
      response_format:{type:"json_object"},max_tokens:300,maxRetries:0,timeoutMs:1000,
      beforeProviderAttempt({providerId,model}) {
        assert.equal(providerId,"commsFreeBackup");
        assert.equal(model,overridden.COMMS_HUB_MODEL_FREE_BACKUP);
        assert.equal(++attempts,1);
      },
    });
    assert.equal(network.length,1);
    assert.deepEqual(network[0].body.provider,{
      allow_fallbacks:false,data_collection:"deny",zdr:true,require_parameters:true,
    });
  } finally {
    for(const [key,value] of Object.entries(prior)) {
      if(value===undefined) delete process.env[key]; else process.env[key]=value;
    }
    globalThis.fetch=originalFetch;
  }
});
