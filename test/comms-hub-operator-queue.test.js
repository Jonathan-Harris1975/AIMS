import test from "node:test";
import assert from "node:assert/strict";
import { queuePageContext, queuePageResult } from "../services/comms-hub/domain/operatorQueue.js";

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
