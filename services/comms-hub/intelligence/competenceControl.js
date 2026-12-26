import { calibrationScore } from "../../shared/intelligence/calibration.js";
import { COMMS_HUB_INTENTS } from "../domain/ai.js";
import { BREAKER_CHANNELS } from "./autonomyCircuitBreaker.js";
import { log } from "../../../logger.js";

const DAY = 86_400_000;
const HARM = new Set(["complaint","opt_out","bounce","wrong_autonomous_action","privacy_incident","policy_breach"]);
const POSITIVE = new Set(["resolved"]);
const MINIMUM = 30, MINIMUM_HOLDOUT = 50;
const CEILING = 0.05, MAX_ECE = 0.1;

export function validCompetenceCell(cell) {
  return cell && BREAKER_CHANNELS.includes(cell.channel) && COMMS_HUB_INTENTS.includes(cell.intent) && cell.intent !== "unknown"
    && ["low","medium","high"].includes(cell.risk) && typeof cell.policyVersion === "string"
    && /^[a-zA-Z0-9._/-]{1,80}$/.test(cell.policyVersion);
}
function wilson(events,total) {
  if (!total) return null;
  const p=events/total,z=1.96,d=1+z*z/total;
  const middle=(p+z*z/(2*total))/d,half=z*Math.sqrt(p*(1-p)/total+z*z/(4*total*total))/d;
  return [Math.max(0,middle-half),Math.min(1,middle+half)];
}
function measure(rows) {
  const labelled=rows.filter(row=>row.status==="observed" && (HARM.has(row.outcome)||POSITIVE.has(row.outcome)));
  const harms=labelled.filter(row=>HARM.has(row.outcome)).length;
  // Corrections are an independently recorded action, even when outcome attribution is missing.
  const overrides=rows.filter(row=>row.corrected===1).length;
  return {observations:rows.length,labelled:labelled.length,harms,overrides,
    harmRate:labelled.length ? harms/labelled.length : null,overrideRate:rows.length ? overrides/rows.length : null,
    harmInterval:wilson(harms,labelled.length),overrideInterval:wilson(overrides,rows.length)};
}

export function evaluateCompetenceControl({available,rows,truncated,immediateHarm}) {
  if (available!==true || !Array.isArray(rows) || typeof truncated!=="boolean" || !Number.isSafeInteger(immediateHarm) || immediateHarm<0) {
    return {state:"unavailable",tier:"T0",reason:"competence_evidence_unavailable",hold:true};
  }
  const reference=measure(rows.filter(row=>row.period==="reference")),recent=measure(rows.filter(row=>row.period==="recent"));
  const holdout=rows.filter(row=>row.period==="recent" && row.partition==="holdout" && row.status==="observed"
    && ADJUDICATED.has(row.adjudicated)
    && typeof row.score==="number" && Number.isFinite(row.score) && row.score>=0 && row.score<=1)
    .map(row=>({score:row.score,label:row.adjudicated==="resolved"?1:0}));
  const sufficientCalibration=holdout.length>=MINIMUM_HOLDOUT && holdout.filter(row=>row.label===0).length>=10
    && holdout.filter(row=>row.label===1).length>=10;
  const calibration=sufficientCalibration?calibrationScore(holdout):null;
  const sufficient=reference.labelled>=MINIMUM && recent.labelled>=MINIMUM && !truncated;
  const result={reference,recent,calibration,immediateHarm,dataTruncated:truncated,promotionEligible:false};
  if (immediateHarm>0) return {...result,state:"degraded",tier:"T0",reason:"recent_trusted_harm",hold:true};
  if (truncated) return {...result,state:"unavailable",tier:"T0",reason:"competence_evidence_truncated",hold:true};
  if ((sufficient && (recent.harmInterval[0]>reference.harmInterval[1] || recent.harmRate>CEILING))
    || (recent.observations>=MINIMUM && (recent.overrideRate>CEILING
      || (reference.observations>=MINIMUM && recent.overrideInterval[0]>reference.overrideInterval[1])))) {
    return {...result,state:"degraded",tier:"T0",reason:"statistical_control_breach",hold:true};
  }
  if (calibration && calibration.expectedCalibrationError>MAX_ECE) {
    return {...result,state:"degraded",tier:"T0",reason:"calibration_drift",hold:true};
  }
  if (!sufficient || !calibration) return {...result,state:"insufficient_data",tier:"T1",reason:"competence_not_established",hold:true};
  // A gate without a hold is NOT a promotion or authorisation; the already
  // authorised policy and critical breaker still own the final decision.
  return {...result,state:"within_control_limits",tier:null,reason:null,hold:false};
}

