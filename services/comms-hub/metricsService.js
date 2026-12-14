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
}
export default CommsHubMetricsService;
