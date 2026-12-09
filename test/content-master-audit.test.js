import test from "node:test";import assert from "node:assert/strict";import fs from "node:fs";
import { getContentMasterAuditStatus } from "../audits/utils/contentMasterPipeline.js";
const read=(p)=>fs.readFileSync(p,"utf8");
test("content master audit has 42 seats and a final PDF HTML JSON contract", () => {
  const council = read("audits/utils/contentMasterCouncil.js");
  const pipeline = read("audits/utils/contentMasterPipeline.js");
  const members = JSON.parse(read("config/audit-councils.json")).councils.content.members;
  assert.equal(members.length, 42);
  assert.equal(getContentMasterAuditStatus().councilSeats, members.length);
  for (const role of ["Podcast Keyword & Metadata Strategist", "Hashtag Strategy Lead", "AI Edge Newsletter Editorial Director"]) {
    assert.ok(members.some(member => member.role === role));
  }
  assert.match(council, /five total attempts/);
  assert.match(pipeline, /content-audit\.pdf/);
  assert.match(pipeline, /content-audit\.html/);
  assert.match(pipeline, /content-audit\.json/);
  assert.match(pipeline, /rams-content\/v1/);
});
test("RAMS content dispatch targets the live matching RAMS endpoint",()=>{const d=read("audits/utils/ramsContentDispatch.js");assert.match(d,/CONTENT_AUDIT_TRIGGER_RAMS/);
  assert.match(d,/CONTENT_AUDIT_TRIGGER_RAMS/);assert.match(d,/\/rebuild\/content\/run/);assert.match(d,/maxAttempts:Math\.max\(1,Math\.min\(5/);});
test("content master route is mounted",()=>{const routes=read("audits/routes/index.js");assert.match(routes,/contentMasterRoutes/);assert.match(routes,/\/content-master/);});