const ATTRIBUTION_STATUSES = new Set(["missing","pending","observed","expired_no_signal","confounded"]);
const ADJUDICATED = new Set(["resolved","complaint","wrong_autonomous_action","privacy_incident","policy_breach"]);

function validEvidenceRow(row) {
  return row && ["recent","reference"].includes(row.period) && ATTRIBUTION_STATUSES.has(row.status)
    && ["holdout","training"].includes(row.partition) && (row.corrected===0 || row.corrected===1)
    && (row.score===null || (typeof row.score==="number" && Number.isFinite(row.score) && row.score>=0 && row.score<=1))
    && (row.outcome===null || HARM.has(row.outcome) || POSITIVE.has(row.outcome))
    && (row.adjudicated===null || ADJUDICATED.has(row.adjudicated));
}

// The two cohorts have a complete 14-day attribution horizon. In-flight
// credible harm is checked independently and can never be hidden by silence.
export async function readCompetenceControl(d1,cell,at=new Date()) {
  if (!validCompetenceCell(cell) || !Number.isFinite(at.getTime())) return evaluateCompetenceControl({});
  const to=at.toISOString(),current=new Date(at-DAY*14).toISOString(),recent=new Date(at-DAY*28).toISOString(),
    reference=new Date(at-DAY*56).toISOString();
  const key=[cell.channel,cell.intent,cell.risk,cell.policyVersion];
  const filter=`d.service_key='comms_hub' AND d.action_class='autonomous' AND d.channel=? AND d.intent_code=? AND d.risk_band=?
    AND d.policy_version=? AND EXISTS(SELECT 1 FROM comms_hub_decision_subject_links l WHERE l.decision_id=d.decision_id AND l.subject_type='source_action')`;
  const q=await d1.query(`SELECT * FROM (WITH candidate AS (
    SELECT d.decision_id,CASE WHEN d.occurred_at>=? THEN 'recent' ELSE 'reference' END AS period,
      COALESCE(p.status,'missing') AS status,d.confidence_score AS score,
      (SELECT CASE WHEN COUNT(*)=1 THEN MIN(l.subject_ref) END FROM comms_hub_decision_subject_links l
        WHERE l.decision_id=d.decision_id AND l.subject_type='comms_contact') AS subject_ref,
      (SELECT o.outcome_code FROM comms_hub_outcome_events o WHERE o.decision_id=d.decision_id AND o.source_class IN ('system','operator')
        AND o.trust_level IN ('authoritative','trusted') AND o.outcome_code IN ('resolved','complaint','opt_out','bounce','wrong_autonomous_action','privacy_incident','policy_breach')
        AND julianday(o.occurred_at)>=julianday(d.occurred_at) AND julianday(o.occurred_at)<julianday(clock.as_of)
        AND (o.outcome_code<>'resolved' OR (julianday(o.occurred_at)<=julianday(p.due_at)
          AND julianday(p.due_at)<=julianday(clock.as_of)))
        ORDER BY CASE WHEN o.outcome_code='resolved' THEN 1 ELSE 0 END,o.occurred_at DESC LIMIT 1) AS outcome,
      CASE WHEN EXISTS(SELECT 1 FROM comms_hub_operator_corrections x WHERE x.decision_id=d.decision_id
        AND julianday(x.occurred_at)>=julianday(d.occurred_at) AND julianday(x.occurred_at)<julianday(clock.as_of))
        THEN 1 ELSE 0 END AS corrected,
      (SELECT o.outcome_code FROM comms_hub_outcome_events o WHERE o.decision_id=d.decision_id AND o.source_class='operator'
        AND o.trust_level='authoritative' AND o.outcome_code IN ('resolved','complaint','wrong_autonomous_action','privacy_incident','policy_breach')
        AND julianday(o.occurred_at)>=julianday(d.occurred_at) AND julianday(o.occurred_at)<=julianday(p.due_at)
        AND julianday(o.occurred_at)<julianday(clock.as_of) AND julianday(p.due_at)<=julianday(clock.as_of)
        ORDER BY CASE WHEN o.outcome_code='resolved' THEN 1 ELSE 0 END,o.occurred_at DESC LIMIT 1) AS adjudicated
    FROM comms_hub_decision_records d LEFT JOIN comms_hub_attribution_projection p USING(decision_id)
    CROSS JOIN (SELECT ? AS as_of) clock
    WHERE ${filter} AND d.occurred_at>=? AND d.occurred_at<?
  ), ranked AS (
    SELECT *,ROW_NUMBER() OVER(PARTITION BY period,subject_ref ORDER BY
      CASE WHEN outcome IS NOT NULL AND outcome<>'resolved' THEN 0 WHEN corrected=1 THEN 1 WHEN outcome='resolved' THEN 2 ELSE 3 END,decision_id) AS rank
    FROM candidate WHERE subject_ref IS NOT NULL
  ) SELECT period,status,score,outcome,corrected,adjudicated,
    CASE WHEN substr(subject_ref,-1) IN ('0','1','2','3','4','5','6','7') THEN 'holdout' ELSE 'training' END AS partition
    FROM ranked WHERE rank=1 ORDER BY period,decision_id LIMIT 5001)`,[recent,to,...key,reference,current]);
  const harm=await d1.query(`SELECT COUNT(DISTINCT d.decision_id) AS count FROM comms_hub_decision_records d
    JOIN comms_hub_outcome_events o USING(decision_id) WHERE ${filter}
      AND o.occurred_at>=? AND o.occurred_at<? AND o.source_class IN ('system','operator')
      AND o.trust_level IN ('authoritative','trusted')
      AND o.outcome_code IN ('complaint','opt_out','bounce','wrong_autonomous_action','privacy_incident','policy_breach')
      AND EXISTS(SELECT 1 FROM comms_hub_decision_subject_links l WHERE l.decision_id=d.decision_id AND l.subject_type='comms_contact')`,[...key,current,to]);
  const count=harm?.results?.[0]?.count;
  if (!Array.isArray(q?.results) || !Array.isArray(harm?.results) || harm.results.length!==1
    || !Number.isSafeInteger(count) || count<0 || q.results.some(row=>!validEvidenceRow(row))) return evaluateCompetenceControl({});
  return evaluateCompetenceControl({available:true,rows:q.results.slice(0,5000),truncated:q.results.length>5000,immediateHarm:count});
}

