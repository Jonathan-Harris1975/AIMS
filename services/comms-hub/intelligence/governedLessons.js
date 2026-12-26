import { readFileSync } from "node:fs";
import { stableId } from "../domain/ids.js";
import { CommsHubError } from "../errors.js";
import { rows } from "../repositories/commsOperationsRepositorySupport.js";

const MIN_SUPPORT = 5;
const WINDOW_DAYS = 90;
const LESSON_VERSION = "correction-lesson/v1";
const TEMPLATES = Object.freeze({
  factual: "Check factual claims against verified first-party evidence.",
  tone: "Check the reply against the professional channel and brand rubric.",
  policy: "Recheck the existing deterministic policy and applicable review gates.",
  timing: "Recheck the existing delivery window and due time.",
  overreach: "Limit the reply to supported claims and authorised actions.",
  underreach: "Check whether the user's unresolved request was addressed within policy.",
});

// Never train or mine on the permanent holdout used by calibration.
// No person, message, free text, or evidence identifier is persisted here.
const EVIDENCE = `
  FROM comms_hub_operator_corrections c
  JOIN comms_hub_decision_records d USING(decision_id)
  JOIN comms_hub_decision_subject_links l ON l.decision_id=d.decision_id AND l.subject_type='comms_contact'
  WHERE d.service_key='comms_hub' AND d.action_class='autonomous'
    AND d.intent_code NOT IN ('outreach_pitch','outreach_reply')
    AND c.actor_role IN ('admin','reviewer','operator')
    AND (SELECT COUNT(*) FROM comms_hub_decision_subject_links cl
      WHERE cl.decision_id=d.decision_id AND cl.subject_type='comms_contact') = 1
    AND substr(l.subject_ref,-1) NOT IN ('0','1','2','3','4','5','6','7')
    AND c.occurred_at >= ? AND c.occurred_at < ?
    AND EXISTS (SELECT 1 FROM comms_hub_decision_subject_links s
      WHERE s.decision_id=d.decision_id AND s.subject_type='source_action')`;

function window(at) {
  const end = Date.parse(at);
  if (!Number.isFinite(end)) throw new TypeError("Invalid lesson evidence window.");
  return [new Date(end - WINDOW_DAYS * 86400000).toISOString(), new Date(end).toISOString()];
}

function describe(row, evidence = null) {
  if (!row || !Object.hasOwn(TEMPLATES,row.category) || row.state === "deleted") return null;
  const supported = row.state === "candidate" && evidence && Number(evidence.support_count) >= MIN_SUPPORT;
  return {
    id: row.lesson_id, version: LESSON_VERSION,
    scope: { service:"comms_hub", channel:row.channel, intent:row.intent_code },
    category: row.category, status: row.state === "retired" ? "retired" : supported ? "candidate" : "insufficient_evidence",
    statement: TEMPLATES[row.category], rationale: "Repeated independently recorded operator corrections.",
    riskClass: "restriction_only", supportCount:supported ? Number(evidence.support_count) : null,
    lastConfirmedAt:supported ? evidence.last_confirmed : null, evidenceWindowDays:WINDOW_DAYS,
    sourceMix: supported ? {operator:Number(evidence.support_count)} : null,
    effectSize:null, confidence:null, active:false, promotionEligible:false,
    createdAt:row.created_at, updatedAt:row.updated_at,
  };
}

function confirmedLessonRows(result, kind = "evidence") {
  if (result?.success !== true || !Array.isArray(result.results)) {
    throw new CommsHubError(503, `intelligence_lesson_${kind}_unavailable`, `Lesson ${kind} unavailable.`);
  }
  return result.results;
}

