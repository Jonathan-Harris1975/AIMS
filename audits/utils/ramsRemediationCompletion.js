const sha = value => /^[a-f0-9]{40}$/.test(value || '');
const digest = value => /^[a-f0-9]{64}$/.test(value || '');

export function verifiedRamsReplacement(batch, state) {
  if (!batch.resolutionBasis && !batch.replacementReceipt) return true;
  const receipt = batch.replacementReceipt;
  return batch.resolutionBasis === 'verified_replacement' && receipt?.schemaVersion === 'audit-remediation-replacement/v1' &&
    receipt.pipeline === state.pipeline && receipt.runId === state.runId && receipt.batchId === batch.id && receipt.repository === state.repository &&
    receipt.planKey === batch.planKey && digest(receipt.planDigest) && digest(receipt.providerReservationDigest) &&
    receipt.originalPullRequest?.number === batch.pullRequest?.number && receipt.originalPullRequest.headSha === batch.pullRequest?.headSha &&
    receipt.originalPullRequest.state === 'closed' &&
    receipt.originalPullRequest.merged === false && sha(receipt.originalPullRequest.headSha) &&
    Number.isInteger(receipt.replacementPullRequest?.number) && receipt.replacementPullRequest.number !== batch.pullRequest?.number &&
    sha(receipt.replacementPullRequest.headSha) && receipt.replacementPullRequest.mergeSha === batch.mergeSha &&
    sha(receipt.deployedSha) && receipt.verification?.deployedSha === receipt.deployedSha &&
    receipt.verification.regressionTestPath === batch.verification.regressionTestPath &&
    receipt.verification.productionCheck === batch.verification.productionCheck &&
    ['governed_canonical_source', 'original_plan'].includes(receipt.scopeBasis) &&
    Array.isArray(receipt.sourceFindingIds) && receipt.sourceFindingIds.length > 0;
}

// A RAMS processing report is not proof that its fixes have landed. Replacement
// evidence never changes the recorded original PR into a merged PR.
export async function readRamsRemediationCompletion({ pipeline, runId, config, fetchImpl = fetch }) {
  if (!['website', 'content'].includes(pipeline) || !/^[A-Za-z0-9._:-]{1,128}$/.test(runId || '')) {
    throw new Error('RAMS remediation requires an exact pipeline and runId');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs || 15000);
  try {
    let response;
    try {
      response = await fetchImpl(`${config.baseUrl}/remediation/${pipeline}/${encodeURIComponent(runId)}`, {
        headers: { authorization: `Bearer ${config.apiKey}` }, signal: controller.signal, redirect: "manual",
      });
    } catch (error) { error.networkFailure = true; throw error; }
    if (response.status === 202) return { status: 'pending', runId, pipeline };
    if (!response.ok) {
      const error = new Error(`RAMS remediation state returned HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const state = await response.json();
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('RAMS remediation state is invalid');
    if (state.pipeline !== pipeline || state.runId !== runId) throw new Error('RAMS remediation identity mismatch');
    if (!['pending', 'running', 'completed', 'attention_required'].includes(state.status)) {
      throw new Error('RAMS remediation status is invalid');
    }
    if (state.status === 'completed') {
      if (!Array.isArray(state.batches) || !Array.isArray(state.manualReview) || state.manualReview.length ||
          state.batches.some(batch => !batch || typeof batch !== 'object' || batch.status !== 'verified' || !/^[a-f0-9]{40}$/.test(batch.mergeSha || '') ||
            !batch.verification?.regressionTestPath || !batch.verification?.productionCheck || !verifiedRamsReplacement(batch, state))) {
        throw new Error('RAMS completion lacks verified repair, merge and production evidence');
      }
    }
    return state;
  } catch (error) {
    if (error.networkFailure || error.name === 'AbortError' || error.status >= 500 || error.status === 429) {
      return { status: 'pending', runId, pipeline, probeError: 'RAMS status temporarily unavailable; completion unverified' };
    }
    return { status: 'attention_required', runId, pipeline, error: error.message || 'RAMS completion could not be verified' };
  } finally { clearTimeout(timer); }
}
