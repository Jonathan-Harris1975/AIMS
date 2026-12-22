import test from "node:test";
import assert from "node:assert/strict";
import { queuePageContext, queuePageResult } from "../services/comms-hub/domain/operatorQueue.js";
import { validateStatement } from "../workers/comms-hub-data-plane/worker.js";
import { CommsOperationsRepository } from "../services/comms-hub/repositories/commsOperationsRepository.js";

const now = "2026-12-22T18:00:00.000Z";
test("operator cursor retains ordering keys, ties and filter scope", () => {
  const filters = { channel: "email" };
  const page = queuePageContext(filters, "", now);
  const rows = ["a", "b", "c"].map(id => ({ id, response_overdue: true, priority_score: 10, last_message_at: now }));
  const result = queuePageResult(rows, 2, page);
  assert.deepEqual(result.conversations, rows.slice(0, 2));
  assert.deepEqual(queuePageContext(filters, result.nextCursor, now).after, [1, 10, now, "b"]);
  assert.throws(() => queuePageContext({ channel: "chat" }, result.nextCursor, now));
  assert.throws(() => queuePageContext(filters, result.nextCursor, "2026-12-22T19:00:00.000Z"));
  assert.equal(queuePageResult(rows.slice(2), 2, page).nextCursor, null);
  assert.throws(() => queuePageContext(filters, "invalid", now));
});

test("queue page context accepts exactly 30 minutes and rejects one second past", () => {
  const filters = { channel: "email" };
  const asOf = "2026-12-22T17:30:00.000Z";
  const page = queuePageContext(filters, "", asOf);
  const rows = ["a", "b"].map(id => ({ id, response_overdue: true, priority_score: 10, last_message_at: asOf }));
  const result = queuePageResult(rows, 1, page);
  const cursor = result.nextCursor;
  assert.doesNotThrow(() => queuePageContext(filters, cursor, "2026-12-22T18:00:00.000Z")); // exactly 30 min after asOf
  assert.throws(() => queuePageContext(filters, cursor, "2026-12-22T18:00:01.000Z")); // 30 min 1 sec after asOf
  assert.throws(() => queuePageContext(filters, cursor, "2026-12-22T17:29:59.000Z")); // asOf in the future relative to now
});

function makeApprovals() {
  const base = "2026-12-22T";
  return [
    { requested_at: `${base}10:00:00.000Z`, id: "apr-1", conversation_id: "c-1", action_type: "send", target_type: "message", risk_level: "low", subject: "s1", display_name: "d1", expires_at: null },
    { requested_at: `${base}10:00:00.000Z`, id: "apr-2", conversation_id: "c-2", action_type: "send", target_type: "message", risk_level: "low", subject: "s2", display_name: "d2", expires_at: null },
    { requested_at: `${base}10:00:00.000Z`, id: "apr-3", conversation_id: "c-3", action_type: "send", target_type: "message", risk_level: "low", subject: "s3", display_name: "d3", expires_at: null },
    { requested_at: `${base}11:00:00.000Z`, id: "apr-4", conversation_id: "c-4", action_type: "send", target_type: "message", risk_level: "low", subject: "s4", display_name: "d4", expires_at: null },
    { requested_at: `${base}11:00:00.000Z`, id: "apr-5", conversation_id: "c-5", action_type: "send", target_type: "message", risk_level: "low", subject: "s5", display_name: "d5", expires_at: null },
    { requested_at: `${base}12:00:00.000Z`, id: "apr-6", conversation_id: "c-6", action_type: "send", target_type: "message", risk_level: "low", subject: "s6", display_name: "d6", expires_at: null },
    { requested_at: `${base}12:00:00.000Z`, id: "apr-7", conversation_id: "c-7", action_type: "send", target_type: "message", risk_level: "low", subject: "s7", display_name: "d7", expires_at: null },
    { requested_at: `${base}13:00:00.000Z`, id: "apr-8", conversation_id: "c-8", action_type: "send", target_type: "message", risk_level: "low", subject: "s8", display_name: "d8", expires_at: null },
  ].sort((a, b) => a.requested_at.localeCompare(b.requested_at) || a.id.localeCompare(b.id));
}

test("listOperatorApprovals page 2 equals OFFSET page 2 across ties", async () => {
  const dataset = makeApprovals();
  const expected = dataset.map(r => ({ ...r, total_count: dataset.length }));
  let capturedParams;
  const d1 = {
    query: async (_sql, params) => {
      capturedParams = params;
      const maxRows = Number(params[params.length - 1]);
      let filtered = dataset.slice();
      if (params.length > 2 && typeof params[1] === "string") {
        const ca = { requested_at: params[1], id: params[3] };
        filtered = filtered.filter(r => r.requested_at > ca.requested_at || (r.requested_at === ca.requested_at && r.id > ca.id));
      }
      const page = filtered.slice(0, maxRows);
      return { results: page.map(r => ({ ...r, total_count: filtered.length })) };
    },
  };
  const repository = new CommsOperationsRepository(d1);

  const page1 = await repository.listOperatorApprovals({ limit: 3 });
  assert.equal(page1.approvals.length, 3);
  assert.equal(page1.total, dataset.length);
  assert.ok(page1.hasMore);
  assert.ok(page1.nextCursor);
  assert.deepEqual(page1.approvals.map(a => a.id), ["apr-1", "apr-2", "apr-3"]);
  assert.deepEqual(page1.nextCursor, Buffer.from(JSON.stringify({ requested_at: "2026-12-22T10:00:00.000Z", id: "apr-3" })).toString("base64url"));

  const page2 = await repository.listOperatorApprovals({ limit: 3, cursor: page1.nextCursor });
  assert.deepEqual(page2.approvals.map(a => a.id), ["apr-4", "apr-5", "apr-6"]);
  assert.deepEqual(page2.approvals, expected.slice(3, 6).map(({ total_count, ...item }) => item));
  assert.ok(page2.hasMore);

  const page3 = await repository.listOperatorApprovals({ limit: 3, cursor: page2.nextCursor });
  assert.deepEqual(page3.approvals.map(a => a.id), ["apr-7", "apr-8"]);
  assert.equal(page3.hasMore, false);
  assert.equal(page3.nextCursor, null);

  const cursorParams = capturedParams;
  assert.ok(typeof cursorParams[cursorParams.length - 1] === "number");
});

test("operator queue and bootstrap SQL pass the production data-plane statement validator", async () => {
  const calls = [];
  const d1 = {
    query: async (sql, params) => {
      const statement = validateStatement({ sql, params });
      calls.push(statement);
      return { results: [
        { id: "a", response_overdue: 1, priority_score: 10, last_message_at: now },
        { id: "b", response_overdue: 1, priority_score: 10, last_message_at: now },
      ] };
    },
  };
  const repository = new CommsOperationsRepository(d1);
  assert.equal((await repository.listUnifiedQueue({ limit: 50 })).length, 2);
  const page = await repository.listUnifiedQueue({ paged: true, limit: 1, query: "Example" });
  assert.equal(page.conversations.length, 1);
  assert.ok(page.nextCursor);
  await repository.listUnifiedQueue({ paged: true, limit: 1, query: "Example", cursor: page.nextCursor });
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ sql, params }) => /^SELECT\b/i.test(sql) && (sql.match(/\?/g) || []).length === params.length));
  assert.throws(() => validateStatement({ sql: "WITH forbidden AS (SELECT 1) SELECT * FROM forbidden", params: [] }));
});
