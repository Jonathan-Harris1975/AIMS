import { checkIssueDeliveryPolicy } from "../engine/deliveryPolicy.js";
import { randomUUID } from "node:crypto";
import { loadCommsHubConfig } from "../../comms-hub/config.js";
import { D1Client } from "../../comms-hub/clients/d1Client.js";
import { OneComMailClient } from "../../comms-hub/clients/oneComMailClient.js";
import { listEligibleSubscribers, getAudienceReadiness, createUnsubscribeToken } from "../audience/d1Audience.js";
import { buildIssueKeyPrefix, findLatestIssueSessionId, recordCampaignDelivery, readCampaignDelivery } from "../engine/storage.js";
import { getObjectAsText } from "../../shared/utils/r2-client.js";
import { getNewsletterProfile } from "../config/profiles.js";
import { trustedNewsletterBase } from "../confirmationDelivery.js";

function runtime() {
  const config = loadCommsHubConfig(process.env, { requireEnabled: true });
  const account = config.manualEmailAccounts?.newsletter;
  const mail = account?.enabled ? new OneComMailClient({
    ...config,
    oneComEmailAccountKey: account.key,
    oneComEmailAddress: account.address,
    oneComEmailUsername: account.username,
    oneComEmailPassword: account.password,
    oneComMailbox: account.mailbox,
  }) : null;
  return { config, d1: new D1Client(config), mail };
}

export function issueDeliveryDue(metadata = {}, now = new Date()) {
  if (!metadata.scheduledAt) return true;
  const scheduled = Date.parse(metadata.scheduledAt);
  return Number.isFinite(scheduled) && scheduled <= now.getTime();
}

export function newsletterUnsubscribeBase(env = process.env) {
  const production = String(env.NODE_ENV || "").toLowerCase() === "production";
  const value = trustedNewsletterBase(env.NEWSLETTER_CONFIRMATION_BASE_URL || (!production && env.COMMS_HUB_PUBLIC_BASE_URL));
  if (production && value !== "https://confirm.jonathan-harris.online") throw new Error("Newsletter unsubscribe origin must be the branded confirmation origin");
  return value;
}

