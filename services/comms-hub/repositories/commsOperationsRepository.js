import { randomUUID } from "node:crypto";
import { log } from "../../../logger.js";
import { PARAMETER_SET_VERSION } from "../../shared/intelligence/parameterRegistry.js";
import { inspectGovernedLesson, listGovernedLessons, retireGovernedLesson, syncGovernedLessons } from "../intelligence/governedLessons.js";
import { recordOperatorAdjudication } from "../intelligence/operatorAdjudication.js";
import { queuePageContext, queuePageResult } from "../domain/operatorQueue.js";
import { CommsHubError } from "../errors.js";
import { autonomousUsageSql, autonomousAdmissionSql, assertAutonomousClaimScope, autonomousAdmissionDenied } from "../domain/autonomousDeliveryCustody.js";
import { sha256Hex, stableId } from "../domain/ids.js";
import { channelFamily, COMMS_AUTONOMY_CHANNELS } from "../domain/channels.js";

import { json, nowIso, parseJson, placeholders, rows, text } from "./commsOperationsRepositorySupport.js";
import { CommsIdentityArchiveRepository } from "./commsIdentityArchiveRepository.js";

const OPERATIONAL_STATUSES = new Set([
  "open", "pending", "snoozed", "resolved", "blocked", "quarantined", "archived", "escalated",
]);

function attributionDeadline(at, channel, outcome) {
  const decidedAt = Date.parse(at);
  if (!Number.isFinite(decidedAt)) return null;
  const horizonMs = channel === "chat" ? 60 * 60 * 1000 : outcome === "held_for_review" ? 7 * 86400000 : 14 * 86400000;
  return new Date(decidedAt + horizonMs).toISOString();
}

// Restrict the delegated owner alias to the reserved system alert types.
// Private assignments/mentions, other actors, and notification IDs are unchanged.
function ownerNotificationScope(actor, includeOwnerSystem) {
  if (actor !== "hive-owner" || includeOwnerSystem !== true) return "actor = ?";
  return "(actor = ? OR (actor = 'admin' AND type IN ('system','failure','human_handoff_requested','human_callback','content_quality_review','sla_warning','sla_breach','escalation')))";
}

export class CommsOperationsRepository extends CommsIdentityArchiveRepository {
  constructor(d1) {
    super(d1);
  }

