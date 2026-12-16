import { SHADOW_BASELINES, SHADOW_REPLY_CATEGORIES } from "../utils/replyShadow.js";

const table = "outreach_reply_shadow_observations";
const rows = (result) => Array.isArray(result?.results) ? result.results : [];
const eligible = `FROM comms_hub_messages m
  JOIN comms_hub_conversations c ON c.id=m.conversation_id
  JOIN comms_hub_outreach_targets t ON t.conversation_id=c.id
  WHERE m.id=? AND t.id=? AND m.direction='inbound' AND c.channel='email'
    AND c.workflow='outreach_guest_article' AND lower(m.sender)=lower(t.email)
    AND NOT EXISTS(SELECT 1 FROM comms_hub_messages newer WHERE newer.conversation_id=c.id AND newer.id<>m.id
      AND newer.received_at>=m.received_at)
    AND NOT EXISTS(SELECT 1 FROM comms_hub_attachments a WHERE a.message_id=m.id AND a.status<>'stored')
    AND NOT EXISTS(SELECT 1 FROM comms_hub_outreach_suppression s
      WHERE (s.email<>'' AND lower(s.email)=lower(t.email)) OR (s.domain<>'' AND lower(s.domain)=lower(t.domain)))`;

export class OutreachReplyShadowRepository {
  constructor(d1) { this.d1 = d1; }

  async available({messageId,targetId}) {
    const result = rows(await this.d1.query(`SELECT 1 AS eligible ${eligible}
      AND NOT EXISTS(SELECT 1 FROM ${table} WHERE message_id=m.id) LIMIT 1`,[messageId,targetId]));
    return result[0]?.eligible === 1;
  }

  async record({messageId,targetId,baseline,observation,at}) {
    if (!SHADOW_BASELINES.includes(baseline) || !["observed","unavailable","invalid"].includes(observation?.status)) return false;
    const measured = observation.status === "observed";
    if (measured && (!SHADOW_REPLY_CATEGORIES.includes(observation.modelCategory) || typeof observation.rawConfidence !== "number"
      || !Number.isFinite(observation.rawConfidence) || observation.rawConfidence < 0 || observation.rawConfidence > 1
      || !["agreement","disagreement"].includes(observation.comparison))) return false;
    const result = await this.d1.query(`INSERT OR IGNORE INTO ${table}
      (message_id,baseline_category,model_category,raw_confidence,status,comparison,observed_at)
      SELECT m.id,?,?,?,?,?,? ${eligible} RETURNING message_id`,[
      baseline,measured ? observation.modelCategory : null,measured ? observation.rawConfidence : null,
      observation.status,measured ? observation.comparison : "not_measured",at,messageId,targetId,
    ]);
    return rows(result).length === 1;
  }

  async summary({from,to}) {
    const result = rows(await this.d1.query(`SELECT baseline_category,model_category,status,comparison,COUNT(*) AS count
      FROM ${table} WHERE observed_at>=? AND observed_at<? GROUP BY baseline_category,model_category,status,comparison
      ORDER BY baseline_category,model_category,status,comparison`,[from,to]));
    const counts = {observed:0,unavailable:0,invalid:0,agreement:0,disagreement:0};
    for (const row of result) {
      counts[row.status] += Number(row.count);
      if (row.comparison !== "not_measured") counts[row.comparison] += Number(row.count);
    }
    return {mode:"shadow_only",period:{from,to},counts,byCategory:result,calibration:"not_established",actualOutcomes:false};
  }
}

// A validated historical restore must never reinstate experimental per-turn
// training observations. Old snapshots have no table; newer ones are purged.
export async function clearRestoredOutreachReplyShadow(client,{source,target,targetHasTable}) {
  if (!source || !target || source===target) throw new Error("Separate isolated restore database required.");
  if (!targetHasTable) return 0;
  const count = await client.queryDatabase(target,`SELECT COUNT(*) AS count FROM ${table}`);
  const prior = Number(count[0]?.count);
  if (!Number.isSafeInteger(prior) || prior<0) throw new Error("Shadow observation restore count unavailable.");
  await client.queryDatabase(target,`DELETE FROM ${table}`);
  const remaining = await client.queryDatabase(target,`SELECT COUNT(*) AS count FROM ${table}`);
  if (Number(remaining[0]?.count)!==0) throw new Error("Shadow observation restore purge failed.");
  return prior;
}
