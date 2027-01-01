import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import { COMMS_HUB_REQUIRED_MIGRATIONS } from "../services/comms-hub/migrations/manifest.js";
import { CommsOperationsRepository } from "../services/comms-hub/repositories/commsOperationsRepository.js";
import { CommsHousekeepingRepository } from "../services/comms-hub/repositories/commsHousekeepingRepository.js";
import { CommsHubAuditService } from "../services/comms-hub/auditService.js";
import { sha256Hex } from "../services/comms-hub/domain/ids.js";

const latest = "0041_audit_forward_chain";
const at = "2026-12-31T11:00:00.000Z";
const event = (action, occurredAt = at) => ({ actor: "synthetic", role: "admin", action, objectType: "test", occurredAt });
const migrations = name => readFileSync(new URL(`../services/comms-hub/migrations/${name}.sql`, import.meta.url), "utf8");
function fixture(t, legacy = false) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const name of COMMS_HUB_REQUIRED_MIGRATIONS) if (!legacy || name !== latest) db.exec(migrations(name));
  const execute = (sql, params=[]) => ({ success: true, results: db.prepare(validateStatement({sql,params}).sql).all(...params) });
  const d1 = {
    async query(sql, params) { return execute(sql, params); },
    async batch(items) {
      db.exec("BEGIN IMMEDIATE");
      try { const result = items.map(x => execute(x.sql,x.params)); db.exec("COMMIT"); return result; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
  const repo = new CommsOperationsRepository(d1);
  return { db, d1, audit: new CommsHubAuditService({repository:repo}), archive:new CommsHousekeepingRepository(d1) };
}
function assertForward(db, initial = null) {
  const rows = db.prepare("SELECT * FROM comms_hub_audit_events WHERE chain_sequence IS NOT NULL ORDER BY chain_sequence").all();
  let previous=initial;
  for(const row of rows) {
    assert.equal(row.chain_previous_sha256,previous);
    const canonical = {id:row.id,occurredAt:row.occurred_at,actor:row.actor,actorRole:row.actor_role,action:row.action,
      objectType:row.object_type,objectId:row.object_id,conversationId:row.conversation_id,requestId:row.request_id,outcome:row.outcome,
      beforeSha256:row.before_sha256,afterSha256:row.after_sha256,details:JSON.parse(row.details_json),previous};
    assert.equal(sha256Hex(JSON.stringify(canonical)),row.chain_sha256);
    previous=row.chain_sha256;
  }
  assert.equal(db.prepare("SELECT chain_sha256 FROM comms_hub_audit_forward_head").get().chain_sha256,previous);
  return rows;
}
test("distinct concurrent writes, equal/backdated times, and idempotent receipt retries produce one forward chain",async t=>{
  const {db,audit}=fixture(t);
  await audit.record(event("first"));
  const receipt={...event("receipt"),idempotencyKey:"synthetic-receipt",idempotencySourceAt:"2099-01-01T00:00:00.000Z",details:{providerReceiptId:"synthetic"}};
  const actions = Array.from({length:6},(_,i)=>audit.record(event(`synthetic-${i}`,i%2===0?at:"2026-12-30T12:00:00.000Z")));
  const [first,second]=await Promise.all([audit.record(receipt),audit.record(receipt),...actions]);
  assert.equal(first.id,second.id);
  assert.equal(first.chainSha256,second.chainSha256);
  assert.equal([first,second].filter(x=>x.duplicate).length,1);
  await assert.rejects(audit.record({...receipt,details:{providerReceiptId:"different"}}),{code:"audit_idempotency_conflict"});
  const rows = assertForward(db);
  assert.equal(rows.length,8);
  assert.deepEqual(rows.map(r=>r.chain_sequence),[1,2,3,4,5,6,7,8]);
});
test("legacy fork retained unchanged, new chain extends an explicit unverified legacy anchor",async t=>{
  const {db,audit}=fixture(t,true);
  const insert=db.prepare(`INSERT INTO comms_hub_audit_events(id,occurred_at,actor,actor_role,action,object_type,outcome,chain_previous_sha256,chain_sha256)
    VALUES(?,?,'synthetic','admin','legacy','test','success',?,?)`);
  insert.run("legacy-root","2026-12-30T10:00:00Z",null,"a".repeat(64));
  insert.run("legacy-child-a","2026-12-30T10:01:00Z","a".repeat(64),"b".repeat(64));
  insert.run("legacy-child-b","2026-12-30T10:02:00Z","a".repeat(64),"c".repeat(64));
  const before=JSON.stringify(db.prepare("SELECT * FROM comms_hub_audit_events ORDER BY id").all());
  db.exec(migrations(latest));
  const old=db.prepare("SELECT * FROM comms_hub_audit_events ORDER BY id").all();
  assert.ok(old.every(x=>x.chain_sequence===null));
  assert.equal(JSON.stringify(old.map(({chain_sequence,idempotency_fingerprint,...row})=>row)),before);
  assert.equal(db.prepare("SELECT legacy_anchor_sha256 FROM comms_hub_audit_forward_head").get().legacy_anchor_sha256,"c".repeat(64));
  await assert.rejects(audit.record({...event("legacy-unknown"),idempotencyKey:"unknown-legacy",idempotencySourceAt:"2024-01-01T00:00:00.000Z"}),
    {code:"audit_legacy_receipt_reconciliation_required"});
  await Promise.all([audit.record(event("forward-1")),audit.record(event("forward-2"))]);
  assert.equal(assertForward(db,"c".repeat(64)).length,2);
  assert.throws(()=>insert.run("stale-old-runtime","2026-12-31T12:00:00Z","c".repeat(64),"d".repeat(64)),/audit_forward_head_conflict/);
  // Even an exact-current old writer must not create a receipt without a
  // durable dedup fingerprint during a rolling deployment.
  assert.throws(()=>db.prepare(`INSERT INTO comms_hub_audit_events
    (id,occurred_at,actor,actor_role,action,object_type,outcome,chain_previous_sha256,chain_sha256)
    VALUES('old-receipt',?,'synthetic','admin','autonomous_reply_sent','reply_draft','success',
      (SELECT chain_sha256 FROM comms_hub_audit_forward_head),'legacy-hash')`).run(at), /audit_forward_head_conflict/);
  assert.equal(assertForward(db,"c".repeat(64)).length,2);
});
test("archive only a contiguous forward append prefix; complete prune preserves head and sequence",async t=>{
  const {db,audit,archive}=fixture(t);
  const firstInput={...event("first","2024-01-01T00:00:00.000Z"),idempotencyKey:"durable-first",idempotencySourceAt:"2099-01-01T00:00:00.000Z",details:{synthetic:true}};
  const first=await audit.record(firstInput);
  const later=await audit.record(event("later","2026-01-01T00:00:00.000Z"));
  const backdated=await audit.record(event("backdated","2024-01-02T00:00:00.000Z"));
  const prefix=await archive.listAuditEventsForArchive({before:"2025-01-01T00:00:00.000Z"});
  assert.deepEqual(prefix.map(x=>x.id),[first.id]);
  const segment=(events,id)=>({id,objectKey:`test/${id}`,firstEventId:events[0].id,lastEventId:events.at(-1).id,firstOccurredAt:events[0].occurred_at,
    lastOccurredAt:events.at(-1).occurred_at,firstPreviousSha256:events[0].chain_previous_sha256,lastChainSha256:events.at(-1).chain_sha256,
    payloadSha256:"e".repeat(64),archivedAt:at});
  await archive.commitAuditArchiveSegment(segment(prefix,"prefix"),prefix.map(x=>x.id));
  const next=await archive.listAuditEventsForArchive({before:"2027-01-01T00:00:00.000Z"});
  assert.deepEqual(next.map(x=>x.id),[later.id,backdated.id]);
  await archive.commitAuditArchiveSegment(segment(next,"next"),next.map(x=>x.id));
  assert.equal(db.prepare("SELECT count(*) AS n FROM comms_hub_audit_events").get().n,0);
  const duplicate=await audit.record(firstInput);
  assert.equal(duplicate.duplicate,true);
  assert.equal(duplicate.chainSha256,first.chainSha256);
  await assert.rejects(audit.record({...firstInput,details:{synthetic:false}}),{code:"audit_idempotency_conflict"});
  assert.equal(db.prepare("SELECT count(*) AS n FROM comms_hub_audit_events").get().n,0);
  const after=await audit.record(event("after-archive","2024-01-03T00:00:00.000Z"));
  assert.equal(after.chainPreviousSha256,backdated.chainSha256);
  assert.equal(db.prepare("SELECT chain_sequence FROM comms_hub_audit_events").get().chain_sequence,4);
});
