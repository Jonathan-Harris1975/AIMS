export function buildReflectionReport({ periodStart, periodEnd, scorecard, competenceCells = [], overrides = 0, dataTruncated = false, generatedAt = new Date().toISOString() }) {
  if (!scorecard || !periodStart || !periodEnd) throw new TypeError("Reflection report requires a period and scorecard.");
  const degraded = competenceCells.filter((cell) => cell.status === "degraded").map((cell) => ({
    service: cell.service, channel: cell.channel, intent: cell.intent, riskBand: cell.riskBand,
  }));
  return Object.freeze({
    version: 1,
    generatedAt,
    period: Object.freeze({ from: periodStart, to: periodEnd }),
    mode: "reporting_only",
    scorecard: Object.freeze({
      baselineId: scorecard.baselineId, total: scorecard.total, passed: scorecard.passed,
      failed: scorecard.failed, score: scorecard.score,
    }),
    competence: Object.freeze({
      cellCount: competenceCells.length,
      degraded,
      insufficientData: competenceCells.filter((cell) => cell.status === "insufficient_data").length,
      truncated: dataTruncated === true,
    }),
    operatorCorrections: Math.max(0, Number(overrides) || 0),
    changesMade: [],
    alerts: Object.freeze(degraded.map((cell) => ({ type: "competence_degraded", ...cell }))),
  });
}

export default buildReflectionReport;
