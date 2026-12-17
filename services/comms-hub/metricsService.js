import { OutreachReplyShadowRepository } from "../outreach/services/replyShadowRepository.js";
import { buildShadowGovernance } from "../shared/intelligence/shadowGovernance.js";
import { runCommsHubSafetyReplay } from "./intelligence/replayAdapter.js";
import { withOfflineConfidenceReplay } from "./intelligence/confidenceCandidateReplay.js";
import { CommsHubError } from './errors.js';
import { newsletterRequestSignals } from '../newsletter/telemetry.js';

export class CommsHubMetricsService {
  constructor({ context }) { this.context = context; }
  async get({ from, to }) {
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs || toMs - fromMs > 366 * 86400000) {
      throw new CommsHubError(400, 'metrics_range_invalid', 'Metrics range is invalid.');
    }
    const metrics = await this.context.operationsRepository.metrics({ from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() });
    return { ...metrics, newsletterRequestSignals: newsletterRequestSignals() };
  }

  async getIntelligence({ from, to }) {
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs || toMs - fromMs > 366 * 86400000) {
      throw new CommsHubError(400, 'metrics_range_invalid', 'Metrics range is invalid.');
    }
    const enabled = this.context.config?.intelligenceLedgerEnabled === true;
    if (!enabled) {
      return {
        enabled: false,
        collection: 'disabled',
        period: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() },
        queryComplete: false,
        decisions: [],
        outcomes: [],
        attribution: null,
        attributionSummary: "Disabled",
        corrections: [],
      };
    }
    const metrics = await this.context.operationsRepository.intelligenceMetrics({
      from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(),
    });
    const attributionSummary = Object.entries(metrics.attribution || {})
      .map(([status, count]) => `${status}: ${count}`).join(", ");
    return { enabled: true, collection: 'active', ...metrics, attributionSummary };
  }
  async getOutreachReplyShadow({ from, to }) {
    const fromMs = Date.parse(from), toMs = Date.parse(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs || toMs - fromMs > 90 * 86400000) {
      throw new CommsHubError(400, "metrics_range_invalid", "Outreach shadow metrics range is invalid.");
    }
    if (this.context.config?.outreachIntelligenceLedgerEnabled !== true || this.context.config?.outreachReplyShadowEnabled !== true) {
      return {mode:"disabled",counts:null,byCategory:[],calibration:"not_established",actualOutcomes:false};
    }
    return new OutreachReplyShadowRepository(this.context.d1).summary({from:new Date(fromMs).toISOString(),to:new Date(toMs).toISOString()});
  }

  async getIntelligenceShadow({ from, to }) {
    if (this.context.config?.intelligenceShadowEnabled !== true || this.context.config?.intelligenceLedgerEnabled !== true) {
      return { mode: "disabled", changesApplied: 0 };
    }
    const evidence = await this.context.operationsRepository.intelligenceShadowEvidence({ from, to });
    return withOfflineConfidenceReplay(buildShadowGovernance({ ...evidence, config: this.context.config, replay: runCommsHubSafetyReplay(),
      governedLessons: await this.context.operationsRepository.listIntelligenceLessons({at:to}) }), evidence);
  }

  async getIntelligenceDigest({ from, to }) {
    const metrics = await this.getIntelligence({ from, to });
    if (!metrics.enabled) {
      return {
        version: "observe-only-v1",
        enabled: false,
        collection: metrics.collection,
        period: metrics.period,
        handled: null,
        outcomes: null,
        attribution: null,
        corrections: null,
        humanReview: null,
        learnedChanges: { state: "not_active", count: null },
        cost: { state: "not_recorded", amount: null, currency: null },
      };
    }
    const sum = (items) => items.reduce((total, item) => total + Number(item.count || 0), 0);
    const byAction = Object.fromEntries(["held", "reviewed", "autonomous", "outreach_send", "outreach_reply"]
      .map((action) => [action, sum(metrics.decisions.filter((row) => row.action_class === action))]));
    return {
      version: "observe-only-v1",
      enabled: true,
      collection: metrics.collection,
      period: metrics.period,
      handled: { total: sum(metrics.decisions), byAction },
      outcomes: { total: sum(metrics.outcomes) },
      attribution: metrics.attribution,
      corrections: { total: sum(metrics.corrections), byCategory: metrics.corrections },
      humanReview: { heldDecisions: byAction.held },
      learnedChanges: { state: "not_active", count: 0 },
      cost: { state: "not_recorded", amount: null, currency: null },
    };
  }

}
export default CommsHubMetricsService;
