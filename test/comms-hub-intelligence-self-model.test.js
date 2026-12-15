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
      async latestIntelligenceReflection() { throw new Error("no stored report expected"); },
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
