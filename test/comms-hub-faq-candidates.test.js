import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { loadCommsHubConfig } from "../services/comms-hub/config.js";
import { readFaqCandidates } from "../services/comms-hub/intelligence/faqCandidates.js";
import { createCommsHubRouter } from "../services/comms-hub/routes/index.js";

const flags = { intelligenceLedgerEnabled: true, intelligenceShadowEnabled: true, intelligenceFaqCandidatesEnabled: true };
const at = new Date("2026-12-16T09:00:00.000Z");
const observedAt = "2026-12-01T09:00:00.000Z";

test("FAQ candidates default off; each flag independently gates all evidence queries", async () => {
  assert.equal(loadCommsHubConfig({}).intelligenceFaqCandidatesEnabled, false);
  for (const flag of Object.keys(flags)) {
    const context = { config: { ...flags, [flag]: false }, d1: { query() { assert.fail("disabled read queried D1"); } } };
    assert.deepEqual(await readFaqCandidates(context, { at }), { state: "disabled", candidates: [] });
  }
});

test("Real migration fixture suppresses duplicate subjects, proxy, unresolved, restricted and erased evidence", async () => {
  const db = new DatabaseSync(":memory:");
  for (const version of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${version}.sql`, import.meta.url), "utf8"));
  }
  const query = (sql, params = []) => ({ results: db.prepare(validateStatement({ sql, params: params }).sql).all(...params) });
  const context = { config: flags, d1: { query } };
  const add = (id, contact, { service = "comms_hub", risk = "low", status = "observed", source = "operator",
    eventAt = observedAt, sourceLink = true, email = null } = {}) => {
    query("INSERT OR IGNORE INTO comms_hub_contacts(id,primary_email,created_at,updated_at) VALUES (?,?,?,?)", [contact, email, observedAt, observedAt]);
    query(`INSERT INTO comms_hub_decision_records(decision_id,service_key,channel,intent_code,action_class,decision_code,risk_band,occurred_at)
      VALUES (?,?,'chat','general_enquiry','autonomous','auto_sent',?,?)`, [id, service, risk, observedAt]);
    query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_contact',?,?)", [id, contact, observedAt]);
    if (sourceLink) query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'source_action',?,?)", [id, `source-${id}`, observedAt]);
    query("INSERT INTO comms_hub_attribution_projection(decision_id,status,updated_at) VALUES (?,?,?)", [id, status, observedAt]);
    query("INSERT INTO comms_hub_outcome_events VALUES (?,?,'resolved',?,'authoritative',?)", [`event-${id}`, id, source, eventAt]);
  };
  for (let i = 0; i < 4; i++) add(`good-${i}`, `contact-${i}`);
  add("duplicate", "contact-0");
  add("proxy", "proxy-contact", { source: "proxy" });
  add("pending", "pending-contact", { status: "pending" });
  add("unlinked-action", "unlinked-action-contact", { sourceLink: false });
  add("outreach", "outreach-contact", { service: "outreach" });
  add("high-risk", "high-contact", { risk: "high" });
  add("late", "late-contact", { eventAt: "2026-12-14T18:00:00.000Z" });
  add("corrected", "corrected-contact");
  query("INSERT INTO comms_hub_operator_corrections VALUES ('cor','corrected','factual','edited','reviewer',?)", [observedAt]);
  add("harm", "harm-contact");
  query("INSERT INTO comms_hub_outcome_events VALUES ('negative','harm','complaint','operator','authoritative',?)", [observedAt]);
  add("ambiguous", "ambiguous-contact");
  query("INSERT INTO comms_hub_decision_subject_links VALUES ('ambiguous','comms_contact','contact-0',?)", [observedAt]);
  assert.equal((await readFaqCandidates(context, { at })).state, "no_candidate_above_privacy_floor");
  add("fifth", "contact-4");
  assert.deepEqual(await readFaqCandidates(context, { at }), { state: "observed",
    period: { from: "2026-11-16T00:00:00.000Z", to: "2026-12-14T00:00:00.000Z" },
    candidates: [{ topic: "general_enquiries", supportBand: "5_to_9" }] });
  query("DELETE FROM comms_hub_decision_subject_links WHERE decision_id='fifth'");
  query("INSERT INTO comms_hub_decision_subject_links VALUES ('fifth','comms_contact','contact-4',?)", [observedAt]);
  assert.equal((await readFaqCandidates(context, { at })).state, "no_candidate_above_privacy_floor");
  for (const [id, field, value] of [["email", "email", "fifth+new@example.test"], ["domain", "domain", "other.test"]]) {
    const email = id === "email" ? "FIFTH+NEW@EXAMPLE.TEST" : "fifth@Other.Test";
    add(id, `contact-${id}`, { email });
    assert.equal((await readFaqCandidates(context, { at })).state, "observed");
    query("INSERT INTO comms_hub_outreach_suppression(id,email,domain,reason,source,created_at) VALUES (?, '', '', 'opt_out','outreach',?)",
      [`suppression-${id}`, observedAt]);
    query(`UPDATE comms_hub_outreach_suppression SET ${field}=? WHERE id=?`, [value, `suppression-${id}`]);
    assert.equal(query("SELECT 1 FROM comms_hub_decision_subject_links WHERE decision_id=? AND subject_type='comms_contact'", [id]).results.length, 1);
    assert.equal((await readFaqCandidates(context, { at })).state, "no_candidate_above_privacy_floor");
  }
  db.close();
});

test("The playbook training cohort excludes holdout contacts and out-of-window resolutions", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const version of COMMS_HUB_REQUIRED_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../services/comms-hub/migrations/${version}.sql`, import.meta.url), "utf8"));
  }
  const query = (sql, params = []) => ({ success: true, results: db.prepare(validateStatement({ sql, params: params }).sql).all(...params) });
  const context = { config: flags, d1: { query } };
  const resolved = "2026-12-02T09:00:00.000Z", due = "2026-12-04T09:00:00.000Z";
  const add = (id, suffix, when = resolved, deadline = due) => {
    const contact = `person-${id}-${suffix}`;
    query("INSERT INTO comms_hub_contacts(id,created_at,updated_at) VALUES (?,?,?)", [contact, observedAt, observedAt]);
    query(`INSERT INTO comms_hub_decision_records(decision_id,service_key,channel,intent_code,action_class,decision_code,risk_band,occurred_at)
      VALUES (?,'comms_hub','email','general_enquiry','autonomous','auto_sent','low',?)`, [id, observedAt]);
    query("INSERT INTO comms_hub_decision_subject_links VALUES (?,'comms_contact',?,?), (?,'source_action',?,?)",
      [id, contact, observedAt, id, `source-${id}`, observedAt]);
    query("INSERT INTO comms_hub_attribution_projection VALUES (?,'observed',?,?)", [id, deadline, resolved]);
    query("INSERT INTO comms_hub_outcome_events VALUES (?,?,'resolved','operator','authoritative',?)", [`event-${id}`, id, when]);
  };
  for (let i = 0; i < 4; i += 1) add(`training-${i}`, "a");
  add("held-out", "0");
  add("early", "b", "2026-11-30T09:00:00.000Z");
  add("late", "b", "2026-12-05T09:00:00.000Z");
  add("open-deadline", "b", resolved, "2026-12-18T09:00:00.000Z");
  assert.equal((await readFaqCandidates(context, { at })).state, "observed");
  assert.equal((await readFaqCandidates(context, { at, trainingOnly: true })).state, "no_candidate_above_privacy_floor");
  add("fifth-training", "b", due);
  assert.deepEqual((await readFaqCandidates(context, { at, trainingOnly: true })).candidates, [
    { topic: "general_enquiries", supportBand: "5_to_9" },
  ]);
});

