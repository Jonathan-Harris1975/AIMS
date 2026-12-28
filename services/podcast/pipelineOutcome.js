// A resolved pipeline promise is not proof that an episode was published.
export function podcastPipelineSucceeded(result) {
  return Boolean(result && result.ok === true && result.partialFailure !== true
    && result.rss?.ok === true && result.rebuild?.ok === true);
}

// The feed creator returns exact required episode identity only after upload.
export function confirmedPodcastRssReceipt(result, sessionId = result?.sessionId) {
  const receipt = result?.rss?.result;
  const episode = receipt?.episode;
  return Boolean(typeof sessionId === "string" && /^TT-/.test(sessionId) &&
    result?.sessionId === sessionId && result?.rss?.ok === true && receipt?.ok === true &&
    episode?.sessionId === sessionId && episode?.guid === sessionId && /^https:\/\//i.test(episode?.url || ""));
}

export function podcastTtsFailureOutcome(tts, stage = "tts-and-audio-storage") {
  if (!tts || tts.ok || !["POLLY_ACCESS_DENIED", "TTS_INCOMPLETE"].includes(tts.code) ||
      typeof tts.retryable !== "boolean") return null;
  return { ok: false, reason: tts.code, code: tts.code, statusCode: 503, stage,
    error: tts.error || "TTS pipeline failed", retryable: tts.retryable };
}
