import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";

test("self-model and audit routes report disabled collection without querying D1", async () => {
  const context = {
    config: { suiteRole: "operator", intelligenceLedgerEnabled: false },
    metricsService: { async getIntelligenceDigest() { return { enabled: false, collection: "disabled" }; } },
    operationsRepository: {
      async intelligenceCompetenceRows() { throw new Error("disabled capture must not query storage"); },
      async latestIntelligenceReflection() { return null; },
    },
    workerHeartbeatService: { async getHealth() { return { overall: "healthy", workers: [] }; } },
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
      zernioFamilies: { meta: { enabled: true, family: "meta" }, video: { enabled: false, family: "video" } },
    },
    operationsRepository: {
      async intelligenceCompetenceRows() { return { rows: [{ service_key: "comms_hub", channel: "email", intent_code: "enquiry", risk_band: "low", attribution_status: "missing" }], total: 8, truncated: true }; },
      async latestIntelligenceReflection() { return null; },
    },
    workerHeartbeatService: { async getHealth() { return { overall: "healthy", workers: [] }; } },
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
  assert.equal(channels.youtube.configured, false);
  assert.equal(channels.outreach.configured, false);
  assert.equal(response.body.state.attribution.measuredRows, 1);
  assert.equal(response.body.state.attribution.decisionsInWindow, 8);
  assert.equal(response.body.state.attribution.truncated, true);
});