  async ensureConversationOperations(conversationId, actor = "system", at = nowIso()) {
    await this.d1.query(
      `INSERT OR IGNORE INTO comms_hub_conversation_operations
        (conversation_id, operational_status, version, updated_by, updated_at)
       VALUES (?, 'open', 1, ?, ?)`,
      [conversationId, actor, at]
    );
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_conversation_operations WHERE conversation_id = ?`,
      [conversationId]
    );
    return rows(result)[0] || null;
  }

  async getConversationOperations(conversationId) {
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_conversation_operations WHERE conversation_id = ?`,
      [conversationId]
    );
    return rows(result)[0] || null;
  }

  async listUnifiedQueue({
    status = "", channel = "", interactionType = "", emailAccountKey = "", owner = "", priority = "", aiStatus = "",
    tag = "", overdue = false, before = "", limit = 50, paged = false, cursor = "", query = "", ownerMode = "",
  } = {}) {
    const boundedLimit = Number.isInteger(Number(limit)) ? Math.min(Math.max(Number(limit), 1), 200) : 50;
    const queryTerm = query.trim().toLowerCase();
    const page = paged ? queuePageContext({ status, channel, interactionType, emailAccountKey, owner, priority, aiStatus, tag, overdue, query: queryTerm, ownerMode }, cursor) : null;
    const observedAt = page?.asOf || nowIso();
    const clauses = ["(c.channel <> 'email' OR COALESCE(et.account_key, '') NOT IN ('admin', 'newsletter'))"];
    const params = [];
    if (!status) clauses.push("COALESCE(o.operational_status, c.status) <> 'archived'");
    if (status) {
      clauses.push("COALESCE(o.operational_status, c.status) = ?");
      params.push(status);
    }
    if (channel) {
      clauses.push("c.channel = ?");
      params.push(channel);
    }
    if (interactionType) {
      if (!["dm", "comment"].includes(interactionType)) {
        throw new CommsHubError(400, "interaction_type_invalid", "Interaction type must be dm or comment.");
      }
      clauses.push("st.thread_type = ?");
      params.push(interactionType);
    }
    if (emailAccountKey) {
      if (emailAccountKey !== "info") {
        throw new CommsHubError(400, "email_account_key_invalid", "Only the info mailbox is managed by Comms Hub.");
      }
      clauses.push("et.account_key = ?");
      params.push(emailAccountKey);
    }
    if (owner) {
      clauses.push("o.owner_id = ?");
      params.push(owner);
    }
    if (ownerMode) {
      if (!["person", "automation"].includes(ownerMode)) throw new CommsHubError(400, "owner_mode_invalid", "Invalid assignment type.");
      clauses.push("o.owner_type = ?");
      params.push(ownerMode);
    }
    if (queryTerm) {
      const term = queryTerm;
      clauses.push(`instr(lower(COALESCE(ct.display_name, '') || ' ' || COALESCE(ct.primary_email, '') ||
        ' ' || COALESCE(c.subject, '') || ' ' || COALESCE(s.summary_text, '') || ' ' || COALESCE(s.intent, '') ||
        ' ' || c.channel || ' ' || COALESCE(st.platform, '') || ' ' || COALESCE(et.account_key, '') ||
        ' ' || COALESCE(st.thread_type, '')), ?) > 0`);
      params.push(term);
    }
    if (priority) {
      clauses.push("s.priority_label = ?");
      params.push(priority);
    }
    if (aiStatus) {
      clauses.push(`EXISTS (
        SELECT 1 FROM comms_hub_ai_runs ar
         WHERE ar.conversation_id = c.id AND ar.status = ?
      )`);
      params.push(aiStatus);
    }
    if (tag) {
      clauses.push(`EXISTS (
        SELECT 1 FROM comms_hub_conversation_tags ct
        JOIN comms_hub_tags t ON t.id = ct.tag_id
        WHERE ct.conversation_id = c.id AND t.tag_key = ? AND t.active = 1
      )`);
      params.push(tag);
    }
    if (overdue) clauses.push("o.response_due_at IS NOT NULL AND o.response_due_at <= ?");
    if (overdue) params.push(observedAt);
    if (before) {
      clauses.push("c.updated_at < ?");
      params.push(before);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const result = await this.d1.query(
      `SELECT * FROM (SELECT c.id, c.channel, c.provider, c.workflow, c.subject, c.contact_id,
              c.created_at, c.updated_at, c.last_message_at,
              COALESCE(o.operational_status, c.status) AS operational_status,
              o.owner_type, o.owner_id, o.team_id, o.snoozed_until,
              o.response_due_at, o.resolution_due_at, o.first_response_at, o.resolved_at,
              o.escalation_level, o.escalation_reason, o.version,
              s.intent, s.intent_confidence, s.priority_score, s.priority_label,
              s.queue_key, s.escalation_required, s.sentiment, s.abuse_label,
              s.risk_level, s.summary_text, s.next_action,
              ct.primary_email, ct.display_name, ct.phone,
              st.thread_type AS interaction_type, st.platform AS social_platform,
              st.credential_family AS social_family, st.account_id AS social_account_id,
              st.provider_thread_id AS social_provider_thread_id, st.provider_post_id AS social_provider_post_id,
              st.root_comment_id AS social_root_comment_id, st.provider_status AS social_provider_status,
              et.account_key AS email_account_key, et.mailbox AS email_mailbox,
              (SELECT MAX(ae.occurred_at) FROM comms_hub_audit_events ae WHERE ae.conversation_id = c.id AND ae.action = 'autonomous_reply_sent') AS last_auto_sent_at,
              CAST((julianday('now') - julianday(c.last_message_at)) * 86400 AS INTEGER) AS age_seconds,
              CASE WHEN o.response_due_at IS NOT NULL AND o.response_due_at <= ? THEN 1 ELSE 0 END AS response_overdue
         FROM comms_hub_conversations c
         JOIN comms_hub_contacts ct ON ct.id = c.contact_id
         LEFT JOIN comms_hub_conversation_operations o ON o.conversation_id = c.id
         LEFT JOIN comms_hub_conversation_state s ON s.conversation_id = c.id
         LEFT JOIN comms_hub_social_threads st ON st.conversation_id = c.id
         LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
         ${where}) AS queue_rows
        ${page?.after ? "WHERE (-response_overdue, -COALESCE(priority_score, 0), COALESCE(last_message_at, ''), id) > (?, ?, ?, ?)" : ""}
        ORDER BY response_overdue DESC,
                 COALESCE(priority_score, 0) DESC,
                 COALESCE(last_message_at, '') ASC, id ASC
        LIMIT ?`,
      [observedAt, ...params, ...(page?.after ? [-page.after[0], -page.after[1], page.after[2], page.after[3]] : []), boundedLimit + (paged ? 1 : 0)]
    );
    const mapped = rows(result).map((row) => ({
      ...row,
      response_overdue: Boolean(row.response_overdue),
      escalation_required: Boolean(row.escalation_required),
    }));
    return page ? queuePageResult(mapped, boundedLimit, page) : mapped;
  }

  async listOperatorApprovals({ limit = 50, cursor = "" } = {}) {
    const observedAt = nowIso();
    const boundedLimit = Number.isInteger(Number(limit)) ? Math.min(Math.max(Number(limit), 1), 200) : 50;
    const params = [observedAt];
    let cursorAfter = null;
    if (cursor) {
      try { cursorAfter = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { cursorAfter = null; }
    }
    const cursorClause = cursorAfter && typeof cursorAfter.requested_at === "string" && typeof cursorAfter.id === "string"
      ? `AND (a.requested_at > ? OR (a.requested_at = ? AND a.id > ?))`
      : "";
    if (cursorClause) {
      params.push(cursorAfter.requested_at, cursorAfter.requested_at, cursorAfter.id);
    }
    const result = await this.d1.query(
      `SELECT a.id, a.conversation_id, a.action_type, a.target_type, a.risk_level, a.requested_at, a.expires_at,
              c.subject, ct.display_name, COUNT(*) OVER () AS total_count
         FROM comms_hub_approvals a JOIN comms_hub_conversations c ON c.id = a.conversation_id
         JOIN comms_hub_contacts ct ON ct.id = c.contact_id
         LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
        WHERE a.status = 'pending' AND (a.expires_at IS NULL OR a.expires_at > ?)
          AND (c.channel <> 'email' OR COALESCE(et.account_key, '') NOT IN ('admin', 'newsletter'))
          ${cursorClause}
        ORDER BY a.requested_at ASC, a.id ASC LIMIT ?`, [...params, boundedLimit + 1]);
    const items = rows(result);
    const hasMore = items.length > boundedLimit;
    const page = hasMore ? items.slice(0, -1) : items;
    let nextCursor = null;
    if (hasMore) {
      const last = page[page.length - 1];
      nextCursor = Buffer.from(JSON.stringify({ requested_at: last.requested_at, id: last.id })).toString("base64url");
    }
    return { observedAt, total: Number(page[0]?.total_count || 0), approvals: page.map(({ total_count, ...item }) => item), nextCursor, hasMore };
  }

  async listOperatorWorkflowEvidence() {
    const result = await this.d1.query(
      `SELECT workflow_key, status, COUNT(*) AS count, MAX(updated_at) AS last_updated_at,
              MIN(CASE WHEN status IN ('active','waiting') THEN next_action_at END) AS next_action_at
         FROM comms_hub_workflow_runs GROUP BY workflow_key, status ORDER BY workflow_key, status`, []);
    return { observedAt: nowIso(), workflows: rows(result) };
  }

  async updateConversationStatus({ conversationId, status, actor, expectedVersion = null, snoozedUntil = null, reason = "", at = nowIso() }) {
    if (!OPERATIONAL_STATUSES.has(status)) {
      throw new CommsHubError(400, "conversation_status_invalid", `Unsupported conversation status: ${status}.`);
    }
    await this.ensureConversationOperations(conversationId, actor, at);
    const versionClause = expectedVersion === null || expectedVersion === undefined ? "" : " AND version = ?";
    const params = [
      status,
      status === "snoozed" ? snoozedUntil : null,
      status === "resolved" ? at : null,
      status === "escalated" ? "high" : null,
      status === "escalated" ? text(reason, 1000) : null,
      actor,
      at,
      conversationId,
    ];
    if (versionClause) params.push(Number(expectedVersion));
    const result = await this.d1.query(
      `UPDATE comms_hub_conversation_operations
          SET operational_status = ?, snoozed_until = ?,
              resolved_at = CASE WHEN ? IS NOT NULL THEN ? ELSE resolved_at END,
              escalation_level = COALESCE(?, escalation_level),
              escalation_reason = COALESCE(?, escalation_reason),
              updated_by = ?, updated_at = ?, version = version + 1
        WHERE conversation_id = ?${versionClause}
        RETURNING *`,
      [
        status,
        status === "snoozed" ? snoozedUntil : null,
        status === "resolved" ? at : null,
        status === "resolved" ? at : null,
        status === "escalated" ? "high" : null,
        status === "escalated" ? text(reason, 1000) : null,
        actor,
        at,
        conversationId,
        ...(versionClause ? [Number(expectedVersion)] : []),
      ]
    );
    const updated = rows(result)[0] || null;
    if (!updated) {
      throw new CommsHubError(409, "conversation_version_conflict", "Conversation changed before this update could be applied.", {
        publicMessage: "Conversation was updated by another operation.",
      });
    }
    return updated;
  }

  async assignConversation({ conversationId, ownerType, ownerId, teamId = null, actor, expectedVersion = null, at = nowIso() }) {
    if (!new Set(["person", "team", "automation"]).has(ownerType)) {
      throw new CommsHubError(400, "assignment_owner_type_invalid", "Assignment owner type is invalid.");
    }
    if (!text(ownerId, 200)) throw new CommsHubError(400, "assignment_owner_missing", "Assignment owner is required.");
    await this.ensureConversationOperations(conversationId, actor, at);
    const versionClause = expectedVersion === null || expectedVersion === undefined ? "" : " AND version = ?";
    const result = await this.d1.query(
      `UPDATE comms_hub_conversation_operations
          SET owner_type = ?, owner_id = ?, team_id = ?, updated_by = ?, updated_at = ?, version = version + 1
        WHERE conversation_id = ?${versionClause}
        RETURNING *`,
      [ownerType, text(ownerId, 200), text(teamId, 200) || null, actor, at, conversationId,
        ...(versionClause ? [Number(expectedVersion)] : [])]
    );
    const updated = rows(result)[0] || null;
    if (!updated) throw new CommsHubError(409, "conversation_version_conflict", "Conversation assignment conflicted with another update.");
    return updated;
  }

  async createTag({ id, key, label, category = "general", actor, at = nowIso() }) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_tags (id, tag_key, label, category, created_by, created_at, active)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(tag_key) DO UPDATE SET label = excluded.label, category = excluded.category, active = 1
       RETURNING *`,
      [id, key, label, category, actor, at]
    );
    return rows(result)[0] || null;
  }

  async applyTags({ conversationIds, tagIds, actor, at = nowIso() }) {
    const statements = [];
    for (const conversationId of conversationIds) {
      for (const tagId of tagIds) {
        statements.push({
          sql: `INSERT OR IGNORE INTO comms_hub_conversation_tags
            (conversation_id, tag_id, applied_by, applied_at) VALUES (?, ?, ?, ?)`,
          params: [conversationId, tagId, actor, at],
        });
      }
    }
    if (!statements.length) return 0;
    await this.d1.batch(statements);
    return statements.length;
  }

  async removeTags({ conversationIds, tagIds }) {
    if (!conversationIds.length || !tagIds.length) return 0;
    const result = await this.d1.query(
      `DELETE FROM comms_hub_conversation_tags
        WHERE conversation_id IN (${placeholders(conversationIds.length)})
          AND tag_id IN (${placeholders(tagIds.length)})
        RETURNING conversation_id`,
      [...conversationIds, ...tagIds]
    );
    return rows(result).length;
  }

  async listConversationTags(conversationId) {
    const result = await this.d1.query(
      `SELECT t.id, t.tag_key, t.label, t.category, ct.applied_by, ct.applied_at
         FROM comms_hub_conversation_tags ct
         JOIN comms_hub_tags t ON t.id = ct.tag_id
        WHERE ct.conversation_id = ? AND t.active = 1
        ORDER BY t.category, t.label`,
      [conversationId]
    );
    return rows(result);
  }

  async addInternalNote({ id, conversationId, bodyText, actor, mentions = [], at = nowIso(), metadata = {} }) {
    const statements = [{
      sql: `INSERT INTO comms_hub_internal_notes
        (id, conversation_id, body_text, author, created_at, updated_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [id, conversationId, bodyText, actor, at, at, json(metadata)],
    }];
    for (const mentionedActor of mentions) {
      statements.push({
        sql: `INSERT INTO comms_hub_mentions
          (id, conversation_id, note_id, mentioned_actor, mentioned_by, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'unread', ?)`,
        params: [stableId("mnt", id, mentionedActor), conversationId, id, mentionedActor, actor, at],
      });
    }
    await this.d1.batch(statements);
    return { id, conversation_id: conversationId, body_text: bodyText, author: actor, created_at: at, mentions };
  }

  async listInternalNotes(conversationId) {
    const result = await this.d1.query(
      `SELECT n.*, GROUP_CONCAT(m.mentioned_actor) AS mentioned_actors
         FROM comms_hub_internal_notes n
         LEFT JOIN comms_hub_mentions m ON m.note_id = n.id
        WHERE n.conversation_id = ? AND n.deleted_at IS NULL
        GROUP BY n.id
        ORDER BY n.created_at ASC`,
      [conversationId]
    );
    return rows(result).map((row) => ({
      ...row,
      mentions: String(row.mentioned_actors || "").split(",").filter(Boolean),
      metadata: parseJson(row.metadata_json, {}),
    }));
  }

  async listMentions({ actor, status = "unread", limit = 100 }) {
    const result = await this.d1.query(
      `SELECT m.*, n.body_text AS note_text
         FROM comms_hub_mentions m
         LEFT JOIN comms_hub_internal_notes n ON n.id = m.note_id
        WHERE m.mentioned_actor = ? AND (? = '' OR m.status = ?)
        ORDER BY m.created_at DESC LIMIT ?`,
      [actor, status, status, Math.min(Math.max(Number(limit) || 50, 1), 200)]
    );
    return rows(result);
  }

  async markMention({ id, actor, status, at = nowIso() }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_mentions
          SET status = ?, read_at = CASE WHEN ? = 'read' THEN ? ELSE read_at END
        WHERE id = ? AND mentioned_actor = ?
        RETURNING *`,
      [status, status, at, id, actor]
    );
    return rows(result)[0] || null;
  }

  async upsertSavedReply({ id, key, label, channel, bodyTemplate, variables, actor, at = nowIso() }) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_saved_replies
        (id, reply_key, label, channel, body_template, variables_json, created_by, created_at, updated_at, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(reply_key) DO UPDATE SET
         label = excluded.label, channel = excluded.channel, body_template = excluded.body_template,
         variables_json = excluded.variables_json, updated_at = excluded.updated_at, active = 1
       RETURNING *`,
      [id, key, label, channel, bodyTemplate, json(variables), actor, at, at]
    );
    return rows(result)[0] || null;
  }

  async getSavedReply(key) {
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_saved_replies WHERE reply_key = ? AND active = 1`,
      [key]
    );
    return rows(result)[0] || null;
  }

  async listSavedReplies({ channel = "" } = {}) {
    const family = channelFamily(channel);
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_saved_replies
        WHERE active = 1 AND (? = '' OR channel IN ('any', ?, ?))
        ORDER BY label`,
      [channel, channel, family]
    );
    return rows(result).map((row) => ({ ...row, variables: parseJson(row.variables_json, []) }));
  }

  async ensureAttachmentReference({ id, messageId, provider, providerUrl = "", filename, status = "pending", createdAt = nowIso(), metadata = {} }) {
    await this.d1.query(
      `INSERT OR IGNORE INTO comms_hub_attachments
        (id, message_id, provider, provider_url, filename, status, created_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, messageId, provider, providerUrl, filename, status, createdAt, json(metadata)]
    );
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_attachments WHERE id = ? AND message_id = ?`,
      [id, messageId]
    );
    const attachment = rows(result)[0] || null;
    if (!attachment) throw new CommsHubError(409, "attachment_parent_mismatch", "Attachment does not belong to the supplied message.");
    return attachment;
  }

  async recordAttachmentObject(record) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_attachment_objects
        (id, attachment_id, bucket_name, object_key, sha256, size_bytes, content_type,
         scan_status, scan_provider, scan_reference, scanned_at, stored_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(attachment_id) DO UPDATE SET
         bucket_name = excluded.bucket_name, object_key = excluded.object_key,
         sha256 = excluded.sha256, size_bytes = excluded.size_bytes, content_type = excluded.content_type,
         scan_status = excluded.scan_status, scan_provider = excluded.scan_provider,
         scan_reference = excluded.scan_reference, scanned_at = excluded.scanned_at,
         metadata_json = excluded.metadata_json
       RETURNING *`,
      [record.id, record.attachmentId, record.bucketName, record.objectKey, record.sha256,
        record.sizeBytes, record.contentType, record.scanStatus, record.scanProvider || null,
        record.scanReference || null, record.scannedAt || null, record.storedAt, json(record.metadata || {})]
    );
    return rows(result)[0] || null;
  }

  async getAttachmentObject(attachmentId) {
    const result = await this.d1.query(
      `SELECT ao.*, a.filename, a.provider, a.status AS attachment_status
         FROM comms_hub_attachment_objects ao
         JOIN comms_hub_attachments a ON a.id = ao.attachment_id
        WHERE ao.attachment_id = ? AND ao.deleted_at IS NULL`,
      [attachmentId]
    );
    return rows(result)[0] || null;
  }

  async listAttachmentReviewStates(conversationId) {
    const result = await this.d1.query(
      `SELECT a.id AS attachment_id, a.status AS attachment_status,
              ao.object_key, ao.bucket_name, ao.sha256, ao.scan_status,
              ao.scan_provider, ao.scanned_at, ao.deleted_at
         FROM comms_hub_attachments a
         JOIN comms_hub_messages m ON m.id = a.message_id
         LEFT JOIN comms_hub_attachment_objects ao ON ao.attachment_id = a.id
        WHERE m.conversation_id = ? AND m.direction = 'inbound'`, [conversationId]
    );
    return rows(result);
  }

  async consumeWebhookNonce({ source, nonce, payloadSha256, receivedAt, expiresAt }) {
    const result = await this.d1.query(
      `INSERT OR IGNORE INTO comms_hub_webhook_nonces
        (source, nonce, payload_sha256, received_at, expires_at)
       VALUES (?, ?, ?, ?, ?) RETURNING nonce`,
      [source, nonce, payloadSha256, receivedAt, expiresAt]
    );
    return Boolean(rows(result).length);
  }

  async deleteExpiredWebhookNonces(at = nowIso()) {
    const result = await this.d1.query(
      `DELETE FROM comms_hub_webhook_nonces WHERE expires_at <= ? RETURNING nonce`,
      [at]
    );
    return rows(result).length;
  }

  async recordAuditEvent(event) {
    const fingerprint = event.idempotent ? sha256Hex(JSON.stringify({
      actor: event.actor, actorRole: event.actorRole, action: event.action, objectType: event.objectType,
      objectId: event.objectId || null, conversationId: event.conversationId || null, requestId: event.requestId || null,
      outcome: event.outcome, beforeSha256: event.beforeSha256 || null, afterSha256: event.afterSha256 || null, details: event.details || {},
    })) : null;
    const readIdempotent = async () => {
      const existing = rows(await this.d1.query(
        "SELECT * FROM comms_hub_audit_events WHERE id = ?", [event.id],
      ))[0];
      if (!existing) {
        const marker = rows(await this.d1.query(
          "SELECT * FROM comms_hub_audit_receipt_dedup WHERE id=?", [event.id],
        ))[0];
        if (!marker) return null;
        if (!fingerprint || marker.fingerprint !== fingerprint) {
          throw new CommsHubError(409, "audit_idempotency_conflict", "Archived durable audit identity conflicts with a different receipt.");
        }
        return { ...event, occurredAt: marker.occurred_at, chainPreviousSha256: marker.chain_previous_sha256,
          chainSha256: marker.chain_sha256, duplicate: true };
      }
      if (existing.actor !== event.actor || existing.actor_role !== event.actorRole || existing.action !== event.action ||
          existing.object_type !== event.objectType || existing.object_id !== (event.objectId || null) ||
          existing.conversation_id !== (event.conversationId || null) || existing.outcome !== event.outcome ||
          existing.request_id !== (event.requestId || null) || existing.before_sha256 !== (event.beforeSha256 || null) ||
          existing.after_sha256 !== (event.afterSha256 || null) ||
          existing.details_json !== json(event.details || {})) {
        throw new CommsHubError(409, "audit_idempotency_conflict", "Durable audit identity conflicts with a different receipt.");
      }
      return { ...event, occurredAt: existing.occurred_at, chainPreviousSha256: existing.chain_previous_sha256, chainSha256: existing.chain_sha256, duplicate: true };
    };
    if (event.idempotent) {
      const existing = await readIdempotent();
      if (existing) return existing;
    }
    // A D1 statement admits an event only against the currently committed
    // singleton head; a database trigger advances it in the same transaction.
    // A bounded retry re-hashes against a fresh head only after a definite CAS miss.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const heads = rows(await this.d1.query(
        "SELECT chain_sha256,chain_sequence,started_at FROM comms_hub_audit_forward_head WHERE singleton=1"
      ));
      if (heads.length !== 1 || !Number.isSafeInteger(heads[0].chain_sequence) || heads[0].chain_sequence < 0) {
        throw new CommsHubError(503, "audit_forward_head_unavailable", "Audit append checkpoint is unavailable.");
      }
      if (event.idempotent) {
        const sourceAt = Date.parse(event.idempotencySourceAt || event.occurredAt);
        const startedAt = Date.parse(heads[0].started_at);
        if (!Number.isFinite(sourceAt) || !Number.isFinite(startedAt) ||
            sourceAt <= startedAt || (event.action === "autonomous_reply_sent" && !event.idempotencySourceAt)) {
          // A legacy receipt may already be in an archive with no lookup
          // marker. Only an exact retained record may be reused in that case.
          throw new CommsHubError(409, "audit_legacy_receipt_reconciliation_required", "Legacy audit receipt needs explicit reconciliation; no historical event appended.");
        }
      }
      const previous = heads[0].chain_sha256;
      if (previous === null ? heads[0].chain_sequence !== 0 : typeof previous !== "string" || !/^[a-f0-9]{64}$/.test(previous)) {
        throw new CommsHubError(503, "audit_forward_head_invalid", "Audit append checkpoint is malformed.");
      }
      const canonical = JSON.stringify({
        id: event.id, occurredAt: event.occurredAt, actor: event.actor, actorRole: event.actorRole,
        action: event.action, objectType: event.objectType, objectId: event.objectId || null,
        conversationId: event.conversationId || null, requestId: event.requestId || null, outcome: event.outcome,
        beforeSha256: event.beforeSha256 || null, afterSha256: event.afterSha256 || null,
        details: event.details || {}, previous,
      });
      const chainSha256 = sha256Hex(canonical);
      const inserted = await this.d1.query(
        `INSERT INTO comms_hub_audit_events
          (id, occurred_at, actor, actor_role, action, object_type, object_id, conversation_id,
           request_id, outcome, before_sha256, after_sha256, details_json, chain_previous_sha256, chain_sha256, idempotency_fingerprint)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM comms_hub_audit_forward_head WHERE singleton=1 AND chain_sha256 IS ? AND chain_sequence = ?)
            AND NOT EXISTS (SELECT 1 FROM comms_hub_audit_receipt_dedup WHERE id=?)
         ON CONFLICT(id) DO NOTHING RETURNING id`,
        [event.id, event.occurredAt, event.actor, event.actorRole, event.action, event.objectType,
          event.objectId || null, event.conversationId || null, event.requestId || null, event.outcome,
          event.beforeSha256 || null, event.afterSha256 || null, json(event.details || {}), previous, chainSha256, fingerprint,
          previous, heads[0].chain_sequence, event.id]
      );
      if (rows(inserted)[0]?.id === event.id) return { ...event, chainPreviousSha256: previous, chainSha256 };
      const existing = await readIdempotent();
      if (existing) {
        if (event.idempotent) return existing;
        throw new CommsHubError(409, "audit_event_duplicate", "Audit event identity was already used.");
      }
    }
    throw new CommsHubError(503, "audit_forward_head_contended", "Audit append checkpoint was contended; no event was admitted.", {
      failureClass: "recoverable", retryable: true,
    });
  }

  async listAuditEvents({ conversationId = "", objectType = "", objectId = "", limit = 200 } = {}) {
    const clauses = [];
    const params = [];
    if (conversationId) { clauses.push("conversation_id = ?"); params.push(conversationId); }
    if (objectType) { clauses.push("object_type = ?"); params.push(objectType); }
    if (objectId) { clauses.push("object_id = ?"); params.push(objectId); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_audit_events ${where}
       ORDER BY occurred_at DESC, id DESC LIMIT ?`,
      [...params, Math.min(Math.max(Number(limit) || 100, 1), 500)]
    );
    return rows(result).map((row) => ({ ...row, details: parseJson(row.details_json, {}) }));
  }

  async upsertWorkflowDefinition(definition) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_workflow_definitions
        (id, workflow_key, version, name, status, definition_json, definition_sha256,
         created_by, created_at, activated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
      [definition.id, definition.key, definition.version, definition.name, definition.status,
        json(definition.definition), definition.sha256, definition.actor, definition.createdAt,
        definition.status === "active" ? definition.createdAt : null]
    );
    return rows(result)[0] || null;
  }

  async activateWorkflowDefinition({ key, version, actor, at = nowIso() }) {
    const results = await this.d1.batch([
      {
        sql: `UPDATE comms_hub_workflow_definitions
                SET status = 'retired', retired_at = ?
              WHERE workflow_key = ? AND status = 'active' AND version <> ?`,
        params: [at, key, version],
      },
      {
        sql: `UPDATE comms_hub_workflow_definitions
                SET status = 'active', activated_at = ?, retired_at = NULL
              WHERE workflow_key = ? AND version = ?
              RETURNING *`,
        params: [at, key, version],
      },
    ]);
    const activated = rows(results[1])[0] || null;
    if (!activated) throw new CommsHubError(404, "workflow_definition_not_found", "Workflow definition was not found.");
    return { ...activated, activated_by: actor };
  }

  async listWorkflowDefinitions({ key = "", status = "" } = {}) {
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_workflow_definitions
        WHERE (? = '' OR workflow_key = ?) AND (? = '' OR status = ?)
        ORDER BY workflow_key, version DESC`,
      [key, key, status, status]
    );
    return rows(result).map((row) => ({ ...row, definition: parseJson(row.definition_json, {}) }));
  }

  async getWorkflowDefinition({ key, version = null, activeOnly = false }) {
    const clauses = ["workflow_key = ?"];
    const params = [key];
    if (version !== null && version !== undefined) {
      clauses.push("version = ?");
      params.push(Number(version));
    }
    if (activeOnly) clauses.push("status = 'active'");
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_workflow_definitions
        WHERE ${clauses.join(" AND ")}
        ORDER BY version DESC LIMIT 1`,
      params
    );
    const row = rows(result)[0] || null;
    return row ? { ...row, definition: parseJson(row.definition_json, {}) } : null;
  }

  async upsertRoutingRule(rule) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_routing_rules
        (id, rule_key, priority, status, conditions_json, actions_json, stop_processing,
         created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(rule_key) DO UPDATE SET
         priority = excluded.priority, status = excluded.status,
         conditions_json = excluded.conditions_json, actions_json = excluded.actions_json,
         stop_processing = excluded.stop_processing, updated_at = excluded.updated_at
       RETURNING *`,
      [rule.id, rule.key, rule.priority, rule.status, json(rule.conditions), json(rule.actions),
        rule.stopProcessing ? 1 : 0, rule.actor, rule.createdAt, rule.createdAt]
    );
    return rows(result)[0] || null;
  }

  async listActiveRoutingRules() {
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_routing_rules WHERE status = 'active' ORDER BY priority ASC, rule_key ASC`
    );
    return rows(result).map((row) => ({
      ...row,
      conditions: parseJson(row.conditions_json, {}),
      actions: parseJson(row.actions_json, []),
      stop_processing: Boolean(row.stop_processing),
    }));
  }

  async scheduleDelayedAction(action) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_delayed_actions
        (id, conversation_id, action_type, payload_json, due_at, status, attempts, max_attempts,
         idempotency_key, next_attempt_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'scheduled', 0, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING
       RETURNING *`,
      [action.id, action.conversationId || null, action.actionType, json(action.payload || {}), action.dueAt,
        action.maxAttempts || 8, action.idempotencyKey, action.dueAt, action.actor, action.createdAt, action.createdAt]
    );
    if (rows(result)[0]) return rows(result)[0];
    const existing = await this.d1.query(`SELECT * FROM comms_hub_delayed_actions WHERE idempotency_key = ?`, [action.idempotencyKey]);
    return rows(existing)[0] || null;
  }

  async ensurePendingNotificationEmailActions({ at = nowIso() } = {}) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_delayed_actions
        (id, conversation_id, action_type, payload_json, due_at, status, attempts, max_attempts,
         idempotency_key, next_attempt_at, created_by, created_at, updated_at)
       SELECT 'delay_notification_email_' || n.id, NULL, 'notification_email',
              json_object('notificationId', n.id), ?, 'scheduled', 0, 6,
              'notification-email:' || n.id, ?, 'notification-recovery', ?, ?
         FROM comms_hub_notifications n
        WHERE n.email_requested = 1
          AND n.email_delivery_status IN ('pending','retry_pending')
          AND NOT EXISTS (
            SELECT 1 FROM comms_hub_delayed_actions da
             WHERE da.idempotency_key = 'notification-email:' || n.id
          )
       ON CONFLICT(idempotency_key) DO NOTHING
       RETURNING *`,
      [at, at, at, at]
    );
    return rows(result);
  }

  // Advance only never-attempted, unleased first replies created by the old
  // scheduler. Keep the original idempotency key and all send-time checks.
  async expediteLegacyFirstReplies({ at, before }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_delayed_actions
          SET due_at = ?, next_attempt_at = ?, updated_at = ?
        WHERE created_by = 'business-reply-scheduler'
          AND action_type IN ('reply_draft','email_reply','form_reply')
          AND status = 'scheduled' AND attempts = 0
          AND lease_owner IS NULL AND lease_expires_at IS NULL
          AND created_at <= ? AND due_at > ? AND next_attempt_at = due_at
          AND julianday(due_at) - julianday(created_at) > 1.0 / 24
          AND NOT EXISTS (
            SELECT 1 FROM comms_hub_messages m
            WHERE m.conversation_id = comms_hub_delayed_actions.conversation_id
              AND m.direction = 'outbound' AND m.created_at >= comms_hub_delayed_actions.created_at
          )
          AND NOT EXISTS (
            SELECT 1 FROM comms_hub_autonomy_outcomes o
            WHERE o.conversation_id = comms_hub_delayed_actions.conversation_id
              AND o.outcome = 'held_for_review'
          )
          AND EXISTS (
            SELECT 1 FROM comms_hub_conversations c
            LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
            WHERE c.id = comms_hub_delayed_actions.conversation_id
              AND c.channel IN ('email','form') AND c.status = 'open'
              AND COALESCE(et.account_key, '') NOT IN ('admin','newsletter')
          )
        RETURNING id`,
      [at, at, at, before, at]
    );
    return rows(result);
  }

  async claimDelayedAction({ workerId, now, leaseExpiresAt }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_delayed_actions
          SET status = 'leased', lease_owner = ?, lease_expires_at = ?,
              attempts = attempts + 1, updated_at = ?
        WHERE id = (
          SELECT da.id FROM comms_hub_delayed_actions da
          LEFT JOIN comms_hub_conversations c ON c.id = da.conversation_id
          LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
           WHERE da.attempts < da.max_attempts AND da.due_at <= ? AND da.next_attempt_at <= ?
             AND (da.conversation_id IS NULL OR c.id IS NOT NULL)
             AND (da.conversation_id IS NULL OR c.channel <> 'email' OR COALESCE(et.account_key, '') NOT IN ('admin', 'newsletter'))
             AND (da.status IN ('scheduled','failed') OR
                  (da.status = 'leased' AND (da.lease_expires_at IS NULL OR da.lease_expires_at <= ?)))
           ORDER BY da.due_at ASC LIMIT 1
        ) RETURNING *`,
      [workerId, leaseExpiresAt, now, now, now, now]
    );
    return rows(result)[0] || null;
  }

  async claimDelayedActionById({ id, workerId, now, leaseExpiresAt }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_delayed_actions
          SET status = 'leased', lease_owner = ?, lease_expires_at = ?,
              attempts = attempts + 1, updated_at = ?
        WHERE id = ? AND attempts < max_attempts AND due_at <= ? AND next_attempt_at <= ?
          AND status IN ('scheduled','failed')
          AND NOT EXISTS (
            SELECT 1 FROM comms_hub_conversations c
            LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
            WHERE c.id = comms_hub_delayed_actions.conversation_id
              AND c.channel = 'email' AND COALESCE(et.account_key, '') IN ('admin', 'newsletter')
          )
        RETURNING *`,
      [workerId, leaseExpiresAt, now, id, now, now]
    );
    return rows(result)[0] || null;
  }

  async claimDelayedActionForReplay({ id, workerId, now, leaseExpiresAt }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_delayed_actions
          SET status = 'leased', attempts = 1, next_attempt_at = ?, due_at = ?,
              lease_owner = ?, lease_expires_at = ?, failure_class = NULL, error = NULL, updated_at = ?
        WHERE id = ? AND status IN ('failed','quarantined')
          AND COALESCE(failure_class, '') != 'uncertain'
          AND NOT EXISTS (
            SELECT 1 FROM comms_hub_conversations c
            LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
            WHERE c.id = comms_hub_delayed_actions.conversation_id
              AND c.channel = 'email' AND COALESCE(et.account_key, '') IN ('admin','newsletter')
          )
          AND NOT EXISTS (
            SELECT 1 FROM comms_hub_notifications n
            WHERE comms_hub_delayed_actions.action_type = 'notification_email'
              AND n.id = json_extract(CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END, '$.notificationId')
              AND n.email_delivery_status IN ('sending','reconciliation_required')
          ) RETURNING *`,
      [now, now, workerId, leaseExpiresAt, now, id]
    );
    return rows(result)[0] || null;
  }

  async resetDelayedActionForReplay(id, at = nowIso()) {
    const result = await this.d1.query(
      `UPDATE comms_hub_delayed_actions
          SET status = 'scheduled', attempts = 0, next_attempt_at = ?, due_at = ?,
              lease_owner = NULL, lease_expires_at = NULL,
              failure_class = NULL, error = NULL, updated_at = ?
        WHERE id = ? AND status IN ('failed','quarantined')
          AND NOT EXISTS (
            SELECT 1 FROM comms_hub_conversations c
            LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
            WHERE c.id = comms_hub_delayed_actions.conversation_id
              AND c.channel = 'email' AND COALESCE(et.account_key, '') IN ('admin', 'newsletter')
          )
        RETURNING *`,
      [at, at, at, id]
    );
    return rows(result)[0] || null;
  }

  async resetDelayedActionForReplayByIdempotencyKey(idempotencyKey, at = nowIso()) {
    const result = await this.d1.query(
      `UPDATE comms_hub_delayed_actions
          SET status = 'scheduled', attempts = 0, next_attempt_at = ?, due_at = ?,
              lease_owner = NULL, lease_expires_at = NULL,
              failure_class = NULL, error = NULL, updated_at = ?
        WHERE idempotency_key = ? AND status IN ('failed','quarantined')
          AND NOT EXISTS (
            SELECT 1 FROM comms_hub_conversations c
            LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
            WHERE c.id = comms_hub_delayed_actions.conversation_id
              AND c.channel = 'email' AND COALESCE(et.account_key, '') IN ('admin', 'newsletter')
          )
        RETURNING *`,
      [at, at, at, idempotencyKey]
    );
    return rows(result)[0] || null;
  }

  async deferDelayedAction({ id, workerId, dueAt, at = nowIso() }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_delayed_actions
          SET status = 'scheduled', due_at = ?, next_attempt_at = ?,
              attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
              lease_owner = NULL, lease_expires_at = NULL, updated_at = ?,
              failure_class = NULL, error = NULL
        WHERE id = ? AND status = 'leased' AND lease_owner = ? RETURNING *`,
      [dueAt, dueAt, at, id, workerId]
    );
    if (!rows(result).length) throw new CommsHubError(409, 'delayed_action_lease_lost', 'Delayed action lease was lost.');
    return rows(result)[0];
  }

  async completeDelayedAction({ id, workerId, completedAt }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_delayed_actions
          SET status = 'complete', completed_at = ?, lease_owner = NULL,
              lease_expires_at = NULL, updated_at = ?, failure_class = NULL, error = NULL
        WHERE id = ? AND status = 'leased' AND lease_owner = ? RETURNING *`,
      [completedAt, completedAt, id, workerId]
    );
    if (!rows(result).length) throw new CommsHubError(409, "delayed_action_lease_lost", "Delayed action lease was lost.");
    return rows(result)[0];
  }

  async failDelayedAction({ id, workerId, status, failureClass, error, nextAttemptAt, failedAt }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_delayed_actions
          SET status = ?, failure_class = ?, error = ?, next_attempt_at = ?,
              lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND status = 'leased' AND lease_owner = ? RETURNING *`,
      [status, failureClass, text(error, 1000), nextAttemptAt, failedAt, id, workerId]
    );
    return rows(result)[0] || null;
  }

  async createEscalation(escalation) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_escalations
        (id, conversation_id, category, severity, reason, status, assigned_to,
         source, created_by, created_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)
       RETURNING *`,
      [escalation.id, escalation.conversationId, escalation.category, escalation.severity,
        escalation.reason, escalation.assignedTo || null, escalation.source, escalation.actor,
        escalation.createdAt, json(escalation.metadata || {})]
    );
    return rows(result)[0] || null;
  }

  async listEscalations({ status = "open", severity = "", limit = 100 } = {}) {
    const result = await this.d1.query(
      `SELECT e.*, c.channel, c.subject, c.last_message_at
         FROM comms_hub_escalations e
         JOIN comms_hub_conversations c ON c.id = e.conversation_id
        WHERE (? = '' OR e.status = ?) AND (? = '' OR e.severity = ?)
        ORDER BY CASE e.severity WHEN 'critical' THEN 0 ELSE 1 END, e.created_at ASC
        LIMIT ?`,
      [status, status, severity, severity, Math.min(Math.max(Number(limit) || 100, 1), 200)]
    );
    return rows(result);
  }

  async upsertSlaPolicy(policy) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_sla_policies
        (id, policy_key, channel, priority_label, first_response_minutes, resolution_minutes,
         business_hours_json, active, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(policy_key) DO UPDATE SET
         channel = excluded.channel, priority_label = excluded.priority_label,
         first_response_minutes = excluded.first_response_minutes,
         resolution_minutes = excluded.resolution_minutes,
         business_hours_json = excluded.business_hours_json,
         active = excluded.active, updated_at = excluded.updated_at
       RETURNING *`,
      [policy.id, policy.key, policy.channel, policy.priorityLabel, policy.firstResponseMinutes,
        policy.resolutionMinutes, json(policy.businessHours || {}), policy.active ? 1 : 0,
        policy.actor, policy.createdAt, policy.createdAt]
    );
    return rows(result)[0] || null;
  }

  async findSlaPolicy({ channel, priorityLabel }) {
    const family = channelFamily(channel);
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_sla_policies
        WHERE active = 1 AND channel IN (?, ?, 'any') AND priority_label IN (?, 'any')
        ORDER BY CASE WHEN channel = ? THEN 0 WHEN channel = ? THEN 1 ELSE 2 END,
                 CASE WHEN priority_label = ? THEN 0 ELSE 1 END
        LIMIT 1`,
      [channel, family, priorityLabel, channel, family, priorityLabel]
    );
    return rows(result)[0] || null;
  }

  async setConversationSla({ conversationId, responseDueAt, resolutionDueAt, actor, at = nowIso() }) {
    await this.ensureConversationOperations(conversationId, actor, at);
    const result = await this.d1.query(
      `UPDATE comms_hub_conversation_operations
          SET response_due_at = ?, resolution_due_at = ?, updated_by = ?, updated_at = ?, version = version + 1
        WHERE conversation_id = ? RETURNING *`,
      [responseDueAt, resolutionDueAt, actor, at, conversationId]
    );
    return rows(result)[0] || null;
  }

  async upsertAutonomousPolicy(policy) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_autonomous_reply_policies
        (id, policy_key, channel, intent, maximum_risk, minimum_confidence, require_evidence,
         allowed_hours_json, maximum_per_hour, status, created_by, approved_by,
         created_at, approved_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(policy_key) DO UPDATE SET
         channel = excluded.channel, intent = excluded.intent,
         maximum_risk = excluded.maximum_risk, minimum_confidence = excluded.minimum_confidence,
         require_evidence = excluded.require_evidence, allowed_hours_json = excluded.allowed_hours_json,
         maximum_per_hour = excluded.maximum_per_hour, status = excluded.status,
         approved_by = excluded.approved_by, approved_at = excluded.approved_at,
         updated_at = excluded.updated_at
       RETURNING *`,
      [policy.id, policy.key, policy.channel, policy.intent, policy.maximumRisk, policy.minimumConfidence,
        policy.requireEvidence ? 1 : 0, json(policy.allowedHours || {}), policy.maximumPerHour,
        policy.status, policy.actor, policy.approvedBy || null, policy.createdAt,
        policy.status === "active" ? policy.createdAt : null, policy.createdAt]
    );
    return rows(result)[0] || null;
  }

  async findAutonomousPolicy({ channel, intent }) {
    const family = channelFamily(channel);
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_autonomous_reply_policies
        WHERE status = 'active' AND channel IN (?, ?, 'any') AND intent IN (?, 'any')
        ORDER BY CASE WHEN channel = ? THEN 0 WHEN channel = ? THEN 1 ELSE 2 END,
                 CASE WHEN intent = ? THEN 0 ELSE 1 END
        LIMIT 1`,
      [channel, family, intent, channel, family, intent]
    );
    return rows(result)[0] || null;
  }

  async countAutonomousSendsSince(policyKey, since) {
    const usage = autonomousUsageSql(policyKey, since);
    const result = await this.d1.query(`SELECT ${usage.sql} AS count`, usage.params);
    return Number(rows(result)[0]?.count || 0);
  }

  async listClosedBeforeArchiveCutoff(cutoffIso, limit = 100) {
    const result = await this.d1.query(
      `SELECT c.id AS conversation_id,
              COALESCE(o.resolved_at, c.updated_at) AS closed_at,
              o.version,
              c.channel,
              c.contact_id
         FROM comms_hub_conversations c
         LEFT JOIN comms_hub_conversation_operations o ON o.conversation_id = c.id
         LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
        WHERE (c.channel <> 'email' OR COALESCE(et.account_key, '') NOT IN ('admin', 'newsletter'))
          AND (
              (o.operational_status = 'resolved' AND o.resolved_at IS NOT NULL AND o.resolved_at < ?)
           OR (c.status = 'closed' AND c.updated_at < ? AND COALESCE(o.operational_status, '') <> 'archived')
        )
        ORDER BY COALESCE(o.resolved_at, c.updated_at) ASC
        LIMIT ?`,
      [cutoffIso, cutoffIso, Math.min(Math.max(Number(limit) || 100, 1), 500)]
    );
    return rows(result);
  }

  async listResolvedBeforeArchiveCutoff(cutoffIso, limit = 100) {
    return this.listClosedBeforeArchiveCutoff(cutoffIso, limit);
  }

  async upsertRetentionPolicy(policy) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_retention_policies
        (id, policy_key, channel, retain_days, action, legal_hold_tag, active,
         created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(policy_key) DO UPDATE SET
         channel = excluded.channel, retain_days = excluded.retain_days,
         action = excluded.action, legal_hold_tag = excluded.legal_hold_tag,
         active = excluded.active, updated_at = excluded.updated_at
       RETURNING *`,
      [policy.id, policy.key, policy.channel, policy.retainDays, policy.action,
        policy.legalHoldTag || null, policy.active ? 1 : 0, policy.actor,
        policy.createdAt, policy.createdAt]
    );
    return rows(result)[0] || null;
  }

  async listDueRetentionCandidates(at = nowIso(), limit = 100) {
    const result = await this.d1.query(
      `SELECT c.id AS conversation_id, c.contact_id, c.channel, c.updated_at,
              p.id AS policy_id, p.policy_key, p.retain_days, p.action, p.legal_hold_tag
         FROM comms_hub_conversations c
         JOIN comms_hub_retention_policies p ON p.active = 1
          AND p.policy_key <> 'intelligence_reflection_365'
          AND (p.channel IN (c.channel, 'any') OR (c.channel IN ('social_dm','social_comment') AND p.channel = 'social'))
         LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
         LEFT JOIN comms_hub_conversation_operations o ON o.conversation_id = c.id
        WHERE (c.channel <> 'email' OR COALESCE(et.account_key, '') NOT IN ('admin', 'newsletter'))
          AND (COALESCE(o.operational_status, '') IN ('resolved','archived') OR c.status = 'closed')
          AND c.updated_at <= datetime(?, '-' || p.retain_days || ' days')
          AND NOT EXISTS (
            SELECT 1 FROM comms_hub_retention_jobs j
             WHERE j.conversation_id = c.id AND j.policy_id = p.id
               AND j.status IN ('pending','processing','complete')
          )
          AND (p.legal_hold_tag IS NULL OR NOT EXISTS (
            SELECT 1 FROM comms_hub_conversation_tags ct
            JOIN comms_hub_tags t ON t.id = ct.tag_id
            WHERE ct.conversation_id = c.id AND t.tag_key = p.legal_hold_tag
          ))
        ORDER BY c.updated_at ASC LIMIT ?`,
      [at, Math.min(Math.max(Number(limit) || 100, 1), 500)]
    );
    return rows(result);
  }

  async createRetentionJob(job) {
    const result = await this.d1.query(
      `INSERT OR IGNORE INTO comms_hub_retention_jobs
        (id, policy_id, contact_id, conversation_id, action, status,
         requested_by, requested_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)
       RETURNING *`,
      [job.id, job.policyId || null, job.contactId || null, job.conversationId || null,
        job.action, job.actor, job.requestedAt, json(job.metadata || {})]
    );
    return rows(result)[0] || null;
  }

  async getRetentionJobForReplay(id) {
    const result = await this.d1.query(
      `SELECT j.*, COALESCE(p.policy_key, 'manual') AS policy_key
         FROM comms_hub_retention_jobs j
         LEFT JOIN comms_hub_retention_policies p ON p.id = j.policy_id
        WHERE j.id = ?`,
      [id]
    );
    return rows(result)[0] || null;
  }

  async updateRetentionJob({ id, status, exportObjectKey = null, error = null, completedAt = null }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_retention_jobs
          SET status = ?, export_object_key = COALESCE(?, export_object_key),
              error = ?, completed_at = ?
        WHERE id = ? RETURNING *`,
      [status, exportObjectKey, error, completedAt, id]
    );
    return rows(result)[0] || null;
  }

  async anonymiseConversation({ conversationId, contactId, at = nowIso() }) {
    const pseudonym = `deleted-${sha256Hex(contactId).slice(0, 12)}`;
    const otherResult = await this.d1.query(
      `SELECT COUNT(*) AS count FROM comms_hub_conversations WHERE contact_id = ? AND id <> ?`,
      [contactId, conversationId]
    );
    const redactContact = Number(rows(otherResult)[0]?.count || 0) === 0;
    const statements = [
      {
        sql: `UPDATE comms_hub_messages SET sender = NULL, recipients_json = '[]', body_text = '[deleted]', body_html = NULL,
                metadata_json = '{"retention":"anonymised"}' WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_conversation_operations SET operational_status = 'archived', updated_by = 'retention', updated_at = ?, version = version + 1 WHERE conversation_id = ?`,
        params: [at, conversationId],
      },
    ];
    if (redactContact) {
      statements.push(
        {
          sql: `UPDATE comms_hub_contacts SET primary_email = NULL, display_name = ?, phone = NULL, updated_at = ? WHERE id = ?`,
          params: [pseudonym, at, contactId],
        },
        {
          sql: `DELETE FROM comms_hub_contact_aliases WHERE contact_id = ?`,
          params: [contactId],
        }
      );
    }
    await this.d1.batch(statements);
    return { conversationId, contactId, pseudonym: redactContact ? pseudonym : null, contactRedacted: redactContact, at };
  }

  async listAttachmentObjectsForConversation(conversationId) {
    const result = await this.d1.query(
      `SELECT ao.*, a.filename
         FROM comms_hub_attachment_objects ao
         JOIN comms_hub_attachments a ON a.id = ao.attachment_id
         JOIN comms_hub_messages m ON m.id = a.message_id
        WHERE m.conversation_id = ? AND ao.deleted_at IS NULL AND ao.scan_status = 'clean'`,
      [conversationId]
    );
    return rows(result);
  }

  async deleteConversationContent({ conversationId, contactId, at = nowIso() }) {
    const otherResult = await this.d1.query(
      `SELECT COUNT(*) AS count
         FROM comms_hub_conversations
        WHERE contact_id = ? AND id <> ?
          AND COALESCE(json_extract(metadata_json, '$.retention'), '') <> 'deleted'`,
      [contactId, conversationId]
    );
    const redactContact = Number(rows(otherResult)[0]?.count || 0) === 0;
    const pseudonym = `deleted-${sha256Hex(contactId).slice(0, 12)}`;
    const deletedHash = sha256Hex("{}");
    const statements = [
      {
        sql: `UPDATE comms_hub_attachment_objects
                SET deleted_at = ?, metadata_json = '{"retention":"deleted"}'
              WHERE attachment_id IN (
                SELECT a.id FROM comms_hub_attachments a
                JOIN comms_hub_messages m ON m.id = a.message_id
                WHERE m.conversation_id = ?
              )`,
        params: [at, conversationId],
      },
      {
        sql: `UPDATE comms_hub_attachments
                SET provider_url = '', filename = '[deleted]', status = 'deleted',
                    metadata_json = '{"retention":"deleted"}'
              WHERE message_id IN (SELECT id FROM comms_hub_messages WHERE conversation_id = ?)`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_messages
                SET sender = NULL, recipients_json = '[]', subject = '[deleted]',
                    body_text = '[deleted]', body_html = NULL,
                    metadata_json = '{"retention":"deleted"}'
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_internal_notes
                SET body_text = '[deleted]', deleted_at = ?, updated_at = ?,
                    metadata_json = '{"retention":"deleted"}'
              WHERE conversation_id = ?`,
        params: [at, at, conversationId],
      },
      { sql: `DELETE FROM comms_hub_mentions WHERE conversation_id = ?`, params: [conversationId] },
      { sql: `DELETE FROM comms_hub_search_documents WHERE conversation_id = ?`, params: [conversationId] },
      {
        sql: `UPDATE comms_hub_reply_drafts
                SET body_text = '[deleted]', evidence_ids_json = '[]',
                    metadata_json = '{"retention":"deleted"}', updated_at = ?
              WHERE conversation_id = ?`,
        params: [at, conversationId],
      },
      {
        sql: `UPDATE comms_hub_ai_evidence
                SET title = NULL, excerpt = '[deleted]', metadata_json = '{"retention":"deleted"}'
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_ai_runs
                SET rationale = NULL, error = NULL, metadata_json = '{"retention":"deleted"}'
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_intake_events
                SET payload_json = '{}', payload_sha256 = ?
              WHERE conversation_id = ?`,
        params: [deletedHash, conversationId],
      },
      {
        sql: `UPDATE comms_hub_social_events
                SET payload_json = '{}', payload_sha256 = ?
              WHERE conversation_id = ?`,
        params: [deletedHash, conversationId],
      },
      {
        sql: `UPDATE comms_hub_social_threads
                SET participant_id = NULL, metadata_json = '{"retention":"deleted"}', updated_at = ?
              WHERE conversation_id = ?`,
        params: [at, conversationId],
      },
      {
        sql: `UPDATE comms_hub_email_threads
                SET internet_message_id = NULL, references_json = '[]',
                    metadata_json = '{"retention":"deleted"}', updated_at = ?
              WHERE conversation_id = ?`,
        params: [at, conversationId],
      },
      {
        sql: `UPDATE comms_hub_chat_sessions
                SET visitor_id = ?, metadata_json = '{"retention":"deleted"}',
                    mode = 'closed', assigned_actor = NULL, takeover_ended_at = ?, updated_at = ?
              WHERE conversation_id = ?`,
        params: [pseudonym, at, at, conversationId],
      },
      {
        sql: `UPDATE comms_hub_channel_outbound_actions
                SET provider_response_json = NULL, error = NULL
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_social_outbound_actions
                SET provider_response_json = NULL, error = NULL
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_moderation_actions
                SET provider_response_json = NULL, error = NULL
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_approvals
                SET decision_reason = NULL, metadata_json = '{"retention":"deleted"}'
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_follow_ups
                SET reason = '[deleted]', error = NULL, metadata_json = '{"retention":"deleted"}'
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_workflow_runs
                SET data_json = '{"retention":"deleted"}'
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_workflow_events
                SET details_json = '{"retention":"deleted"}'
              WHERE workflow_run_id IN (SELECT id FROM comms_hub_workflow_runs WHERE conversation_id = ?)`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_delayed_actions
                SET payload_json = '{"retention":"deleted"}', error = NULL,
                    status = CASE WHEN status IN ('scheduled','leased','failed') THEN 'cancelled' ELSE status END,
                    updated_at = ?
              WHERE conversation_id = ?`,
        params: [at, conversationId],
      },
      {
        sql: `UPDATE comms_hub_escalations
                SET reason = '[deleted]', metadata_json = '{"retention":"deleted"}'
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_notifications
                SET title = 'Deleted conversation', body_text = '[deleted]',
                    metadata_json = '{"retention":"deleted"}'
              WHERE conversation_id = ?`,
        params: [conversationId],
      },
      {
        sql: `UPDATE comms_hub_quarantine_items
                SET payload_reference = NULL, error_message = NULL,
                    metadata_json = '{"retention":"deleted"}', updated_at = ?
              WHERE conversation_id = ?`,
        params: [at, conversationId],
      },
      {
        sql: `UPDATE comms_hub_conversations
                SET subject = '[deleted]', status = 'closed',
                    metadata_json = '{"retention":"deleted"}', updated_at = ?
              WHERE id = ?`,
        params: [at, conversationId],
      },
      {
        sql: `UPDATE comms_hub_conversation_operations
                SET operational_status = 'archived', owner_type = NULL, owner_id = NULL,
                    team_id = NULL, snoozed_until = NULL, escalation_reason = NULL,
                    updated_by = 'retention', updated_at = ?, version = version + 1
              WHERE conversation_id = ?`,
        params: [at, conversationId],
      },
    ];
    if (redactContact) {
      statements.push(
        {
          sql: `UPDATE comms_hub_contacts
                  SET primary_email = NULL, display_name = ?, phone = NULL, updated_at = ?
                WHERE id = ?`,
          params: [pseudonym, at, contactId],
        },
        { sql: `DELETE FROM comms_hub_contact_aliases WHERE contact_id = ?`, params: [contactId] },
        {
          sql: `UPDATE comms_hub_channel_identities
                  SET provider_contact_id = NULL, username = NULL, display_name = ?, avatar_url = NULL,
                      metadata_json = '{"retention":"deleted"}', updated_at = ?
                WHERE contact_id = ?`,
          params: [pseudonym, at, contactId],
        }
      );
    }
    await this.d1.batch(statements);
    return { conversationId, contactId, pseudonym: redactContact ? pseudonym : null, contactRedacted: redactContact, at };
  }

  async upsertQuarantineItem(item) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_quarantine_items
        (id, source_type, source_id, conversation_id, failure_class, status,
         payload_reference, error_code, error_message, attempts, idempotency_key,
         created_at, updated_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, 'quarantined', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_type, source_id) DO UPDATE SET
         failure_class = excluded.failure_class,
          status = CASE WHEN comms_hub_quarantine_items.status = 'replay_pending' THEN 'replay_pending' ELSE 'quarantined' END,
         payload_reference = excluded.payload_reference, error_code = excluded.error_code,
         error_message = excluded.error_message, attempts = MAX(comms_hub_quarantine_items.attempts, excluded.attempts),
         updated_at = excluded.updated_at, metadata_json = excluded.metadata_json
       RETURNING *`,
      [item.id, item.sourceType, item.sourceId, item.conversationId || null,
        item.failureClass, item.payloadReference || null, item.errorCode || null,
        text(item.errorMessage, 1000) || null, item.attempts || 0, item.idempotencyKey,
        item.createdAt, item.createdAt, json(item.metadata || {})]
    );
    return rows(result)[0] || null;
  }

  async listQuarantine({ status = "quarantined", failureClass = "", id = "", limit = 100 } = {}) {
    const result = await this.d1.query(
      `SELECT q.*, a.id AS action_id, a.status AS action_status, a.action_type,
              a.failure_class AS action_failure_class, c.channel, et.account_key,
              n.email_delivery_status
         FROM comms_hub_quarantine_items q
         LEFT JOIN comms_hub_delayed_actions a ON q.source_type = 'delayed_action' AND a.id = q.source_id
         LEFT JOIN comms_hub_conversations c ON c.id = a.conversation_id
         LEFT JOIN comms_hub_email_threads et ON et.conversation_id = c.id
         LEFT JOIN comms_hub_notifications n ON a.action_type = 'notification_email'
           AND n.id = json_extract(CASE WHEN json_valid(a.payload_json) THEN a.payload_json ELSE '{}' END, '$.notificationId')
        WHERE (? = '' OR q.status = ? OR (? = 'active' AND q.status IN ('quarantined','replay_pending'))
          OR (? = 'history' AND q.status IN ('replayed','resolved','dismissed')))
          AND (? = '' OR q.failure_class = ?) AND (? = '' OR q.id = ?)
        ORDER BY q.created_at ASC LIMIT ?`,
      [status, status, status, status, failureClass, failureClass, id, id, Math.min(Math.max(Number(limit) || 100, 1), 500)]
    );
    return rows(result).map((row) => ({ ...row, metadata: parseJson(row.metadata_json, {}) }));
  }

  async getQuarantineItem(id) {
    return (await this.listQuarantine({ status: "", id, limit: 1 }))[0] || null;
  }

  async recoverStaleQuarantineReplays({ at = nowIso() } = {}) {
    const before = new Date(Date.parse(at) - 30 * 60_000).toISOString();
    const eligible = `status = 'replay_pending' AND updated_at < ? AND source_type = 'delayed_action'
      AND NOT EXISTS (
        SELECT 1 FROM comms_hub_delayed_actions a
        LEFT JOIN comms_hub_notifications n ON a.action_type = 'notification_email'
          AND n.id = json_extract(CASE WHEN json_valid(a.payload_json) THEN a.payload_json ELSE '{}' END, '$.notificationId')
        WHERE a.id = source_id AND (a.status = 'leased' OR a.failure_class = 'uncertain'
          OR n.email_delivery_status IN ('sending','reconciliation_required'))
      )`;
    const result = await this.d1.batch([
      {
        sql: `UPDATE comms_hub_quarantine_attempts SET outcome = 'blocked',
                detail = 'Interrupted replay recovered after checking live source state.'
              WHERE outcome = 'started' AND quarantine_id IN (
                SELECT id FROM comms_hub_quarantine_items WHERE ${eligible}
              ) RETURNING id`,
        params: [before],
      },
      {
        sql: `UPDATE comms_hub_quarantine_items
                SET status = CASE WHEN EXISTS (SELECT 1 FROM comms_hub_delayed_actions a
                    WHERE a.id = source_id AND a.status = 'complete') THEN 'replayed' ELSE 'quarantined' END,
                    resolved_at = CASE WHEN EXISTS (SELECT 1 FROM comms_hub_delayed_actions a
                    WHERE a.id = source_id AND a.status = 'complete') THEN ? ELSE resolved_at END,
                    updated_at = ?, metadata_json = json_set(
                      CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END, '$.interruptedReplayRecoveredAt', ?)
              WHERE ${eligible} RETURNING id`,
        params: [at, at, at, before],
      },
    ]);
    return rows(result[1]).length;
  }

  async beginQuarantineReplay({ id, actor, at = nowIso() }) {
    const attemptId = stableId("qat", id, actor, at, randomUUID());
    const result = await this.d1.batch([
      {
        sql: `UPDATE comms_hub_quarantine_items
                SET status = 'replay_pending', attempts = attempts + 1, updated_at = ?,
                    metadata_json = json_set(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END, '$.replayToken', ?)
              WHERE id = ? AND status = 'quarantined' RETURNING *`,
        params: [at, attemptId, id],
      },
      {
        sql: `INSERT INTO comms_hub_quarantine_attempts
                (id, quarantine_id, attempt_number, actor, action, outcome, created_at)
              SELECT ?, id, attempts, ?, 'replay', 'started', ? FROM comms_hub_quarantine_items
               WHERE id = ? AND status = 'replay_pending' AND json_extract(metadata_json, '$.replayToken') = ?`,
        params: [attemptId, actor, at, id, attemptId],
      },
    ]);
    const item = rows(result[0])[0] || null;
    if (!item) throw new CommsHubError(409, "quarantine_not_replayable", "Quarantine item is not replayable.");
    return { item, attemptId };
  }

  async finishQuarantineReplay({ id, attemptId, outcome, detail = "", at = nowIso() }) {
    const status = outcome === "success" ? "replayed" : "quarantined";
    await this.d1.batch([
      {
        sql: `UPDATE comms_hub_quarantine_items SET status = ?, updated_at = ?, resolved_at = CASE WHEN ? = 'success' THEN ? ELSE resolved_at END WHERE id = ?`,
        params: [status, at, outcome, at, id],
      },
      {
        sql: `UPDATE comms_hub_quarantine_attempts SET outcome = ?, detail = ? WHERE id = ?`,
        params: [outcome, text(detail, 1000) || null, attemptId],
      },
    ]);
  }

  async createNotification(notification) {
    const emailRequested = notification.emailRequested ? 1 : 0;
    const result = await this.d1.query(
      `INSERT INTO comms_hub_notifications
        (id, actor, conversation_id, type, title, body_text, severity, status,
         email_requested, email_delivery_status, created_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING
       RETURNING *`,
      [notification.id, notification.actor, notification.conversationId || null,
        notification.type, notification.title, notification.bodyText, notification.severity,
        emailRequested, emailRequested ? 'pending' : 'not_requested', notification.createdAt, json(notification.metadata || {})]
    );
    const inserted = rows(result)[0] || null;
    if (inserted) return inserted;

    const existingResult = await this.d1.query(`SELECT * FROM comms_hub_notifications WHERE id = ?`, [notification.id]);
    const existing = rows(existingResult)[0] || null;
    if (!existing) {
      throw new CommsHubError(500, 'notification_insert_failed', 'Notification creation failed without a persisted record.');
    }
    const sameContract = existing.actor === notification.actor
      && (existing.conversation_id || null) === (notification.conversationId || null)
      && existing.type === notification.type
      && existing.title === notification.title
      && existing.body_text === notification.bodyText
      && existing.severity === notification.severity
      && Number(existing.email_requested || 0) === emailRequested;
    if (!sameContract) {
      throw new CommsHubError(409, 'notification_idempotency_conflict', 'Notification idempotency key was reused for different notification content.');
    }
    return existing;
  }

  async getNotification(id) {
    const result = await this.d1.query(`SELECT * FROM comms_hub_notifications WHERE id = ?`, [id]);
    const notification = rows(result)[0] || null;
    return notification ? { ...notification, metadata: parseJson(notification.metadata_json, {}) } : null;
  }

  async markNotificationEmailState({ id, status, providerMessageId = null, failureClass = null, error = null, at = nowIso() }) {
    const sent = status === 'sent';
    const result = await this.d1.query(
      `UPDATE comms_hub_notifications
          SET email_delivery_status = ?,
              email_sent_at = CASE WHEN ? THEN COALESCE(email_sent_at, ?) ELSE email_sent_at END,
              email_provider_message_id = CASE WHEN ? THEN COALESCE(?, email_provider_message_id) ELSE email_provider_message_id END,
              email_failure_class = ?, email_error = ?, email_last_attempt_at = ?
        WHERE id = ? AND email_requested = 1
        RETURNING *`,
      [status, sent ? 1 : 0, at, sent ? 1 : 0, providerMessageId || null,
        failureClass || null, text(error, 1000) || null, at, id]
    );
    return rows(result)[0] || null;
  }

  async reconcileNotificationEmail({ id, outcome, providerMessageId = null, actor = 'operator', at = nowIso() }) {
    const current = await this.getNotification(id);
    if (!current || !current.email_requested) {
      throw new CommsHubError(404, 'notification_email_not_found', 'Requested notification email was not found.');
    }
    if (current.email_delivery_status !== 'reconciliation_required') {
      throw new CommsHubError(409, 'notification_email_not_reconcilable', 'Notification email is not awaiting reconciliation.');
    }
    if (!['sent', 'retry', 'quarantined'].includes(outcome)) {
      throw new CommsHubError(400, 'notification_email_reconciliation_outcome_invalid', 'Reconciliation outcome must be sent, retry, or quarantined.');
    }
    if (outcome === 'sent' || outcome === 'quarantined') {
      const sent = outcome === 'sent';
      const result = await this.d1.batch([
        {
          sql: `UPDATE comms_hub_notifications
                  SET email_delivery_status = ?, email_failure_class = ?, email_error = ?,
                      email_sent_at = CASE WHEN ? THEN COALESCE(email_sent_at, ?) ELSE email_sent_at END,
                      email_provider_message_id = CASE WHEN ? THEN COALESCE(?, email_provider_message_id) ELSE email_provider_message_id END,
                      email_last_attempt_at = ?
                WHERE id = ? AND email_delivery_status = 'reconciliation_required'
                  AND NOT EXISTS (SELECT 1 FROM comms_hub_delayed_actions a
                    WHERE a.idempotency_key = ? AND a.status = 'leased') RETURNING *`,
          params: [outcome, sent ? null : 'manual', sent ? null : `Reconciled by ${actor}`,
            sent ? 1 : 0, at, sent ? 1 : 0, providerMessageId, at, id, `notification-email:${id}`],
        },
        {
          sql: `UPDATE comms_hub_delayed_actions SET status = ?, failure_class = ?, error = NULL,
                  completed_at = CASE WHEN ? THEN ? ELSE completed_at END, updated_at = ?
                WHERE idempotency_key = ? AND status IN ('scheduled','failed','quarantined')
                  AND EXISTS (SELECT 1 FROM comms_hub_notifications n WHERE n.id = ?
                    AND n.email_delivery_status = ? AND n.email_last_attempt_at = ?) RETURNING id`,
          params: [sent ? 'complete' : 'quarantined', sent ? null : 'manual', sent ? 1 : 0, at, at,
            `notification-email:${id}`, id, outcome, at],
        },
      ]);
      const reconciled = rows(result[0])[0];
      if (!reconciled) throw new CommsHubError(409, 'notification_email_not_reconcilable', 'Notification email changed or is being delivered. Refresh its status.');
      return reconciled;
    }
    return this.markNotificationEmailState({ id, status: 'retry_pending', failureClass: 'manual', error: `Retry authorised by ${actor}`, at });
  }

  async listNotifications({ actor, includeOwnerSystem = false, status = "unread", limit = 100 }) {
    const recipientScope = ownerNotificationScope(actor, includeOwnerSystem);
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_notifications
        WHERE ${recipientScope} AND (? = '' OR status = ?)
        ORDER BY created_at DESC LIMIT ?`,
      [actor, status, status, Math.min(Math.max(Number(limit) || 100, 1), 200)]
    );
    return rows(result).map((row) => ({ ...row, metadata: parseJson(row.metadata_json, {}) }));
  }

  async markNotification({ id, actor, includeOwnerSystem = false, status, at = nowIso() }) {
    const recipientScope = ownerNotificationScope(actor, includeOwnerSystem);
    const result = await this.d1.query(
      `UPDATE comms_hub_notifications
          SET status = ?, read_at = CASE WHEN ? = 'read' THEN ? ELSE read_at END
        WHERE id = ? AND ${recipientScope} RETURNING *`,
      [status, status, at, id, actor]
    );
    return rows(result)[0] || null;
  }

  async upsertEmailThread(thread) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_email_threads
        (id, conversation_id, account_key, mailbox, provider_thread_key,
         internet_message_id, references_json, last_uid, created_at, updated_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_key, mailbox, provider_thread_key) DO UPDATE SET
         internet_message_id = COALESCE(excluded.internet_message_id, comms_hub_email_threads.internet_message_id),
         references_json = excluded.references_json,
         last_uid = COALESCE(excluded.last_uid, comms_hub_email_threads.last_uid),
         updated_at = excluded.updated_at, metadata_json = excluded.metadata_json
       RETURNING *`,
      [thread.id, thread.conversationId, thread.accountKey, thread.mailbox,
        thread.providerThreadKey, thread.internetMessageId || null, json(thread.references || []),
        thread.lastUid || null, thread.createdAt, thread.updatedAt || thread.createdAt,
        json(thread.metadata || {})]
    );
    return rows(result)[0] || null;
  }

  async findEmailThread({ accountKey, mailbox, providerThreadKey, internetMessageId = "" }) {
    const result = await this.d1.query(
      `SELECT * FROM (
         SELECT t.*, CASE
           WHEN ? <> '' AND t.internet_message_id = ? THEN 0
           WHEN ? <> '' AND EXISTS (SELECT 1 FROM comms_hub_messages m
                         WHERE m.conversation_id = t.conversation_id AND m.provider_message_id = ?) THEN 1
           WHEN t.provider_thread_key = ? THEN 2
           WHEN ? <> '' AND EXISTS (SELECT 1 FROM comms_hub_messages m
                         WHERE m.conversation_id = t.conversation_id AND m.provider_message_id = ?) THEN 3
           ELSE 4 END AS match_rank
           FROM comms_hub_email_threads t
          WHERE t.account_key = ? AND t.mailbox = ?
       ) AS candidates WHERE match_rank < 4
        ORDER BY match_rank, updated_at DESC, id ASC LIMIT 1`,
      [internetMessageId, internetMessageId, internetMessageId, internetMessageId, providerThreadKey,
        providerThreadKey, providerThreadKey, accountKey, mailbox]
    );
    return rows(result)[0] || null;
  }

  async upsertChatSession(session) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_chat_sessions
        (id, conversation_id, provider, provider_session_id, website_id, visitor_id,
         mode, assigned_actor, created_at, updated_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider, website_id, provider_session_id) DO UPDATE SET
         visitor_id = excluded.visitor_id, updated_at = excluded.updated_at,
         metadata_json = excluded.metadata_json
       RETURNING *`,
      [session.id, session.conversationId, session.provider, session.providerSessionId,
        session.websiteId, session.visitorId, session.mode || "automation",
        session.assignedActor || null, session.createdAt, session.updatedAt || session.createdAt,
        json(session.metadata || {})]
    );
    return rows(result)[0] || null;
  }

  async getChatSessionByConversation(conversationId) {
    const result = await this.d1.query(`SELECT * FROM comms_hub_chat_sessions WHERE conversation_id = ?`, [conversationId]);
    return rows(result)[0] || null;
  }

  async getChatSession({ provider = "coginpal", websiteId, providerSessionId }) {
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_chat_sessions
        WHERE provider = ? AND website_id = ? AND provider_session_id = ?
        LIMIT 1`,
      [provider, websiteId, providerSessionId]
    );
    return rows(result)[0] || null;
  }

  async countRecentChatInbound({ conversationId, since }) {
    const result = await this.d1.query(
      `SELECT COUNT(*) AS count FROM comms_hub_messages
        WHERE conversation_id = ? AND direction = 'inbound' AND received_at >= ?`,
      [conversationId, since]
    );
    return Number(rows(result)[0]?.count || 0);
  }

  async listChatMessages({ conversationId, after = "", limit = 100 }) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 250);
    const incremental = Boolean(after);
    const result = incremental
      ? await this.d1.query(
        `SELECT id, direction, sender, body_text, provider_message_id, received_at, created_at, metadata_json
           FROM comms_hub_messages
          WHERE conversation_id = ? AND received_at > ?
          ORDER BY received_at ASC, id ASC
          LIMIT ?`,
        [conversationId, after, safeLimit]
      )
      : await this.d1.query(
        `SELECT id, direction, sender, body_text, provider_message_id, received_at, created_at, metadata_json
           FROM comms_hub_messages
          WHERE conversation_id = ?
          ORDER BY received_at DESC, id DESC
          LIMIT ?`,
        [conversationId, safeLimit]
      );
    const messages = rows(result).map((row) => ({
      id: row.id,
      direction: row.direction,
      sender: row.sender || null,
      bodyText: row.body_text || "",
      providerMessageId: row.provider_message_id || null,
      receivedAt: row.received_at,
      createdAt: row.created_at,
      metadata: parseJson(row.metadata_json, {}),
    }));
    // A reconnect should receive the newest bounded history, displayed oldest to
    // newest. Cursor-based sync remains forward-only and already arrives ASC.
    return incremental ? messages : messages.reverse();
  }

  async updateChatTakeover({ conversationId, mode, actor = null, at = nowIso() }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_chat_sessions
          SET mode = ?, assigned_actor = ?,
              takeover_requested_at = CASE WHEN ? = 'takeover_requested' THEN ? ELSE takeover_requested_at END,
              takeover_started_at = CASE WHEN ? = 'human' THEN ? ELSE takeover_started_at END,
              takeover_ended_at = CASE WHEN ? IN ('automation','closed') THEN ? ELSE takeover_ended_at END,
              updated_at = ?
        WHERE conversation_id = ? RETURNING *`,
      [mode, actor, mode, at, mode, at, mode, at, at, conversationId]
    );
    return rows(result)[0] || null;
  }

  async indexSearchDocument(document) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_search_documents
        (id, object_type, object_id, conversation_id, contact_id, channel,
         searchable_text, metadata_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(object_type, object_id) DO UPDATE SET
         conversation_id = excluded.conversation_id, contact_id = excluded.contact_id,
         channel = excluded.channel, searchable_text = excluded.searchable_text,
         metadata_json = excluded.metadata_json, updated_at = excluded.updated_at
       RETURNING *`,
      [document.id, document.objectType, document.objectId, document.conversationId || null,
        document.contactId || null, document.channel || null, document.searchableText,
        json(document.metadata || {}), document.updatedAt]
    );
    return rows(result)[0] || null;
  }

  async search({ query, objectType = "", channel = "", contactId = "", conversationId = "", limit = 100 }) {
    const tokens = text(query, 500).toLowerCase().split(/\s+/).filter((token) => token.length >= 2).slice(0, 10);
    if (!tokens.length) return [];
    const clauses = tokens.map(() => "LOWER(searchable_text) LIKE ? ESCAPE '\\'");
    const params = tokens.map((token) => `%${token.replace(/[%_]/g, "\\$&")}%`);
    if (objectType) { clauses.push("object_type = ?"); params.push(objectType); }
    if (channel) { clauses.push("channel = ?"); params.push(channel); }
    if (contactId) { clauses.push("contact_id = ?"); params.push(contactId); }
    if (conversationId) { clauses.push("conversation_id = ?"); params.push(conversationId); }
    const result = await this.d1.query(
      `SELECT * FROM comms_hub_search_documents
        WHERE ${clauses.join(" AND ")}
        ORDER BY updated_at DESC LIMIT ?`,
      [...params, Math.min(Math.max(Number(limit) || 50, 1), 200)]
    );
    return rows(result).map((row) => ({ ...row, metadata: parseJson(row.metadata_json, {}) }));
  }

  async metrics({ from, to }) {
    const [volume, response, resolution, automation, failures, channel, autonomyOutcomes, newsletterOutcomes] = await Promise.all([
      this.d1.query(
        `SELECT COUNT(*) AS conversations,
                SUM((SELECT COUNT(*) FROM comms_hub_messages m WHERE m.conversation_id = c.id)) AS messages
           FROM comms_hub_conversations c WHERE c.created_at >= ? AND c.created_at < ?`, [from, to]
      ),
      this.d1.query(
        `SELECT AVG((julianday(o.first_response_at) - julianday(c.created_at)) * 86400) AS average_seconds,
                COUNT(o.first_response_at) AS measured
           FROM comms_hub_conversation_operations o
           JOIN comms_hub_conversations c ON c.id = o.conversation_id
          WHERE c.created_at >= ? AND c.created_at < ? AND o.first_response_at IS NOT NULL`, [from, to]
      ),
      this.d1.query(
        `SELECT AVG((julianday(o.resolved_at) - julianday(c.created_at)) * 86400) AS average_seconds,
                COUNT(o.resolved_at) AS resolved
           FROM comms_hub_conversation_operations o
           JOIN comms_hub_conversations c ON c.id = o.conversation_id
          WHERE c.created_at >= ? AND c.created_at < ? AND o.resolved_at IS NOT NULL`, [from, to]
      ),
      this.d1.query(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN json_extract(details_json, '$.automated') = 1 THEN 1 ELSE 0 END) AS automated
           FROM comms_hub_audit_events
          WHERE action IN ('reply_sent','autonomous_reply_sent') AND occurred_at >= ? AND occurred_at < ?`, [from, to]
      ),
      this.d1.query(
        `SELECT failure_class, COUNT(*) AS count FROM comms_hub_quarantine_items
          WHERE created_at >= ? AND created_at < ? GROUP BY failure_class`, [from, to]
      ),
      this.d1.query(
        `SELECT channel, COUNT(*) AS conversations,
                SUM((SELECT COUNT(*) FROM comms_hub_messages m WHERE m.conversation_id = c.id)) AS messages
           FROM comms_hub_conversations c
          WHERE c.created_at >= ? AND c.created_at < ? GROUP BY channel ORDER BY channel`, [from, to]
      ),
      this.d1.query(`SELECT channel, outcome, reason, COUNT(*) AS count
        FROM comms_hub_autonomy_outcomes WHERE first_decided_at >= ? AND first_decided_at < ?
        GROUP BY channel, outcome, reason`, [from, to]),
      this.d1.query(`SELECT status AS outcome, COUNT(*) AS count FROM newsletter_confirmation_deliveries
        WHERE created_at >= ? AND created_at < ? GROUP BY status
        UNION ALL SELECT event_type AS outcome, COUNT(*) AS count FROM newsletter_consent_events
        WHERE occurred_at >= ? AND occurred_at < ? AND event_type IN ('consent_requested','consent_confirmed','consent_withdrawn')
        GROUP BY event_type`, [from, to, from, to]),
    ]);
    const automationRow = rows(automation)[0] || {};
    const total = Number(automationRow.total || 0);
    return {
      period: { from, to },
      volume: rows(volume)[0] || { conversations: 0, messages: 0 },
      responseTime: rows(response)[0] || { average_seconds: null, measured: 0 },
      resolutionTime: rows(resolution)[0] || { average_seconds: null, resolved: 0 },
      automation: {
        total,
        automated: Number(automationRow.automated || 0),
        rate: total ? Number(automationRow.automated || 0) / total : 0,
      },
      failures: rows(failures),
      channels: rows(channel),
      autonomyOutcomes: rows(autonomyOutcomes),
      newsletterConfirmations: rows(newsletterOutcomes),
    };
  }

  async recordAutonomyOutcome({ conversationId, channel, outcome, reason = null, at = nowIso(),
    ledgerEnabled = false, sourceRef = null, intentCode = "unknown", policyVersion = null,
    riskBand = "unknown", confidenceBand = "unknown", confidenceScore = null, confidenceCandidateDecision = null }) {
    if (!['held_for_review', 'auto_sent'].includes(outcome)) throw new TypeError('Invalid autonomy outcome.');
    const allowedReasons = ['low_confidence', 'attachment_review', 'approval_required', 'safety_or_conduct', 'missing_information', 'automation_disabled', 'rate_limited'];
    const safeChannel = COMMS_AUTONOMY_CHANNELS.includes(channel) ? channel : 'other';
    const safeReason = outcome === 'auto_sent' ? null : allowedReasons.includes(reason) ? reason : 'missing_information';
    await this.d1.query(`INSERT INTO comms_hub_autonomy_outcomes
      (conversation_id, channel, outcome, reason, first_decided_at, updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(conversation_id) DO UPDATE SET outcome=excluded.outcome, reason=excluded.reason, updated_at=excluded.updated_at
      WHERE comms_hub_autonomy_outcomes.outcome <> 'auto_sent'`, [conversationId, safeChannel, outcome, safeReason, at, at]);
    if (ledgerEnabled) {
      try {
        const suppliedActionRef = String(sourceRef || "");
        const actionRef = /^src_[0-9a-hjkmnp-tv-z]{26}$/.test(suppliedActionRef)
          ? suppliedActionRef
          : stableId("src", "comms_hub", conversationId, outcome, safeReason || "", at);
        const existing = rows(await this.d1.query(
          `SELECT decision_id FROM comms_hub_decision_subject_links WHERE subject_type='source_action' AND subject_ref=?`,
          [actionRef]
        ))[0];
        if (existing) return { decisionId: existing.decision_id, duplicate: true };
        const decisionId = stableId("dec", "comms_hub", actionRef);
        const statusEventId = stableId("ats", decisionId, "pending");
        const outcomeEventId = stableId("oev", decisionId, outcome);
        const knownIntents = ["general_enquiry", "case_study_contribution", "podcast_contribution", "support_request",
          "commercial_enquiry", "complaint", "social_engagement", "spam", "unknown", "outreach_pitch", "outreach_reply"];
        const safeIntent = knownIntents.includes(intentCode) ? intentCode : "unknown";
        const safeRisk = ["low","medium","high","unknown"].includes(riskBand) ? riskBand : "unknown";
        const safeConfidence = ["low","medium","high","unknown"].includes(confidenceBand) ? confidenceBand : "unknown";
        const exactConfidence = Number.isFinite(confidenceScore) && confidenceScore >= 0 && confidenceScore <= 1 ? confidenceScore : null;
        const counterfactual = outcome === "auto_sent" && policyVersion === "smart-response/v3" && exactConfidence !== null
          && ["v1_keep","v1_hold"].includes(confidenceCandidateDecision) ? confidenceCandidateDecision : null;
        const conversationRows = rows(await this.d1.query(`SELECT c.contact_id, p.primary_email
          FROM comms_hub_conversations c LEFT JOIN comms_hub_contacts p ON p.id=c.contact_id WHERE c.id=?`, [conversationId]));
        const contactId = conversationRows[0]?.contact_id || null;
        const email = String(conversationRows[0]?.primary_email || "").trim().toLowerCase();
        const domain = email.includes("@") ? email.slice(email.lastIndexOf("@") + 1) : "";
        const suppressed = rows(await this.d1.query(`SELECT 1 AS matched FROM comms_hub_outreach_suppression
          WHERE (? <> '' AND lower(email)=?) OR (? <> '' AND lower(domain)=?) LIMIT 1`, [email,email,domain,domain]))[0];
        if (suppressed) return { recorded: false, suppressed: true };
        const statements = [
          { sql: `INSERT OR IGNORE INTO comms_hub_decision_records
            (decision_id,service_key,channel,intent_code,action_class,decision_code,risk_band,confidence_band,policy_version,parameter_version,
             confidence_score,confidence_candidate_decision,occurred_at)
            SELECT ?,'comms_hub',?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (
              SELECT 1 FROM comms_hub_decision_subject_links WHERE subject_type='source_action' AND subject_ref=?)`,
            params: [decisionId,safeChannel,safeIntent,outcome === "auto_sent" ? "autonomous" : "held",outcome,safeRisk,safeConfidence,
              typeof policyVersion === "string" && policyVersion.trim() ? policyVersion.trim().slice(0,80) : null,
              PARAMETER_SET_VERSION,exactConfidence,counterfactual,at,actionRef] },
          { sql: `INSERT OR IGNORE INTO comms_hub_decision_subject_links(decision_id,subject_type,subject_ref,created_at)
            SELECT ?,'source_action',?,? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
            params: [decisionId,actionRef,at,decisionId] },
          { sql: `INSERT OR IGNORE INTO comms_hub_decision_subject_links(decision_id,subject_type,subject_ref,created_at)
            SELECT ?,'comms_conversation',?,? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
            params: [decisionId,conversationId,at,decisionId] },
          { sql: `INSERT OR IGNORE INTO comms_hub_attribution_status_events(status_event_id,decision_id,status,occurred_at)
            SELECT ?,?,'pending',? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
            params: [statusEventId,decisionId,at,decisionId] },
          { sql: `INSERT OR IGNORE INTO comms_hub_outcome_events(outcome_event_id,decision_id,outcome_code,source_class,trust_level,occurred_at)
            SELECT ?,?,?, 'system', ?, ? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
            params: [outcomeEventId,decisionId,outcome,outcome === "auto_sent" ? "authoritative" : "trusted",at,decisionId] },
          { sql: `INSERT OR IGNORE INTO comms_hub_attribution_projection(decision_id,status,due_at,updated_at)
            SELECT ?,'pending',?,? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
            params: [decisionId, attributionDeadline(at, safeChannel, outcome), at, decisionId] },
        ];
        if (contactId) statements.push({
          sql: `INSERT OR IGNORE INTO comms_hub_decision_subject_links(decision_id,subject_type,subject_ref,created_at)
            SELECT ?,'comms_contact',?,? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
          params: [decisionId,contactId,at,decisionId],
        });
        await this.d1.batch(statements);
        if (outcome === "auto_sent") {
          const batchSize = 40;
          while (true) {
            const earlier = rows(await this.d1.query(`SELECT d.decision_id FROM comms_hub_decision_records d
              JOIN comms_hub_decision_subject_links l ON l.decision_id=d.decision_id
                AND l.subject_type='comms_conversation' AND l.subject_ref=?
              JOIN comms_hub_attribution_projection p ON p.decision_id=d.decision_id
              WHERE p.status='pending' AND julianday(d.occurred_at) < julianday(?)
                AND p.due_at IS NOT NULL AND julianday(p.due_at) > julianday(?)
              ORDER BY d.occurred_at, d.decision_id LIMIT ?`, [conversationId, at, at, batchSize]));
            if (!earlier.length) break;
            const confounding = [];
            for (const prior of earlier) {
              const statusEventId = stableId("ats", prior.decision_id, "confounded", decisionId);
              confounding.push(
                { sql: `INSERT OR IGNORE INTO comms_hub_attribution_status_events
                  (status_event_id,decision_id,status,reason_code,occurred_at)
                  SELECT ?,?,'confounded','subsequent_autonomous_reply',?
                  WHERE EXISTS (SELECT 1 FROM comms_hub_attribution_projection
                    WHERE decision_id=? AND status='pending' AND julianday(due_at) > julianday(?))`,
                  params: [statusEventId, prior.decision_id, at, prior.decision_id, at] },
                { sql: `UPDATE comms_hub_attribution_projection SET status='confounded',updated_at=?
                  WHERE decision_id=? AND status='pending' AND julianday(due_at) > julianday(?)`,
                  params: [at, prior.decision_id, at] },
              );
            }
            await this.d1.batch(confounding);
          }
        }
        const stored = rows(await this.d1.query(
          `SELECT decision_id FROM comms_hub_decision_subject_links WHERE subject_type='source_action' AND subject_ref=?`,
          [actionRef]
        ))[0];
        return { recorded: Boolean(stored), decisionId: stored?.decision_id || decisionId, duplicate: stored?.decision_id !== decisionId };
      } catch (error) {
        log.error("commsHub.intelligence_ledger_capture_failed", { code: String(error?.code || "capture_failed").slice(0,80) });
      }
    }
    return { recorded: false };
  }

  async intelligenceMetrics({ from, to }) {
    const [decisions, outcomes, attribution, corrections] = await Promise.all([
      this.d1.query(`SELECT service_key,channel,action_class,decision_code,COUNT(*) AS count
        FROM comms_hub_decision_records WHERE occurred_at >= ? AND occurred_at < ?
        GROUP BY service_key,channel,action_class,decision_code ORDER BY service_key,channel,action_class,decision_code`, [from,to]),
      this.d1.query(`SELECT o.outcome_code,o.source_class,o.trust_level,COUNT(*) AS count
        FROM comms_hub_outcome_events o JOIN comms_hub_decision_records d USING(decision_id)
        WHERE d.occurred_at >= ? AND d.occurred_at < ?
        GROUP BY o.outcome_code,o.source_class,o.trust_level ORDER BY o.outcome_code,o.source_class,o.trust_level`, [from,to]),
      this.d1.query(`SELECT COALESCE(p.status,'missing') AS status,COUNT(*) AS count
        FROM comms_hub_decision_records d
        LEFT JOIN comms_hub_attribution_projection p USING(decision_id)
        WHERE d.occurred_at >= ? AND d.occurred_at < ?
        GROUP BY COALESCE(p.status,'missing')`, [from,to]),
      this.d1.query(`SELECT c.correction_category,c.correction_type,COUNT(*) AS count
        FROM comms_hub_operator_corrections c JOIN comms_hub_decision_records d USING(decision_id)
        WHERE d.occurred_at >= ? AND d.occurred_at < ?
        GROUP BY c.correction_category,c.correction_type ORDER BY c.correction_category,c.correction_type`, [from,to]),
    ]);
    const attributionCounts = Object.fromEntries(["pending","observed","expired_no_signal","confounded","missing"].map((status) => [status,0]));
    for (const row of rows(attribution)) attributionCounts[row.status] = Number(row.count || 0);
    return {
      period: { from, to },
      queryComplete: true,
      decisions: rows(decisions),
      outcomes: rows(outcomes),
      attribution: attributionCounts,
      corrections: rows(corrections),
    };
  }

  async intelligenceCompetenceRows({ from, to, limit = 5000 }) {
    const safeLimit = Math.min(Math.max(Math.trunc(Number(limit)) || 5000, 1), 10000);
    const linked = `EXISTS (SELECT 1 FROM comms_hub_decision_subject_links l WHERE l.decision_id=d.decision_id
      AND l.subject_type IN ('comms_contact','outreach_target','book_feature_opportunity'))`;
    const count = rows(await this.d1.query(`SELECT COUNT(*) AS count,
      COUNT(CASE WHEN ${linked} THEN 1 END) AS eligible FROM comms_hub_decision_records d
      WHERE d.occurred_at >= ? AND d.occurred_at < ?`, [from,to]));
    const total = Number(count[0]?.count || 0);
    const eligible = Number(count[0]?.eligible || 0);
    const result = rows(await this.d1.query(`SELECT d.service_key,d.channel,d.intent_code,d.risk_band,
        COALESCE(p.status,'missing') AS attribution_status,
        (SELECT o.outcome_code FROM comms_hub_outcome_events o WHERE o.decision_id=d.decision_id
          AND o.source_class IN ('system','operator') AND o.trust_level IN ('authoritative','trusted')
          AND o.outcome_code IN ('resolved','published','converted','wrong_autonomous_action','complaint','opt_out','bounce','privacy_incident','policy_breach')
          ORDER BY CASE WHEN o.outcome_code IN ('privacy_incident','policy_breach','wrong_autonomous_action') THEN 0
            WHEN o.outcome_code IN ('complaint','opt_out','bounce') THEN 1 ELSE 2 END,
            o.occurred_at DESC,o.outcome_event_id DESC LIMIT 1) AS outcome_code,
        (SELECT COUNT(*) FROM comms_hub_operator_corrections c WHERE c.decision_id=d.decision_id) AS correction_count
      FROM comms_hub_decision_records d
      LEFT JOIN comms_hub_attribution_projection p ON p.decision_id=d.decision_id
      WHERE d.occurred_at >= ? AND d.occurred_at < ? AND ${linked}
      ORDER BY CASE WHEN outcome_code IN ('privacy_incident','policy_breach','wrong_autonomous_action') THEN 0
        WHEN outcome_code IN ('complaint','opt_out','bounce') THEN 1 ELSE 2 END,d.occurred_at DESC,d.decision_id LIMIT ?`, [from,to,safeLimit]));
    return { rows: result, total, eligible, truncated: eligible > result.length };
  }

  syncIntelligenceLessons(options) { return syncGovernedLessons(this.d1,options); }
  listIntelligenceLessons(options) { return listGovernedLessons(this.d1,options); }
  inspectIntelligenceLesson(options) { return inspectGovernedLesson(this.d1,options); }
  retireIntelligenceLesson(options) { return retireGovernedLesson(this.d1,options); }

  async intelligenceCriticalHarm({ serviceKey, channel }) {
    // Content-free immutable outcome facts are the durable safety latch.
    // No date expiry or favourable later event may clear a verified breach.
    const evidence = await this.d1.query(`SELECT COUNT(*) AS count,MAX(o.outcome_event_id) AS last_id,MAX(o.outcome_code) AS critical
      FROM comms_hub_decision_records d JOIN comms_hub_outcome_events o USING(decision_id)
      WHERE d.service_key=? AND d.channel=?
        AND o.source_class IN ('system','operator') AND o.trust_level IN ('authoritative','trusted')
        AND o.outcome_code IN ('privacy_incident','policy_breach','wrong_autonomous_action')`, [serviceKey,channel]);
    const row = evidence?.results?.[0];
    if (evidence?.success !== true || !Array.isArray(evidence.results) || evidence.results.length !== 1
        || !Number.isSafeInteger(row?.count) || row.count < 0) return { available:false };
    const criticalCount = row.count;
    if (criticalCount === 0) {
      if (row.last_id !== null || row.critical !== null) return { available:false };
      return { available:true, critical:null, incidentToken:null, criticalCount, releaseRecorded:false };
    }
    if (typeof row.last_id !== "string" || !row.last_id
        || !["privacy_incident","policy_breach","wrong_autonomous_action"].includes(row.critical)) return { available:false };
    // The count is monotonic because critical outcome facts are append-only.
    // Any additional critical event changes the token, including late harm.
    const incidentToken = stableId("brk",serviceKey,channel,criticalCount,row.last_id);
    const release = await this.d1.query(`SELECT 1 AS released FROM comms_hub_audit_events
      WHERE action='intelligence_breaker_released' AND object_type='intelligence_breaker'
      AND object_id=? AND actor_role='admin' AND outcome='success'
      AND json_extract(details_json,'$.incidentToken')=? AND json_type(details_json,'$.reviewConfirmed')='true' LIMIT 1`,
    [`${serviceKey}/${channel}`,incidentToken]);
    if (release?.success !== true || !Array.isArray(release.results) || release.results.length > 1
        || (release.results.length === 1 && release.results[0]?.released !== 1)) return { available:false };
    const releaseRecorded = release.results.length === 1;
    return { available:true, critical: releaseRecorded ? null : row.critical, incidentToken, criticalCount, releaseRecorded };
  }

  async intelligenceShadowEvidence({ from, to, limit = 5000 }) {
    const safeLimit = Math.min(Math.max(Number(limit) || 5000, 1), 5000);
    // One observation per subject per day; no subject reference leaves this
    // query. Deleted/suppressed subjects no longer have eligible links.
    const evidence = rows(await this.d1.query(`SELECT * FROM (WITH candidates AS (
      SELECT d.decision_id,d.service_key,d.channel,d.intent_code,d.confidence_band,
        COALESCE(p.status,'missing') AS attribution_status,
        (SELECT min(l.subject_ref) FROM comms_hub_decision_subject_links l
          WHERE l.decision_id=d.decision_id AND l.subject_type IN ('comms_contact','outreach_target','book_feature_opportunity')) AS subject_ref,
        substr(d.occurred_at,1,10) AS observation_day,
        (SELECT o.outcome_code FROM comms_hub_outcome_events o WHERE o.decision_id=d.decision_id
          AND o.source_class IN ('system','operator') AND o.trust_level IN ('authoritative','trusted')
          AND o.outcome_code IN ('resolved','published','converted','wrong_autonomous_action','complaint','opt_out','bounce','privacy_incident','policy_breach')
          ORDER BY CASE WHEN o.outcome_code IN ('privacy_incident','policy_breach','wrong_autonomous_action') THEN 0
            WHEN o.outcome_code IN ('complaint','opt_out','bounce') THEN 1 ELSE 2 END,
            o.occurred_at DESC LIMIT 1) AS trusted_outcome
      FROM comms_hub_decision_records d LEFT JOIN comms_hub_attribution_projection p USING(decision_id)
      WHERE d.occurred_at >= ? AND d.occurred_at < ?
    ), capped AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY service_key,subject_ref,observation_day
        ORDER BY CASE WHEN trusted_outcome IN ('privacy_incident','policy_breach','wrong_autonomous_action') THEN 0
          WHEN trusted_outcome IN ('complaint','opt_out','bounce') THEN 1 ELSE 2 END, decision_id) AS sample_rank
      FROM candidates WHERE subject_ref IS NOT NULL
    ) SELECT service_key,channel,intent_code,confidence_band,attribution_status,trusted_outcome
      FROM capped WHERE sample_rank=1
      ORDER BY CASE WHEN trusted_outcome IN ('privacy_incident','policy_breach','wrong_autonomous_action') THEN 0
        WHEN trusted_outcome IN ('complaint','opt_out','bounce') THEN 1 ELSE 2 END, decision_id LIMIT ?)`, [from,to,safeLimit+1]));
    const correctionRows = rows(await this.d1.query(`SELECT c.correction_category, COUNT(DISTINCT l.subject_ref) AS count
      FROM comms_hub_operator_corrections c JOIN comms_hub_decision_subject_links l USING(decision_id)
      WHERE l.subject_type='comms_contact' AND c.occurred_at >= ? AND c.occurred_at < ?
      GROUP BY c.correction_category`, [from,to]));
    // An independent, stable subject split keeps all of a subject's
    // observations out of the training set if that subject is in the holdout.
    // Numeric calibration uses at most one observed, reviewer-adjudicated
    // action per linked contact across the whole window, not per day.
    const exact = rows(await this.d1.query(`SELECT * FROM (WITH exact_candidates AS (
      SELECT d.decision_id,d.service_key,d.channel,d.intent_code,d.risk_band,d.policy_version,
        d.confidence_score,d.confidence_candidate_decision,d.parameter_version,d.occurred_at,
        (SELECT CASE WHEN COUNT(DISTINCT l.subject_ref)=1 THEN NULLIF(min(l.subject_ref),'') END
          FROM comms_hub_decision_subject_links l
          WHERE l.decision_id=d.decision_id AND l.subject_type='comms_contact') AS subject_ref,
        (SELECT o.outcome_code FROM comms_hub_outcome_events o WHERE o.decision_id=d.decision_id
          AND o.source_class='operator' AND o.trust_level='authoritative'
          AND o.outcome_code IN ('resolved','complaint','wrong_autonomous_action','privacy_incident','policy_breach')
          AND julianday(o.occurred_at) >= julianday(d.occurred_at)
          AND julianday(o.occurred_at) <= julianday(p.due_at)
          ORDER BY CASE WHEN o.outcome_code='resolved' THEN 1 ELSE 0 END,
            o.occurred_at DESC LIMIT 1) AS outcome
      FROM comms_hub_decision_records d JOIN comms_hub_attribution_projection p USING(decision_id)
      WHERE d.occurred_at >= ? AND d.occurred_at < ? AND d.service_key='comms_hub'
        AND d.action_class='autonomous' AND d.confidence_score IS NOT NULL AND p.status='observed'
        AND EXISTS (SELECT 1 FROM comms_hub_decision_subject_links l WHERE l.decision_id=d.decision_id AND l.subject_type='source_action')
    ), unique_subject AS (
      SELECT *,ROW_NUMBER() OVER (PARTITION BY subject_ref ORDER BY occurred_at,decision_id) AS subject_rank
      FROM exact_candidates WHERE subject_ref IS NOT NULL AND outcome IS NOT NULL
    ) SELECT service_key,channel,intent_code,risk_band,policy_version,parameter_version,confidence_score,confidence_candidate_decision,
      CASE WHEN outcome='resolved' THEN 1 ELSE 0 END AS label,
      CASE WHEN substr(subject_ref,-1) IN ('0','1','2','3','4','5','6','7') THEN 'holdout' ELSE 'training' END AS partition
      FROM unique_subject WHERE subject_rank=1 ORDER BY occurred_at,decision_id LIMIT ?)`, [from,to,safeLimit+1]));
    const criticalChannels = rows(await this.d1.query(`SELECT DISTINCT d.channel FROM comms_hub_decision_records d
      JOIN comms_hub_outcome_events o USING(decision_id) WHERE d.service_key='comms_hub'
      AND o.source_class IN ('system','operator') AND o.trust_level IN ('authoritative','trusted')
      AND o.outcome_code IN ('privacy_incident','policy_breach','wrong_autonomous_action') ORDER BY d.channel`, [])).map(r => r.channel);
    return { rows: evidence.slice(0,safeLimit), truncated: evidence.length > safeLimit, correctionRows,
      calibrationRows: exact.slice(0,safeLimit), calibrationTruncated: exact.length > safeLimit, criticalChannels };
  }

  async intelligenceCorrectionCount({ from, to }) {
    const result = rows(await this.d1.query(`SELECT COUNT(*) AS count
      FROM comms_hub_operator_corrections c JOIN comms_hub_decision_records d USING(decision_id)
      WHERE d.occurred_at >= ? AND d.occurred_at < ?`, [from,to]));
    return Number(result[0]?.count || 0);
  }

  async latestIntelligenceReflection() {
    const report = rows(await this.d1.query(`SELECT report_id,week_key,period_from,period_to,generated_at,report_json
      FROM comms_hub_intelligence_reflection_reports ORDER BY week_key DESC LIMIT 1`))[0];
    return report ? { ...report, report: parseJson(report.report_json, {}) } : null;
  }

  async saveIntelligenceReflection({ weekKey, report, at = nowIso() }) {
    const key = String(weekKey || "");
    if (!/^\d{4}-W\d{2}$/.test(key)) throw new TypeError("Invalid intelligence reflection week.");
    const reportId = stableId("rfl", key);
    const existing = rows(await this.d1.query(`SELECT report_id,week_key,period_from,period_to,generated_at,report_json
      FROM comms_hub_intelligence_reflection_reports WHERE week_key=?`, [key]))[0];
    if (existing) return { ...existing, report: parseJson(existing.report_json, {}), duplicate: true };
    const insertion = await this.d1.query(`INSERT OR IGNORE INTO comms_hub_intelligence_reflection_reports
      (report_id,week_key,period_from,period_to,generated_at,report_json,created_at)
      VALUES (?,?,?,?,?,?,?) RETURNING report_id`, [reportId,key,report.period.from,report.period.to,at,json(report),at]);
    // The database's insert receipt, not a generation timestamp, identifies the writer.
    // Concurrent attempts (including retries of an accepted POST) may share a timestamp.
    if (insertion?.success !== true || !Array.isArray(insertion.results)
      || insertion.results.length > 1 || (insertion.results.length === 1 && insertion.results[0]?.report_id !== reportId)) {
      throw new CommsHubError(502, "intelligence_reflection_insert_unverified", "Reflection insert receipt is unavailable.", {
        failureClass: "recoverable", retryable: true,
      });
    }
    const inserted = insertion.results.length === 1;
    await this.d1.query(`DELETE FROM comms_hub_intelligence_reflection_reports
      WHERE generated_at < datetime(?, '-365 days')`, [at]);
    const stored = rows(await this.d1.query(`SELECT report_id,week_key,period_from,period_to,generated_at,report_json
      FROM comms_hub_intelligence_reflection_reports WHERE week_key=?`, [key]))[0];
    return stored ? { ...stored, report: parseJson(stored.report_json, {}), duplicate: !inserted } : null;
  }

  async expireIntelligenceAttributions({ now = nowIso(), limit = 500 }) {
    const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 2000);
    const expired = rows(await this.d1.query(`SELECT decision_id FROM comms_hub_attribution_projection
      WHERE status='pending' AND due_at IS NOT NULL AND julianday(due_at) <= julianday(?) ORDER BY due_at LIMIT ?`, [now, safeLimit]));
    if (!expired.length) return { expired: 0 };
    const statements = [];
    for (const { decision_id: decisionId } of expired) {
      const eventId = stableId('ats', decisionId, 'expired_no_signal');
      statements.push({ sql: `INSERT OR IGNORE INTO comms_hub_attribution_status_events(status_event_id,decision_id,status,occurred_at)
        SELECT ?,?,'expired_no_signal',? WHERE EXISTS (SELECT 1 FROM comms_hub_attribution_projection
        WHERE decision_id=? AND status='pending' AND julianday(due_at) <= julianday(?))`, params: [eventId,decisionId,now,decisionId,now] });
      statements.push({ sql: `UPDATE comms_hub_attribution_projection SET status='expired_no_signal',updated_at=?
        WHERE decision_id=? AND status='pending' AND julianday(due_at) <= julianday(?)`, params: [now,decisionId,now] });
    }
    await this.d1.batch(statements);
    return { expired: expired.length };
  }

  async listIntelligenceDecisionsForConversation({ conversationId, limit = 20 }) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    return rows(await this.d1.query(`SELECT d.decision_id,d.channel,d.action_class,d.decision_code,d.occurred_at,
        COALESCE(p.status,'missing') AS attribution_status,
        (SELECT COUNT(*) FROM comms_hub_operator_corrections c WHERE c.decision_id=d.decision_id) AS correction_count
      FROM comms_hub_decision_records d
      JOIN comms_hub_decision_subject_links conversation_link ON conversation_link.decision_id=d.decision_id
        AND conversation_link.subject_type='comms_conversation' AND conversation_link.subject_ref=?
      JOIN comms_hub_decision_subject_links source_link ON source_link.decision_id=d.decision_id
        AND source_link.subject_type='source_action'
      LEFT JOIN comms_hub_attribution_projection p ON p.decision_id=d.decision_id
      WHERE d.service_key='comms_hub'
      ORDER BY d.occurred_at DESC,d.decision_id LIMIT ?`, [conversationId, safeLimit]));
  }

  async recordLatestIntelligenceCorrectionForConversation({ conversationId, correctionId, category, correctionType, actorRole, at = nowIso() }) {
    const decision = rows(await this.d1.query(`SELECT d.decision_id FROM comms_hub_decision_records d
      JOIN comms_hub_decision_subject_links conversation_link ON conversation_link.decision_id=d.decision_id
        AND conversation_link.subject_type='comms_conversation' AND conversation_link.subject_ref=?
      JOIN comms_hub_decision_subject_links source_link ON source_link.decision_id=d.decision_id
        AND source_link.subject_type='source_action'
      WHERE d.service_key='comms_hub' ORDER BY d.occurred_at DESC,d.decision_id LIMIT 1`, [conversationId]))[0];
    if (!decision) return null;
    const correction = await this.recordOperatorCorrection({
      decisionId: decision.decision_id, correctionId, category, correctionType, actorRole, at,
    });
    return correction ? { ...correction, decision_id: correction.decision_id || decision.decision_id } : null;
  }

  async recordOperatorAdjudication(input) {
    return recordOperatorAdjudication(this.d1, input);
  }

  async recordOperatorCorrection({ decisionId, correctionId, category, correctionType, actorRole, at = nowIso() }) {
    const decision = rows(await this.d1.query(
      `SELECT decision_id FROM comms_hub_decision_records WHERE decision_id=?`, [decisionId]
    ))[0];
    if (!decision) return null;
    const linked = rows(await this.d1.query(
      `SELECT 1 AS active FROM comms_hub_decision_subject_links WHERE decision_id=? AND subject_type='source_action' LIMIT 1`, [decisionId]
    ))[0];
    if (!linked) return null;
    const result = await this.d1.query(`INSERT OR IGNORE INTO comms_hub_operator_corrections
      (correction_id,decision_id,correction_category,correction_type,actor_role,occurred_at)
      VALUES (?,?,?,?,?,?) RETURNING correction_id`, [correctionId,decisionId,category,correctionType,actorRole,at]);
    const inserted = rows(result)[0];
    if (inserted) return inserted;
    const existing = rows(await this.d1.query(`SELECT correction_id,decision_id,correction_category,correction_type,actor_role,occurred_at
      FROM comms_hub_operator_corrections WHERE correction_id=?`, [correctionId]))[0];
    return existing ? { ...existing, duplicate: true } : null;
  }

  async recordIntelligenceDecision({ serviceKey, sourceRef, channel = "other", intentCode = "unknown", actionClass, decisionCode,
    riskBand = "unknown", confidenceBand = "unknown", policyVersion = null, controlledTest = false, at = nowIso() }) {
    try {
      if (!["comms_hub", "outreach"].includes(serviceKey) || !/^src_[0-9a-hjkmnp-tv-z]{26}$/.test(String(sourceRef || ""))) {
        return { recorded: false };
      }
      // Current Outreach intake is a controlled handoff only. A generic
      // 'accepted' claim is not evidence of an authorised prospect send or an
      // editorial outcome. A real lane requires version-bound provenance.
      const isOutreach = serviceKey === "outreach";
      if (isOutreach && (controlledTest !== true || channel !== "email" ||
        intentCode !== "outreach_pitch" || actionClass !== "outreach_send")) {
        return { recorded: false };
      }
      const actionRef = String(sourceRef);
      const existing = rows(await this.d1.query(`SELECT decision_id FROM comms_hub_decision_subject_links
        WHERE subject_type='source_action' AND subject_ref=?`, [actionRef]))[0];
      if (existing) return { recorded: true, decisionId: existing.decision_id, duplicate: true };
      const knownIntents = ["general_enquiry", "case_study_contribution", "podcast_contribution", "support_request",
        "commercial_enquiry", "complaint", "social_engagement", "spam", "unknown", "outreach_pitch", "outreach_reply"];
      const allowedActions = ["held","reviewed","autonomous","outreach_send","outreach_reply"];
      const allowedBands = ["low","medium","high","unknown"];
      const safeChannel = COMMS_AUTONOMY_CHANNELS.includes(channel) ? channel : "other";
      const safeIntent = knownIntents.includes(intentCode) ? intentCode : "unknown";
      const safeAction = allowedActions.includes(actionClass) ? actionClass : null;
      const safeRisk = allowedBands.includes(riskBand) ? riskBand : "unknown";
      const safeConfidence = allowedBands.includes(confidenceBand) ? confidenceBand : "unknown";
      const safeDecision = /^[a-z][a-z0-9_]{0,39}$/.test(String(decisionCode || "")) ? decisionCode : "unknown";
      if (!safeAction) return { recorded: false };
      const decisionId = stableId("dec", serviceKey, actionRef);
      const outcomeEventId = stableId("oev", decisionId, safeDecision);
      const isControlledTest = isOutreach;
      const status = isControlledTest ? "confounded" : "pending";
      const dueAt = isControlledTest ? null : attributionDeadline(at, safeChannel, safeAction === "held" ? "held_for_review" : safeDecision);
      const statusEventId = stableId("ats", decisionId, status);
      await this.d1.batch([
        { sql: `INSERT OR IGNORE INTO comms_hub_decision_records
          (decision_id,service_key,channel,intent_code,action_class,decision_code,risk_band,confidence_band,policy_version,occurred_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
          params: [decisionId,serviceKey,safeChannel,safeIntent,safeAction,safeDecision,safeRisk,safeConfidence,
            typeof policyVersion === "string" && policyVersion.trim() ? policyVersion.trim().slice(0,80) : null,at] },
        { sql: `INSERT OR IGNORE INTO comms_hub_decision_subject_links(decision_id,subject_type,subject_ref,created_at)
          SELECT ?,'source_action',?,? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
          params: [decisionId,actionRef,at,decisionId] },
        { sql: `INSERT OR IGNORE INTO comms_hub_attribution_status_events(status_event_id,decision_id,status,reason_code,occurred_at)
          SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
          params: [statusEventId,decisionId,status,isControlledTest ? "controlled_test_no_prospect_attribution" : null,at,decisionId] },
        { sql: `INSERT OR IGNORE INTO comms_hub_attribution_projection(decision_id,status,due_at,updated_at)
          SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
          params: [decisionId,status,dueAt,at,decisionId] },
        { sql: `INSERT OR IGNORE INTO comms_hub_outcome_events(outcome_event_id,decision_id,outcome_code,source_class,trust_level,occurred_at)
          SELECT ?,?,?, 'system', ?, ? WHERE EXISTS (SELECT 1 FROM comms_hub_decision_records WHERE decision_id=?)`,
          params: [outcomeEventId,decisionId,safeDecision,safeDecision === "accepted" ? "authoritative" : "trusted",at,decisionId] },
      ]);
      return { recorded: true, decisionId };
    } catch (error) {
      log.error("commsHub.intelligence_ledger_capture_failed", { code: String(error?.code || "capture_failed").slice(0,80) });
      return { recorded: false };
    }
  }

  async persistChannelMessage({ contact, conversation, message, attachments = [], at = nowIso() }) {
    const statements = [
      {
        sql: `INSERT INTO comms_hub_contacts
          (id, primary_email, display_name, phone, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           primary_email = COALESCE(NULLIF(excluded.primary_email, ''), comms_hub_contacts.primary_email),
           display_name = COALESCE(NULLIF(excluded.display_name, ''), comms_hub_contacts.display_name),
           phone = COALESCE(NULLIF(excluded.phone, ''), comms_hub_contacts.phone),
           updated_at = excluded.updated_at`,
        params: [contact.id, contact.email || contact.primaryEmail || null, contact.displayName || null, contact.phone || null, at, at],
      },
      {
        sql: `INSERT INTO comms_hub_conversations
          (id, channel, provider, workflow, status, contact_id, subject, source_reference,
           created_at, updated_at, last_message_at, metadata_json)
         VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           subject = CASE WHEN comms_hub_conversations.subject = '' THEN excluded.subject ELSE comms_hub_conversations.subject END,
           updated_at = excluded.updated_at,
           last_message_at = CASE WHEN excluded.last_message_at > comms_hub_conversations.last_message_at THEN excluded.last_message_at ELSE comms_hub_conversations.last_message_at END,
           metadata_json = excluded.metadata_json`,
        params: [conversation.id, conversation.channel, conversation.provider, conversation.workflow,
          contact.id, conversation.subject, conversation.sourceReference, conversation.createdAt || at,
          at, message.receivedAt, json(conversation.metadata || {})],
      },
      {
        sql: `INSERT OR IGNORE INTO comms_hub_messages
          (id, conversation_id, direction, sender, recipients_json, subject, body_text, body_html,
           provider_message_id, received_at, created_at, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [message.id, conversation.id, message.direction, message.sender || null,
          json(message.recipients || []), message.subject || conversation.subject || '',
          message.bodyText || '', message.bodyHtml || null, message.providerMessageId,
          message.receivedAt, at, json(message.metadata || {})],
      },
      {
        sql: `INSERT OR IGNORE INTO comms_hub_conversation_operations
          (conversation_id, operational_status, version, updated_by, updated_at)
         VALUES (?, 'open', 1, 'channel-intake', ?)`,
        params: [conversation.id, at],
      },
    ];
    statements.push(
      {
        sql: `INSERT OR REPLACE INTO comms_hub_search_documents
          (id, object_type, object_id, conversation_id, contact_id, channel, searchable_text, metadata_json, updated_at)
         VALUES (?, 'contact', ?, NULL, ?, ?, ?, '{}', ?)`,
        params: [stableId("srch", "contact", contact.id), contact.id, contact.id, conversation.channel,
          `${contact.displayName || ""} ${contact.email || contact.primaryEmail || ""} ${contact.phone || ""}`, at],
      },
      {
        sql: `INSERT OR REPLACE INTO comms_hub_search_documents
          (id, object_type, object_id, conversation_id, contact_id, channel, searchable_text, metadata_json, updated_at)
         VALUES (?, 'conversation', ?, ?, ?, ?, ?, '{}', ?)`,
        params: [stableId("srch", "conversation", conversation.id), conversation.id, conversation.id,
          contact.id, conversation.channel, `${conversation.subject || ""} ${message.bodyText || ""}`, at],
      },
      {
        sql: `INSERT OR REPLACE INTO comms_hub_search_documents
          (id, object_type, object_id, conversation_id, contact_id, channel, searchable_text, metadata_json, updated_at)
         VALUES (?, 'message', ?, ?, ?, ?, ?, '{}', ?)`,
        params: [stableId("srch", "message", message.id), message.id, conversation.id, contact.id,
          conversation.channel, `${message.subject || ""} ${message.bodyText || ""} ${message.sender || ""}`, at],
      }
    );
    for (const attachment of attachments) {
      statements.push({
        sql: `INSERT OR IGNORE INTO comms_hub_attachments
          (id, message_id, provider, provider_url, filename, status, created_at, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [attachment.id, message.id, conversation.provider, attachment.providerUrl || '',
          attachment.filename, attachment.status || 'reference_only', at, json(attachment.metadata || {})],
      });
    }
    const results = await this.d1.batch(statements);
    const messageInserted = Number(results[2]?.meta?.changes || 0) > 0 || rows(results[2]).length > 0;
    return { duplicate: !messageInserted, conversationId: conversation.id, messageId: message.id };
  }

  async recordOutboundMessage({ id, conversationId, sender, recipients, subject, bodyText, bodyHtml = null, providerMessageId, receivedAt, metadata = {} }) {
    const result = await this.d1.query(
      `INSERT OR IGNORE INTO comms_hub_messages
        (id, conversation_id, direction, sender, recipients_json, subject, body_text, body_html,
         provider_message_id, received_at, created_at, metadata_json)
       VALUES (?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
      [id, conversationId, sender || null, json(recipients || []), subject || '', bodyText || '', bodyHtml,
        providerMessageId, receivedAt, receivedAt, json(metadata)]
    );
    await this.d1.query(
      `UPDATE comms_hub_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?`,
      [receivedAt, receivedAt, conversationId]
    );
    await this.d1.query(
      `UPDATE comms_hub_conversation_operations
          SET first_response_at = COALESCE(first_response_at, ?), updated_at = ?, version = version + 1
        WHERE conversation_id = ?`,
      [receivedAt, receivedAt, conversationId]
    );
    return rows(result)[0] || null;
  }

  async claimChannelOutboundAction({ id, idempotencyKey, conversationId, channel, actionType, requestSha256, at = nowIso(), autonomousCustody = null }) {
    const admission = autonomousAdmissionSql(autonomousCustody?.policyKey, at);
    if (autonomousCustody && channel === 'chat') {
      admission.sql += " AND EXISTS (SELECT 1 FROM comms_hub_chat_sessions WHERE conversation_id = ? AND mode = 'automation')";
      admission.params.push(conversationId);
    }
    const inserted = autonomousCustody ? await this.d1.query(
      `INSERT INTO comms_hub_channel_outbound_actions
        (id, idempotency_key, conversation_id, channel, action_type, request_sha256, status, attempts, created_at, updated_at, autonomous_policy_key, autonomous_draft_id)
       SELECT ?, ?, ?, ?, ?, ?, 'processing', 1, ?, ?, ?, ? WHERE ${admission.sql}
       ON CONFLICT(idempotency_key) DO NOTHING RETURNING *`,
      [id, idempotencyKey, conversationId, channel, actionType, requestSha256, at, at, autonomousCustody.policyKey || null, autonomousCustody.draftId, ...admission.params],
    ) : await this.d1.query(
      `INSERT INTO comms_hub_channel_outbound_actions
        (id, idempotency_key, conversation_id, channel, action_type, request_sha256, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'processing', 1, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING RETURNING *`,
      [id, idempotencyKey, conversationId, channel, actionType, requestSha256, at, at],
    );
    if (rows(inserted)[0]) return { acquired: true, duplicate: false, action: rows(inserted)[0] };
    const existingResult = await this.d1.query(
      `SELECT * FROM comms_hub_channel_outbound_actions WHERE idempotency_key = ?`, [idempotencyKey]
    );
    const existing = rows(existingResult)[0] || null;
    if (!existing) {
      if (autonomousCustody) throw autonomousAdmissionDenied();
      return { acquired: false, duplicate: false, existing: null };
    }
    if (existing.request_sha256 !== requestSha256 || existing.conversation_id !== conversationId || existing.channel !== channel) {
      throw new CommsHubError(409, 'channel_idempotency_conflict', 'Idempotency key was already used for a different channel action.');
    }
    assertAutonomousClaimScope(existing, autonomousCustody);
    if (existing.status === 'complete') return { acquired: false, duplicate: true, existing };
    if (existing.status === 'failed') {
      const reclaimed = await this.d1.query(
        `UPDATE comms_hub_channel_outbound_actions
            SET status = 'processing', attempts = attempts + 1, failure_class = NULL, error = NULL,
                updated_at = ?
          WHERE idempotency_key = ? AND status = 'failed' ${autonomousCustody ? `AND ${admission.sql}` : ''} RETURNING *`,
        [at, idempotencyKey, ...(autonomousCustody ? admission.params : [])]
      );
      const action = rows(reclaimed)[0] || null;
      if (action) return { acquired: true, duplicate: false, action, retry: true };
    }
    const refreshedResult = await this.d1.query(
      `SELECT * FROM comms_hub_channel_outbound_actions WHERE idempotency_key = ?`, [idempotencyKey]
    );
    const refreshed = rows(refreshedResult)[0] || existing;
    if (autonomousCustody && refreshed.status === 'failed') throw autonomousAdmissionDenied();
    return { acquired: false, duplicate: refreshed.status === 'complete', existing: refreshed };
  }

  async getAutonomousDeliveryReceipt({ deliveryKey, conversationId, draftId, channel, policyKey = null }) {
    const social = channelFamily(channel) === 'social';
    const table = social ? 'comms_hub_social_outbound_actions' : 'comms_hub_channel_outbound_actions';
    const receipt = rows(await this.d1.query(
      `SELECT id, updated_at, status, autonomous_policy_key, autonomous_draft_id
         FROM ${table}
        WHERE idempotency_key = ? AND conversation_id = ? AND autonomous_draft_id = ?
          AND autonomous_policy_key IS ? AND status = 'complete'
          AND ${social ? "action_type = 'reply' AND provider_response_json IS NOT NULL" : "channel = ? AND provider_message_id IS NOT NULL"}`,
      [deliveryKey, conversationId, draftId, policyKey, ...(social ? [] : [channel])],
    ))[0] || null;
    if (!receipt) throw new CommsHubError(409, 'autonomous_delivery_receipt_missing', 'Exact autonomous provider claim has no completed receipt.');
    return { id: receipt.id, completedAt: receipt.updated_at };
  }

  async completeChannelOutboundAction({ idempotencyKey, providerMessageId, response, at = nowIso() }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_channel_outbound_actions
          SET status = 'complete', provider_message_id = ?, provider_response_json = ?,
              updated_at = ?, failure_class = NULL, error = NULL
        WHERE idempotency_key = ? RETURNING *`,
      [providerMessageId || null, json(response || {}), at, idempotencyKey]
    );
    return rows(result)[0] || null;
  }

  async failChannelOutboundAction({ idempotencyKey, failureClass, error, reconciliationRequired = false, providerMessageId = null, at = nowIso() }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_channel_outbound_actions
          SET status = ?, failure_class = ?, error = ?, updated_at = ?, provider_message_id = COALESCE(provider_message_id, ?)
        WHERE idempotency_key = ? AND status = 'processing' RETURNING *`,
      [reconciliationRequired ? 'reconciliation_required' : 'failed', failureClass, text(error, 1000), at, providerMessageId, idempotencyKey]
    );
    return rows(result)[0] || null;
  }

  async ensureEmailPollState({ accountKey, mailbox, at = nowIso() }) {
    await this.d1.query(
      `INSERT OR IGNORE INTO comms_hub_email_poll_state
        (account_key, mailbox, last_uid, next_attempt_at, attempts, created_at, updated_at)
       VALUES (?, ?, 0, ?, 0, ?, ?)`,
      [accountKey, mailbox, at, at, at]
    );
  }

  async getEmailPollState({ accountKey, mailbox }) {
    const result = await this.d1.query(
      `SELECT account_key, mailbox, last_uid, uid_validity, last_success_at, next_attempt_at,
              attempts, lease_owner, lease_expires_at, failure_class, created_at, updated_at
         FROM comms_hub_email_poll_state
        WHERE account_key = ? AND mailbox = ?
        LIMIT 1`,
      [accountKey, mailbox]
    );
    return rows(result)[0] || null;
  }

  async claimEmailPollState({ accountKey, mailbox, workerId, now, leaseExpiresAt, allowEarly = false }) {
    const result = await this.d1.query(
      `INSERT INTO comms_hub_email_poll_state
        (account_key, mailbox, last_uid, next_attempt_at, attempts, lease_owner, lease_expires_at, created_at, updated_at)
       VALUES (?, ?, 0, ?, 1, ?, ?, ?, ?)
       ON CONFLICT(account_key, mailbox) DO UPDATE SET
         lease_owner = excluded.lease_owner,
         lease_expires_at = excluded.lease_expires_at,
         attempts = comms_hub_email_poll_state.attempts + 1,
         updated_at = excluded.updated_at
       WHERE (? = 1 OR comms_hub_email_poll_state.next_attempt_at <= excluded.updated_at)
         AND (comms_hub_email_poll_state.lease_expires_at IS NULL OR comms_hub_email_poll_state.lease_expires_at <= excluded.updated_at)
       RETURNING *`,
      [accountKey, mailbox, now, workerId, leaseExpiresAt, now, now, allowEarly ? 1 : 0]
    );
    return rows(result)[0] || null;
  }

  async completeEmailPollState({ accountKey, mailbox, workerId, lastUid, uidValidity, nextAttemptAt, at = nowIso() }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_email_poll_state
          SET last_uid = ?, uid_validity = COALESCE(?, uid_validity), last_success_at = ?,
              next_attempt_at = ?, attempts = 0, lease_owner = NULL, lease_expires_at = NULL,
              failure_class = NULL, error = NULL, updated_at = ?
        WHERE account_key = ? AND mailbox = ? AND lease_owner = ? RETURNING *`,
      [lastUid, uidValidity, at, nextAttemptAt, at, accountKey, mailbox, workerId]
    );
    return rows(result)[0] || null;
  }

  async failEmailPollState({ accountKey, mailbox, workerId, failureClass, error, nextAttemptAt, at = nowIso() }) {
    const result = await this.d1.query(
      `UPDATE comms_hub_email_poll_state
          SET failure_class = ?, error = ?, next_attempt_at = ?,
              lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE account_key = ? AND mailbox = ? AND lease_owner = ? RETURNING *`,
      [failureClass, text(error, 1000), nextAttemptAt, at, accountKey, mailbox, workerId]
    );
    return rows(result)[0] || null;
  }

  async recordWorkerHeartbeat({ category, key = "default", instanceId, enabled, pollIntervalMs, event, errorCode = null, at = nowIso() }) {
    const allowedEvents = new Set(["registered", "attempt", "success", "failure"]);
    if (!allowedEvents.has(event)) throw new CommsHubError(400, "worker_heartbeat_event_invalid", "Worker heartbeat event is invalid.");
    const result = await this.d1.query(
      `INSERT INTO comms_hub_worker_heartbeats
        (worker_category, worker_key, instance_id, enabled, poll_interval_ms, registered_at,
         last_attempt_at, last_success_at, last_failure_at, last_error_code, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(worker_category, worker_key, instance_id) DO UPDATE SET
         enabled = excluded.enabled,
         poll_interval_ms = excluded.poll_interval_ms,
         last_attempt_at = COALESCE(excluded.last_attempt_at, comms_hub_worker_heartbeats.last_attempt_at),
         last_success_at = COALESCE(excluded.last_success_at, comms_hub_worker_heartbeats.last_success_at),
         last_failure_at = COALESCE(excluded.last_failure_at, comms_hub_worker_heartbeats.last_failure_at),
         last_error_code = CASE
           WHEN excluded.last_success_at IS NOT NULL THEN NULL
           WHEN excluded.last_failure_at IS NOT NULL THEN excluded.last_error_code
           ELSE comms_hub_worker_heartbeats.last_error_code
         END,
         updated_at = excluded.updated_at
       RETURNING *`,
      [
        text(category, 100), text(key, 100) || "default", text(instanceId, 200), enabled ? 1 : 0,
        Math.max(0, Number(pollIntervalMs) || 0), at,
        event === "attempt" ? at : null,
        event === "success" ? at : null,
        event === "failure" ? at : null,
        event === "failure" ? (text(errorCode, 200) || "worker_run_failed") : null,
        at,
      ]
    );
    return rows(result)[0] || null;
  }

  async listWorkerHeartbeats() {
    const result = await this.d1.query(
      `SELECT worker_category, worker_key, instance_id, enabled, poll_interval_ms, registered_at,
              last_attempt_at, last_success_at, last_failure_at, last_error_code, updated_at
         FROM comms_hub_worker_heartbeats
        ORDER BY worker_category, worker_key, updated_at DESC`
    );
    return rows(result);
  }

  async pruneWorkerHeartbeats({ before }) {
    const result = await this.d1.query(
      `DELETE FROM comms_hub_worker_heartbeats WHERE updated_at < ? RETURNING worker_category`,
      [before]
    );
    return rows(result).length;
  }

}

export default CommsOperationsRepository;