async function evidenceGroups(d1, bounds) {
  const groups = confirmedLessonRows(await d1.query(`SELECT d.channel,d.intent_code,c.correction_category AS category,
    COUNT(DISTINCT l.subject_ref) AS support_count,MAX(substr(c.occurred_at,1,10)) AS last_confirmed
    ${EVIDENCE} GROUP BY d.channel,d.intent_code,c.correction_category
    HAVING COUNT(DISTINCT l.subject_ref) >= ?`, [...bounds,MIN_SUPPORT]));
  if (groups.some(row => !row || !Object.hasOwn(TEMPLATES,row.category)
    || typeof row.channel !== "string" || typeof row.intent_code !== "string"
    || !Number.isSafeInteger(row.support_count) || row.support_count < MIN_SUPPORT
    || typeof row.last_confirmed !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.last_confirmed))) {
    throw new CommsHubError(503, "intelligence_lesson_evidence_unavailable", "Lesson evidence unavailable.");
  }
  return groups;
}

function scopeKey(row) { return [row.channel,row.intent_code,row.category].join("/"); }

export async function syncGovernedLessons(d1, {at = new Date().toISOString()} = {}) {
  const bounds = window(at);
  const evidence = await evidenceGroups(d1,bounds);
  const current = confirmedLessonRows(await d1.query("SELECT * FROM comms_hub_intelligence_lessons"), "records");
  const byScope = new Map(current.map(row => [scopeKey(row),row]));
  const supported = new Set(evidence.map(scopeKey));
  const changes = [];
  for (const row of evidence) {
    if (byScope.has(scopeKey(row)) || !Object.hasOwn(TEMPLATES,row.category)) continue;
    changes.push({sql:`INSERT OR IGNORE INTO comms_hub_intelligence_lessons
      (lesson_id,channel,intent_code,category,state,created_at,updated_at)
      VALUES (?,?,?,?,'candidate',?,?) RETURNING lesson_id`,
    params:[stableId("les",LESSON_VERSION,row.channel,row.intent_code,row.category),row.channel,row.intent_code,row.category,bounds[1],bounds[1]]});
  }
  for (const row of current) {
    if (row.state !== "candidate" || supported.has(scopeKey(row))) continue;
    changes.push({sql:`UPDATE comms_hub_intelligence_lessons SET state='retired',updated_at=?
      WHERE lesson_id=? AND state='candidate' RETURNING lesson_id`,params:[bounds[1],row.lesson_id]});
  }
  let changed = 0;
  // Fixed taxonomy bounds the entire table; chunk below the D1 batch limit.
  for (let offset=0;offset<changes.length;offset+=40) {
    const result = await d1.batch(changes.slice(offset,offset+40));
    changed += result.reduce((sum,item) => sum + rows(item).length,0);
  }
  return {changed,scopeCount:evidence.length};
}

export async function listGovernedLessons(d1, {at = new Date().toISOString(), offset=0} = {}) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000) throw new TypeError("Invalid lesson offset.");
  const evidence = new Map((await evidenceGroups(d1,window(at))).map(row => [scopeKey(row),row]));
  const stored = rows(await d1.query(`SELECT * FROM comms_hub_intelligence_lessons WHERE state<>'deleted'
    ORDER BY created_at DESC,lesson_id`));
  const lessons = stored.map(row => describe(row,evidence.get(scopeKey(row)))).filter(Boolean)
    .sort((a,b) => (b.supportCount || 0) - (a.supportCount || 0));
  return {lessons:lessons.slice(offset,offset+50),total:lessons.length,truncated:lessons.length>offset+50,
    nextOffset:lessons.length>offset+50 ? offset+50 : null,active:0};
}