export async function checkCompetenceDeliveryGate(context,cell) {
  if (context.config?.intelligenceCompetenceGateEnabled!==true) return null;
  let assessment=evaluateCompetenceControl({});
  if (context.config.intelligenceCircuitBreakerEnabled===true && context.config.intelligenceLedgerEnabled===true
    && context.config.intelligenceShadowEnabled===true && validCompetenceCell(cell)) {
    try {
      const now=typeof context.now==="function"?context.now():new Date();
      assessment=await readCompetenceControl(context.d1,cell,now);
    } catch { /* Never treat failed evidence retrieval as competence. */ }
  }
  if (!assessment.hold && assessment.state==="within_control_limits") return null;
  const scope=validCompetenceCell(cell)?`${cell.channel}/${cell.intent}/${cell.risk}/${cell.policyVersion}`:"unavailable";
  try {
    await context.notificationService?.create?.({actor:"admin",type:"failure",title:"Comms Hub competence hold",
      bodyText:"Autonomous delivery held for a competence cell. Review current evidence before changing policy.",
      severity:assessment.tier==="T0"?"critical":"warning",emailRequested:false,
      idempotencySeed:`intelligence-competence-v1:${scope}:${assessment.reason}`,
      metadata:{scope,reason:assessment.reason,tier:assessment.tier}});
  } catch {log.warn("commsHub.competence_alert_unavailable",{reason:assessment.reason});}
  return {reason:assessment.reason,tier:assessment.tier,freeze:assessment.tier==="T0"};
}