test("Unavailable or truncated reads cannot produce a candidate", async () => {
  const fake = rows => ({ config: flags, d1: { async query() { return { results: rows }; } } });
  for (const input of [[], [{ intent_code: "volume", contacts: 5001 }, { intent_code: "general_enquiry", contacts: 10 }]]) {
    const result = await readFaqCandidates(fake(input), { at });
    assert.equal(result.state, "unavailable");
    assert.deepEqual(result.candidates, []);
  }
});

test("Only reviewers/admins can read the fixed period; audit contains no candidates or identities", async () => {
  const entries = [];
  const context = { config: { suiteRole: "operator" }, auditService: { async record(entry) { entries.push(entry); } },
    d1: { query() { assert.fail("disabled endpoint queried D1"); } } };
  const app = express();
  app.use("/comms-hub", createCommsHubRouter({ contextProvider: () => context }));
  const path = "/comms-hub/intelligence/faq-candidates";
  assert.equal((await request(app).get(path)).status, 403);
  context.config.suiteRole = "reviewer";
  assert.equal((await request(app).get(path).query({ to: "2026-12-01" })).status, 400);
  const response = await request(app).get(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.body, { ok: true, state: "disabled", candidates: [] });
  assert.deepEqual(entries.filter(x => x.action === "intelligence_faq_candidates_read").map(x => x.details), [{ state: "disabled" }]);
});
