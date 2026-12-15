import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";
import { buildCapabilityRegistry } from "../services/shared/intelligence/selfModel.js";

test("self-model and audit routes report disabled collection without querying D1", async () => {
  const context = {
    config: { suiteRole: "operator", intelligenceLedgerEnabled: false },
    metricsService: { async getIntelligenceDigest() { return { enabled: false, collection: "disabled" }; } },
    operationsRepository: {
      async intelligenceCompetenceRows() { throw new Error("disabled capture must not query storage"); },
      async latestIntelligenceReflection() { return null; },
    },
    workerHeartbeatService: { async getHealth() { return { overall: "healthy", workers: [] }; } },
    auditService: { async record() {} },
  };
  const app = express();
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const model = await request(app).get("/comms-hub/intelligence/self-model");
  assert.equal(model.status, 200);
  assert.equal(model.headers["cache-control"], "no-store");
  assert.equal(model.body.state.mode, "reporting_only");
  assert.equal(model.body.state.attribution.status, "disabled");
  assert.equal(model.body.state.competence.insufficientData, 0);

  const audit = await request(app).get("/comms-hub/intelligence/self-audit/latest");
  assert.equal(audit.status, 200);
  assert.equal(audit.body.available, false);

  const digest = await request(app).get("/comms-hub/intelligence/digest");
  assert.equal(digest.status, 200);
  assert.equal(digest.body.selfModel.mode, "reporting_only");
  assert.equal(digest.body.reflectionReport, null);
});

test("self-model reflects configured channels and the bounded competence sample", async () => {
  const context = {
    config: {
      suiteRole: "operator", intelligenceLedgerEnabled: true,
      chatEnabled: false, emailEnabled: true, formOrchestrationEnabled: false,
      outreachIntelligenceLedgerEnabled: true,
      outreachEnabled: false,
      zernioFamilies: {
        meta: { enabled: true, family: "meta", apiKey: "meta-api-key-canary", webhookSecret: "meta-webhook-secret-canary" },
        video: { enabled: false, family: "video", apiKey: "video-api-key-canary", webhookSecret: "video-webhook-secret-canary" },
      },
    },
    operationsRepository: {
      async intelligenceCompetenceRows() {
        return {
          rows: [{
            service_key: "comms_hub",
            channel: "email",
            intent_code: "enquiry",
            risk_band: "low",
            attribution_status: "missing",
          }],
          total: 8,
          truncated: true,
        };
      },
      async latestIntelligenceReflection() { return null; },
    },
    workerHeartbeatService: { async getHealth() { return { overall: "healthy", workers: [] }; } },
    auditService: { async record() {} },
  };
  const app = express();
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const response = await request(app).get("/comms-hub/intelligence/self-model");
  const channels = Object.fromEntries(response.body.state.capabilities.capabilities.map((item) => [item.channel, item]));
  assert.equal(response.status, 200);
  assert.equal(channels.chat.configured, false);
  assert.equal(channels.email.configured, true);
  assert.equal(channels.facebook.configured, true);
  assert.equal(channels.facebook.provider.family, "meta");
  assert.deepEqual(channels.facebook.provider, { family: "meta" });
  assert.deepEqual(channels.instagram.provider, { family: "meta" });
  assert.deepEqual(channels.youtube.provider, { family: "video" });
  const serialized = JSON.stringify(response.body);
  for (const canary of ["meta-api-key-canary", "meta-webhook-secret-canary", "video-api-key-canary", "video-webhook-secret-canary"]) {
    assert.equal(serialized.includes(canary), false, `self-model response leaked ${canary}`);
  }
  assert.equal(channels.youtube.configured, false);
  assert.equal(channels.outreach.configured, false);
  context.config.outreachEnabled = true;
  const outreachResponse = await request(app).get("/comms-hub/intelligence/self-model");
  const outreachChannels = Object.fromEntries(
    outreachResponse.body.state.capabilities.capabilities.map((item) => [item.channel, item]),
  );
  assert.equal(outreachChannels.outreach.configured, true);
  assert.equal(response.body.state.attribution.measuredRows, 1);
  assert.equal(response.body.state.attribution.decisionsInWindow, 8);
  assert.equal(response.body.state.attribution.truncated, true);
});

test("capability registry never publishes provider credentials", () => {
  const registry = buildCapabilityRegistry({
    enabledChannels: ["facebook"],
    providerCapabilities: {
      facebook: {
        family: "meta",
        enabled: true,
        platforms: ["facebook"],
        apiKey: "registry-meta-api-key-canary",
        webhookSecret: "registry-meta-webhook-secret-canary",
        accessToken: "registry-meta-access-token-canary",
      },
    },
  });
  const facebook = registry.capabilities.find((item) => item.channel === "facebook");
  assert.deepEqual(facebook.provider, { family: "meta" });
  const serialized = JSON.stringify(registry);
  for (const canary of ["registry-meta-api-key-canary", "registry-meta-webhook-secret-canary", "registry-meta-access-token-canary"]) {
    assert.equal(serialized.includes(canary), false, `capability registry leaked ${canary}`);
  }
});
