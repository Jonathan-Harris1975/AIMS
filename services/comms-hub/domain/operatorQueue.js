import { createHash } from "node:crypto";
import { CommsHubError } from "../errors.js";

const invalid = () => new CommsHubError(400, "queue_cursor_invalid", "Refresh the queue to start a new page sequence.");
export function queuePageContext(filters, cursor, now = new Date().toISOString()) {
  const scope = createHash("sha256").update(JSON.stringify(filters)).digest("hex");
  if (!cursor) return { scope, asOf: now, after: null };
  if (typeof cursor !== "string" || cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid();
  let value;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { throw invalid(); }
  if (value?.scope !== scope || !Number.isFinite(Date.parse(value.asOf)) ||
      Date.parse(value.asOf) > Date.parse(now) || Date.parse(now) - Date.parse(value.asOf) > 30 * 60_000 ||
      !Array.isArray(value.after) || value.after.length !== 4 ||
      ![0, 1].includes(value.after[0]) || !Number.isFinite(value.after[1]) ||
      typeof value.after[2] !== "string" || typeof value.after[3] !== "string" || !value.after[3]) throw invalid();
  return value;
}

export function queuePageResult(rows, limit, context) {
  const conversations = rows.slice(0, limit);
  const last = conversations.at(-1);
  const nextCursor = rows.length > limit && last ? Buffer.from(JSON.stringify({
    scope: context.scope, asOf: context.asOf,
    after: [Number(last.response_overdue), Number(last.priority_score || 0), last.last_message_at || "", last.id],
  })).toString("base64url") : null;
  return { conversations, nextCursor, observedAt: context.asOf };
}