export async function inspectGovernedLesson(d1, {lessonId,at = new Date().toISOString()}) {
  const row = rows(await d1.query("SELECT * FROM comms_hub_intelligence_lessons WHERE lesson_id=? AND state<>'deleted'",[lessonId]))[0];
  if (!row) return null;
  if (row.state !== "candidate") return describe(row);
  const bounds = window(at);
  // Compute the privacy floor and references from the same read. A deletion
  // between aggregate and detail queries must not expose a below-floor subset.
  const eligible = confirmedLessonRows(await d1.query(`SELECT * FROM (WITH ranked AS (
    SELECT d.decision_id,c.correction_id,c.occurred_at,
      ROW_NUMBER() OVER(PARTITION BY l.subject_ref ORDER BY c.occurred_at DESC,c.correction_id) AS rank
    ${EVIDENCE} AND d.channel=? AND d.intent_code=? AND c.correction_category=?
  ), supported AS (
    SELECT decision_id,correction_id,COUNT(*) OVER() AS support_count,
      MAX(substr(occurred_at,1,10)) OVER() AS last_confirmed FROM ranked WHERE rank=1
  ) SELECT decision_id,correction_id,support_count,last_confirmed FROM supported
    WHERE support_count>=? ORDER BY decision_id LIMIT 20)`, [...bounds,row.channel,row.intent_code,row.category,MIN_SUPPORT]));
  const lesson = describe(row,eligible[0]);
  if (!lesson || lesson.status !== "candidate") return lesson;
  const evidence = eligible.map(({decision_id,correction_id}) => ({decision_id,correction_id}));
  return {...lesson,evidence,evidenceTruncated:lesson.supportCount>evidence.length};
}

export async function retireGovernedLesson(d1,{lessonId,disposition,at = new Date().toISOString()}) {
  if (!["retired","deleted"].includes(disposition)) throw new TypeError("Unsupported lesson disposition.");
  const current = rows(await d1.query(`UPDATE comms_hub_intelligence_lessons SET state=?,updated_at=?
    WHERE lesson_id=? AND state<>'deleted' AND state<>? RETURNING lesson_id,state`,
  [disposition,window(at)[1],lessonId,disposition]))[0];
  if (current) return {id:current.lesson_id,status:current.state,changed:true};
  const existing = rows(await d1.query("SELECT lesson_id,state FROM comms_hub_intelligence_lessons WHERE lesson_id=?",[lessonId]))[0];
  return existing?.state === disposition ? {id:existing.lesson_id,status:existing.state,changed:false} : null;
}


// Restore validation first checks the original manifest/counts, then reapplies
// restrictive live lifecycle states. Older snapshots may not have the table;
// create only this additive, content-free schema in the isolated target.
export async function overlayGovernedLessonDispositions(client,{source,target,targetHasTable}) {
  if (!source || !target || source === target) throw new TypeError("A separate restore database is required.");
  const table = "comms_hub_intelligence_lessons";
  const sourceTables = await client.queryDatabase(source,"SELECT name FROM sqlite_schema WHERE type='table' AND name=?",[table]);
  if (!sourceTables.some(row => row.name === table)) {
    if (targetHasTable) throw new Error("Live lesson lifecycle evidence is unavailable.");
    return 0;
  }
  const terminals = await client.queryDatabase(source,`SELECT lesson_id,channel,intent_code,category,state,created_at,updated_at
    FROM comms_hub_intelligence_lessons WHERE state IN ('retired','deleted') ORDER BY lesson_id`);
  if (!terminals.length) return 0;
  if (!targetHasTable) {
    await client.queryDatabase(target,readFileSync(new URL("../migrations/0037_intelligence_governed_lessons.sql",import.meta.url),"utf8"));
  }
  for (const row of terminals) {
    await client.queryDatabase(target,`INSERT INTO comms_hub_intelligence_lessons
      (lesson_id,channel,intent_code,category,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(lesson_id) DO UPDATE SET state=CASE WHEN comms_hub_intelligence_lessons.state='deleted'
        THEN 'deleted' ELSE excluded.state END,updated_at=excluded.updated_at`,
    [row.lesson_id,row.channel,row.intent_code,row.category,row.state,row.created_at,row.updated_at]);
    const restored = await client.queryDatabase(target,"SELECT state FROM comms_hub_intelligence_lessons WHERE lesson_id=?",[row.lesson_id]);
    if (restored[0]?.state !== row.state && restored[0]?.state !== "deleted") throw new Error("Restored lesson disposition could not be verified.");
  }
  return terminals.length;
}
