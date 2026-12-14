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
    const intelligence = this.context.intelligenceLedger
      ? await this.context.intelligenceLedger.metrics({ from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() })
      : { enabled: false, decisions: 0, unknownCostDecisions: 0, events: [] };
    const range = { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
    const digestSkeleton = {
      schemaVersion: 1,
      mode: "observe",
      range,
      coverage: intelligence.enabled ? "partial" : "disabled",
      decisionCount: intelligence.decisions,
      outcomeEventGroups: intelligence.events,
      unknownCostDecisionCount: intelligence.unknownCostDecisions,
      learnedChangeCount: 0,
      unresolvedHumanItems: null,
    };
    return { ...metrics, newsletterRequestSignals: newsletterRequestSignals(), intelligence, digestSkeleton };
  }
}
export default CommsHubMetricsService;