function withUnsubscribe(html, url) {
  const footer = '<p style="margin:24px 0 0;color:#687386;font-size:12px;line-height:1.5;text-align:center">'
    + 'You are receiving AI Edge because you subscribed to it. '
    + `<a href="${url}" style="color:#475569">Unsubscribe</a></p>`;
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${footer}</body>`) : `${html}${footer}`;
}


export async function claimNewsletterRecipient({ d1, sessionId, subscriberId }) {
  // Atomically reserve a recipient before SMTP. A pending reservation after a
  // crash is deliberately not replayed: provider acceptance may be unknown.
  const claimId = randomUUID();
  const attemptedAt = new Date().toISOString();
  const inserted = await d1.query(`INSERT INTO newsletter_delivery_recipients
    (issue_id,subscriber_id,status,attempted_at,provider_message_id)
    VALUES(?,?,'pending',?,?) ON CONFLICT(issue_id,subscriber_id) DO NOTHING
    RETURNING subscriber_id`, [sessionId, subscriberId, attemptedAt, claimId]);
  let claimed = Boolean(inserted.results?.length);
  if (!claimed) {
    const retried = await d1.query(`UPDATE newsletter_delivery_recipients
      SET status='pending',attempted_at=?,provider_message_id=?,error_code=NULL
      WHERE issue_id=? AND subscriber_id=? AND status='failed'
      RETURNING subscriber_id`, [attemptedAt, claimId, sessionId, subscriberId]);
    claimed = Boolean(retried.results?.length);
  }
  if (!claimed) {
    const prior = await d1.query("SELECT status FROM newsletter_delivery_recipients WHERE issue_id=? AND subscriber_id=?", [sessionId, subscriberId]);
    const status = prior.results?.[0]?.status;
    if (status === "sent") return { claimed: false, status: "already_sent" };
    return { claimed: false, status: "delivery_reconciliation_required" };
  }
  return { claimed: true, claimId };
}

async function sendIssueToRecipient({ profile, sessionId, recipient, buildResult, d1, mail }) {
  const claim = await claimNewsletterRecipient({ d1, sessionId, subscriberId: recipient.id });
  if (!claim.claimed) return { ok: claim.status === "already_sent", status: claim.status };
  const { claimId } = claim;
  let acceptedByProvider = false;
  try {
    const unsubscribeToken = await createUnsubscribeToken(recipient.id, profile.id, { d1 });
    const unsubscribeUrl = `${newsletterUnsubscribeBase()}/newsletter/unsubscribe/${encodeURIComponent(unsubscribeToken)}`;
    const result = await mail.sendMessage({
      to: [recipient.email],
      requestDeliveryStatus: true,
      subject: buildResult.newsletter.subject,
      bodyText: `${buildResult.plaintext || buildResult.newsletter.previewText || ""}\n\nUnsubscribe: ${unsubscribeUrl}`,
      bodyHtml: withUnsubscribe(buildResult.emailHtml, unsubscribeUrl),
      messageId: `<newsletter-${sessionId}-${recipient.id}@jonathan-harris.online>`,
    });
    acceptedByProvider = true;
    const deliveredAt = new Date().toISOString();
    const persisted = await d1.query(`UPDATE newsletter_delivery_recipients SET status='sent',
      delivered_at=?,provider_message_id=?,error_code=NULL,
      smtp_accepted_at=?,smtp_response=?,smtp_dsn_requested=?,transport_status='smtp_accepted',transport_updated_at=?
      WHERE issue_id=? AND subscriber_id=? AND status='pending' AND provider_message_id=?
      RETURNING subscriber_id`,
    [deliveredAt, result.messageId || randomUUID(), deliveredAt, String(result.response || "").slice(0, 1000), result.dsnRequested ? 1 : 0,
      deliveredAt, sessionId, recipient.id, claimId]);
    if (!persisted.results?.length) throw new Error("newsletter_delivery_claim_lost");
    return { ok: true, status: "sent", deliveryAssurance: "smtp_acceptance_only", inboxConfirmed: false };
  } catch (error) {
    const uncertain = acceptedByProvider || Boolean(error?.deliveryUncertain);
    await d1.query(`UPDATE newsletter_delivery_recipients SET status=?,error_code=?
      WHERE issue_id=? AND subscriber_id=? AND status='pending' AND provider_message_id=?`,
    [uncertain ? "reconciliation_required" : "failed", error?.code || "delivery_failed", sessionId, recipient.id, claimId]);
    return { ok: false, status: uncertain ? "delivery_reconciliation_required" : "failed", error: error?.message || String(error) };
  }
}

async function loadStoredIssue(profile, sessionId, date) {
  const prefix = buildIssueKeyPrefix(profile, { date, sessionId });
  const bucketKey = profile.storage.htmlBucketKey;
  const [metadataRaw, emailHtml, plaintext] = await Promise.all([
    getObjectAsText(bucketKey, `${prefix}/metadata.json`),
    getObjectAsText(bucketKey, `${prefix}/email.html`),
    getObjectAsText(bucketKey, `${prefix}/index.txt`),
  ]);
  const metadata = JSON.parse(metadataRaw);
  return {
    metadata,
    newsletter: { subject: metadata.subject, previewText: metadata.previewText, heroHeadline: metadata.heroHeadline },
    emailHtml,
    plaintext,
  };
}

export async function deliverTodaysIssueToSubscriber({ subscriberId, email, publicationId = "ai-edge", date = new Date() }, deps = {}) {
  const { d1, mail } = deps.d1 ? deps : runtime();
  if (!mail) return { ok: false, status: "sender_not_configured" };
  const profile = getNewsletterProfile(publicationId);
  const sessionId = await (deps.findSession || findLatestIssueSessionId)(profile, { date });
  if (!sessionId) return { ok: true, status: "no_issue_today" };
  try {
    const buildResult = await (deps.loadIssue || loadStoredIssue)(profile, sessionId, date);
    const policy = await checkIssueDeliveryPolicy(buildResult.metadata, date, { maintenance: deps.maintenance });
    if (!policy.ok) return { ok: true, status: "issue_deferred", reason: policy.status, sessionId };
    const result = await sendIssueToRecipient({ profile, sessionId, recipient: { id: subscriberId, email }, buildResult, d1, mail });
    return { ...result, sessionId };
  } catch (error) {
    return { ok: false, status: "issue_unavailable", sessionId, error: error?.message || String(error) };
  }
}

export async function getNewsletterDeliveryReadiness({ profile }, deps = {}) {
  try {
    const { d1, mail } = deps.d1 ? deps : runtime();
    if (!mail) return { ok: false, ready: false, status: "sender_not_configured", error: "Newsletter one.com sender is not configured." };
    const audience = await getAudienceReadiness(profile.id, { d1 });
    return { ...audience, provider: "aims-onecom", sender: process.env.COMMS_HUB_EMAIL_NEWSLETTER_ADDRESS || "newsletter@jonathan-harris.online" };
  } catch (error) {
    return { ok: false, ready: false, status: "provider_unavailable", error: error?.message || String(error) };
  }
}

export async function deliverNewsletterIssue({ profile, sessionId, buildResult, date = new Date() }, deps = {}) {
  const policy = await checkIssueDeliveryPolicy(buildResult.metadata, deps.now || new Date(), { maintenance: deps.maintenance });
  if (!policy.ok) return { ...policy, stage: "preflight" };
  if (policy.cutoffAt) buildResult = { ...buildResult, metadata: { ...buildResult.metadata, deliveryCutoffAt: policy.cutoffAt } };
  let d1, mail, existing, recipients;
  try {
    ({ d1, mail } = deps.d1 ? deps : runtime());
    if (!mail) return { ok: false, status: "sender_not_configured", stage: "preflight", error: "Newsletter one.com sender is not configured." };
    existing = await (deps.readDelivery || readCampaignDelivery)({ profile, sessionId, date });
    recipients = await (deps.listRecipients || listEligibleSubscribers)(profile.id, { d1 });
  } catch (error) {
    return { ok: false, status: "delivery_preflight_failed", stage: "preflight", safeToRetry: true, error: error.message };
  }
  if (existing.delivery?.status === "dispatched") return { ok: true, status: "already_dispatched", ...existing.delivery,
    deliveryAssurance: "smtp_acceptance_only", inboxConfirmed: false };
  if (!recipients.length) return { ok: false, status: "audience_empty", stage: "preflight", error: "No verified, consented newsletter subscribers are eligible for delivery." };
  const issueId = sessionId;
  let sent = 0;
  let failed = 0;
  let deferred = 0;
  const clock = typeof deps.clock === "function" ? deps.clock : () => Date.now();
  for (const recipient of recipients) {
    if (buildResult.metadata?.deliveryCutoffAt && clock() >= Date.parse(buildResult.metadata.deliveryCutoffAt)) {
      // A cutoff is not an SMTP failure. Preserve unsent recipients for a
      // subsequent authorised window instead of misreporting provider errors.
      deferred = recipients.length - sent - failed;
      break;
    }
    const result = await sendIssueToRecipient({ profile, sessionId, recipient, buildResult, d1, mail });
    if (result.ok) { sent += 1; continue; }
    failed += 1;
    if (result.status === "delivery_reconciliation_required") {
      return { ok: false, status: result.status, stage: "send", sent, failed, error: result.error };
    }
  }
  const deliveryId = `aims-${sessionId}`;
  await recordCampaignDelivery({
    profile,
    sessionId,
    campaignId: deliveryId,
    listId: profile.id,
    status: failed || deferred ? "partial" : "dispatched",
    campaignStatus: failed || deferred ? "partial" : "sent",
    createdAt: new Date().toISOString(),
    sentAt: new Date().toISOString(),
    date,
  });
  return {
    ok: failed === 0 && deferred === 0,
    status: deferred ? "delivery_cutoff_deferred" : failed ? "partial_delivery" : "dispatched",
    provider: "aims-onecom", deliveryId, audience: recipients.length, sent, failed, deferred,
    deliveryAssurance: "smtp_acceptance_only", inboxConfirmed: false };
}

export async function getCampaignStatus(deliveryId, { d1 = runtime().d1 } = {}) {
  const issueId = String(deliveryId || "").replace(/^aims-/, "");
  const result = await d1.query("SELECT status, COUNT(*) AS count FROM newsletter_delivery_recipients WHERE issue_id=? GROUP BY status", [issueId]);
  const transport = await d1.query(`SELECT transport_status, COUNT(*) AS count FROM newsletter_delivery_recipients
    WHERE issue_id=? GROUP BY transport_status`, [issueId]);
  const monitor = await d1.query("SELECT MAX(last_success_at) AS last_success_at FROM newsletter_delivery_monitor_state");
  const lastSuccessAt = monitor.results?.[0]?.last_success_at || null;
  return { ok: true, provider: "aims-onecom", deliveryId, inboxConfirmed: false,
    deliveryMonitor: { lastSuccessAt },
    deliveryAssurance: "smtp_acceptance_and_reports_only",
    transportCounts: Object.fromEntries((transport.results || []).map(row => [row.transport_status, Number(row.count)])),
    counts: Object.fromEntries((result.results || []).map((row) => [row.status, Number(row.count)])) };
}
