import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { visualQaCache, qaFingerprint } from "../../shared/utils/validatedResultCache.js";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseStructuredJson, strictJsonResponseFormat } from "../../shared/utils/structuredJson.js";
import { AUDIO_QA_VERSION, reviewRenderedAudio } from "./renderedAudioQa.js";

const execFileAsync = promisify(execFile);
const DEFAULT_MIN_SECONDS = Number(process.env.BLOTATO_RENDERED_MIN_SECONDS || 35);
const DEFAULT_MAX_SECONDS = Number(process.env.BLOTATO_RENDERED_MAX_SECONDS || 55);
const DEFAULT_THRESHOLD = Math.min(70, Number(process.env.BLOTATO_RENDERED_QA_THRESHOLD) || 70);
const DEFAULT_FRAME_COUNT = Math.max(4, Math.min(12, Number(process.env.BLOTATO_RENDERED_QA_FRAMES || 8)));
const DEFAULT_MAX_BYTES = Math.max(10_000_000, Number(process.env.BLOTATO_RENDERED_QA_MAX_BYTES || 120_000_000));
const MEDIA_PROCESS_TIMEOUT_MS = 60_000;
const REVIEW_TIMEOUT_MS = 600_000;
const RENDERED_VIDEO_QA_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    score: { type: "number" },
    hookPerformance: { type: "number" },
    sourceRelevance: { type: "number" },
    sceneAlignment: { type: "number" },
    continuity: { type: "number" },
    visualProgression: { type: "number" },
    visualQuality: { type: "number" },
    captionLegibility: { type: "number" },
    defects: { type: "array", items: { type: "string" } },
    hardDefects: { type: "array", items: { type: "string" } },
    summary: { type: "string" },
    recommendation: { type: "string" },
  },
  required: [
    "score", "hookPerformance", "sourceRelevance", "sceneAlignment", "continuity",
    "visualProgression", "visualQuality", "captionLegibility", "defects", "hardDefects",
    "summary", "recommendation",
  ],
});

function compact(value = "", max = 3000) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function boolEnv(name, fallback = false) {
  const value = String(process.env[name] ?? "").trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on", "y"].includes(value)) return true;
  if (["0", "false", "no", "off", "n"].includes(value)) return false;
  return fallback;
}

function score(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(100, Math.round(parsed))) : 0;
}

function stringArray(value) {
  return Array.isArray(value) ? value.map((item) => compact(item, 320)).filter(Boolean).slice(0, 15) : [];
}

function parseRate(value = "") {
  const [numerator, denominator = "1"] = String(value || "").split("/");
  const top = Number(numerator);
  const bottom = Number(denominator);
  return Number.isFinite(top) && Number.isFinite(bottom) && bottom !== 0 ? top / bottom : 0;
}

export function evaluateRenderedVideoTechnical(metadata = {}, {
  minSeconds = DEFAULT_MIN_SECONDS,
  maxSeconds = DEFAULT_MAX_SECONDS,
} = {}) {
  const durationSeconds = Number(metadata.durationSeconds || 0);
  const width = Number(metadata.width || 0);
  const height = Number(metadata.height || 0);
  const fps = Number(metadata.fps || 0);
  const aspect = height > 0 ? width / height : 0;
  const defects = [];
  const warnings = [];

  if (!durationSeconds || durationSeconds < minSeconds || durationSeconds > maxSeconds) {
    defects.push(`Finished duration ${durationSeconds ? durationSeconds.toFixed(2) : "unknown"}s is outside ${minSeconds}-${maxSeconds}s.`);
  }
  if (width < 720 || height < 1280) defects.push(`Finished resolution ${width}x${height} is below 720x1280.`);
  if (!aspect || Math.abs(aspect - 9 / 16) > 0.035) defects.push(`Finished aspect ratio ${aspect ? aspect.toFixed(3) : "unknown"} is not vertical 9:16.`);
  if (fps > 0 && fps < 24) warnings.push(`Finished frame rate is low (${fps.toFixed(2)} fps).`);

  return {
    pass: defects.length === 0,
    durationSeconds,
    width,
    height,
    fps: Number(fps.toFixed(3)),
    aspectRatio: aspect ? Number(aspect.toFixed(4)) : 0,
    minSeconds,
    maxSeconds,
    defects,
    warnings,
  };
}

export function evaluateRenderedVideoAudioTechnical(metadata = {}) {
  const durationSeconds = Number(metadata.durationSeconds || 0);
  const audioDurationSeconds = Number(metadata.audioDurationSeconds || 0);
  const defects = [];
  if (!(Number(metadata.audioStreamCount) > 0)) {
    defects.push("Finished render has no audio stream.");
  } else if (!audioDurationSeconds) {
    defects.push("Finished render audio duration could not be verified.");
  } else if (!durationSeconds || Math.abs(audioDurationSeconds - durationSeconds) > 1.5) {
    defects.push(`Finished audio/video duration mismatch (${audioDurationSeconds.toFixed(2)}s audio, ${durationSeconds.toFixed(2)}s video).`);
  }
  return {
    pass: defects.length === 0,
    audioStreamCount: Math.max(0, Number(metadata.audioStreamCount) || 0),
    audioDurationSeconds,
    audioIntegrityScore: defects.length ? 0 : 100,
    defects,
  };
}

export function evaluateAudioSignal(log = "", durationSeconds = 0) {
  const peak = String(log).match(/max_volume:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dB/i);
  const mean = String(log).match(/mean_volume:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dB/i);
  const pauses = [...String(log).matchAll(/silence_duration:\s*(\d+(?:\.\d+)?)/g)].map((match) => Number(match[1]));
  const silentSeconds = pauses.reduce((sum, value) => sum + value, 0);
  const defects = [];
  if (!peak || !mean || !Number.isFinite(durationSeconds) || durationSeconds <= 0) defects.push("Audio signal measurements unavailable.");
  else if (Number(peak[1]) < -35 || mean[1] === "-inf" || Number(mean[1]) < -45) defects.push("Finished audio is silent or inaudible.");
  if (silentSeconds > durationSeconds * 0.6) defects.push("Finished audio contains excessive silence.");
  return { pass: defects.length === 0, silentSeconds, meanDb: mean && Number.isFinite(Number(mean[1])) ? Number(mean[1]) : null, defects };
}

async function probeAudioSignal(filePath, durationSeconds, signal) {
  const { stderr } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-nostats", "-i", filePath, "-map", "0:a:0",
    "-vn", "-af", "silencedetect=noise=-45dB:d=1,volumedetect", "-f", "null", "-",
  ], { maxBuffer: 2_000_000, timeout: MEDIA_PROCESS_TIMEOUT_MS, signal });
  return evaluateAudioSignal(stderr, durationSeconds);
}

export async function probeRenderedVideo(filePath, { signal } = {}) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    filePath,
  ], { maxBuffer: 5_000_000, timeout: MEDIA_PROCESS_TIMEOUT_MS, signal });
  const payload = JSON.parse(stdout);
  const video = (payload.streams || []).find((stream) => stream.codec_type === "video") || {};
  const audioStreams = (payload.streams || []).filter((stream) => stream.codec_type === "audio");
  const audio = audioStreams[0] || {};
  const audioTimeBase = parseRate(audio.time_base || "0");
  const audioDurationSeconds = Number(audio.duration || 0)
    || (Number(audio.duration_ts || 0) && audioTimeBase ? Number(audio.duration_ts) * audioTimeBase : 0);
  return {
    durationSeconds: Number(video.duration || payload.format?.duration || 0),
    width: Number(video.width || 0),
    height: Number(video.height || 0),
    fps: parseRate(video.avg_frame_rate || video.r_frame_rate),
    codec: compact(video.codec_name || "", 80),
    format: compact(payload.format?.format_name || "", 120),
    sizeBytes: Number(payload.format?.size || 0),
    audioStreamCount: audioStreams.length,
    audioDurationSeconds,
    audioCodec: compact(audio.codec_name || "", 80),
  };
}

async function downloadVideo(mediaUrl, filePath, { maxBytes = DEFAULT_MAX_BYTES, signal } = {}) {
  const configuredTimeout = Number(process.env.BLOTATO_RENDERED_QA_DOWNLOAD_TIMEOUT_MS || 120_000);
  const timeout = Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0
    ? Math.min(configuredTimeout, REVIEW_TIMEOUT_MS) : 120_000;
  const downloadDeadline = AbortSignal.timeout(timeout);
  const downloadSignal = signal ? AbortSignal.any([signal, downloadDeadline]) : downloadDeadline;
  // Keep the abort signal attached until the final chunk, not just until headers.
  const response = await fetch(mediaUrl, {
    signal: downloadSignal,
    headers: {
      accept: "video/mp4,video/*;q=0.9,*/*;q=0.1",
      "user-agent": "AI-management-suite/production (+https://jonathan-harris.online)",
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    const err = new Error(`Rendered video download failed with status ${response.status}`);
    err.statusCode = 502;
    throw err;
  }
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) {
    await response.body?.cancel();
    const err = new Error(`Rendered video is too large for QA (${declared}/${maxBytes} bytes)`);
    err.statusCode = 413;
    throw err;
  }

  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`Rendered video exceeded QA download limit (${total}/${maxBytes} bytes)`);
        err.statusCode = 413;
        throw err;
      }
      chunks.push(chunk);
    }
  } catch (error) {
    downloadSignal.throwIfAborted();
    throw error;
  }
  downloadSignal.throwIfAborted();
  await writeFile(filePath, Buffer.concat(chunks), { signal: downloadSignal });
  return total;
}

export function renderedVideoSampleTimes(durationSeconds, frameCount = DEFAULT_FRAME_COUNT) {
  const safeDuration = Math.max(1, Number(durationSeconds || 1));
  const count = Math.max(6, Math.min(12, Number(frameCount || DEFAULT_FRAME_COUNT)));
  const early = [0.25, 1.15, 2.65, 7.5, 13.5]
    .filter((time) => time < safeDuration - 0.3);
  const end = Math.max(0, safeDuration - 0.2);
  const remaining = count - early.length;
  const lastEarly = early.at(-1) ?? 0;
  const later = Array.from({ length: remaining }, (_, index) =>
    lastEarly + ((end - lastEarly) * (index + 1)) / remaining
  );
  return [...new Set([...early, ...later].map((time) => Number(time.toFixed(3))))];
}

async function createContactSheet(filePath, outputPath, { durationSeconds, frameCount = DEFAULT_FRAME_COUNT, signal } = {}) {
  const times = renderedVideoSampleTimes(durationSeconds, frameCount);
  const columns = times.length <= 8 ? 4 : 6;
  const rows = Math.ceil(times.length / columns);
  const frameDir = path.join(path.dirname(outputPath), "frames");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(frameDir, { recursive: true }));

  for (const [index, time] of times.entries()) {
    const framePath = path.join(frameDir, `frame-${String(index).padStart(2, "0")}.jpg`);
    await execFileAsync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-ss", String(time),
      "-i", filePath,
      "-frames:v", "1",
      "-vf", "scale=360:640:force_original_aspect_ratio=decrease,pad=360:640:(ow-iw)/2:(oh-ih)/2",
      "-q:v", "3",
      framePath,
    ], { maxBuffer: 10_000_000, timeout: MEDIA_PROCESS_TIMEOUT_MS, signal });
  }

  await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-framerate", "1",
    "-i", path.join(frameDir, "frame-%02d.jpg"),
    "-vf", `tile=${columns}x${rows}:nb_frames=${times.length}:padding=4:margin=4`,
    "-frames:v", "1",
    "-q:v", "3",
    outputPath,
  ], { maxBuffer: 10_000_000, timeout: MEDIA_PROCESS_TIMEOUT_MS, signal });
}

export function buildRenderedVideoQaPrompt({ pack = {}, article = {}, technical = {}, frameCount = DEFAULT_FRAME_COUNT } = {}) {
  const scenes = Array.isArray(pack.scenes)
    ? pack.scenes.map((scene, index) => `${index + 1}. VO: ${compact(scene?.script, 260)} | planned visual: ${compact(scene?.mediaSource, 500)}`).join("\n")
    : "";
  return [
    "Audit the finished vertical social video represented by this chronological contact sheet.",
    "This is post-render quality control. Judge the actual frames, not the script plan or prompt compliance.",
    "The video must finish within 35-55 seconds and normally targets roughly 45 seconds. Ordinary subtitle captions are expected; do not fail legitimate readable captions. Do \
fail gibberish, cropped/unreadable captions, accidental logos or image-generated pseudo-text.",
    "Audio is checked separately for stream presence, duration integrity and signal audibility.",
    "This contact sheet cannot establish spoken-word accuracy, pronunciation, voice quality or caption sync.",
    "Do not claim those audio qualities were audited by this visual-only review; a separate evidence-based audio review follows.",
    "The first three cells are deliberately sampled from the opening three seconds. Assess the hook as one part of publication readiness: movement, specificity, \
visual tension, immediate source relevance and whether it stops a rapid scroll.",
    "0–3 seconds: score source-specific action, evidence or setting, and context-appropriate viewer relevance in the first readable captions, and framing that still works on mute. \
    A generic worker at a desk and an abstract command are weak even if the captions are technically legible. Do not infer actual motion between stills.",
    "3–15 seconds: look for the next meaningful story beat in observed captions and visuals. For operational stories, this may be a distinct consequence, check, comparison or \
    decision. For foundational science, physics or theoretical research, it may be the research question, evidence or result and why it matters. Do not require an immediate \
    practical use, operational decision or literal visualisation of an abstract phenomenon. Do not credit promises the sampled render does not support.",
    "Require a named affected person and practical consequence only when the source establishes one. For foundational research, assess whether the narration and visuals accurately \
    connect the research question, method or evidence, result and stated significance; do not invent a user, application or downstream impact.",
    "Judge affected people through source-specific scenes and observed captions together when the source concerns them. For stories involving children or people who cannot be \
    depicted under the visual rules, a relevant adult viewpoint with concrete, matching action is appropriate. Do not require a child or likeness in-frame. Generic proxies and \
    off-topic scenes remain defects.",
    "Give special weight to source relevance, scene-to-narration fit, visual progression and whether the sequence tells one coherent story.",
    "Penalise repeated static portraits, repeated desk scenes, arbitrary cards/board games/miniatures/toys/puzzles, generic AI imagery, irrelevant lifestyle imagery, weak \
change between scenes and visuals that could illustrate any article.",
    "A technically polished but off-topic video must score poorly. Treat a merely static but relevant opening as advisory; reject seriously off-topic visuals.",
    `Source title: ${compact(article.title, 300)}`,
    `Source summary: ${compact(article.summary || article.description, 1000)}`,
    `Hook: ${compact(pack.hook, 300)}`,
    `Script: ${compact(pack.script, 1800)}`,
    `Frame times in row-major order (seconds): ${renderedVideoSampleTimes(technical.durationSeconds, frameCount).join(", ")}`,
    `Technical metadata: ${JSON.stringify(technical)}`,
    `Scene plan:\n${scenes}`,
    "Return JSON only with exactly these keys:",
    '{"score":0,"hookPerformance":0,"sourceRelevance":0,"sceneAlignment":0,"continuity":0,"visualProgression":0,"visualQuality":0,"captionLegibility":0,"defects":[],\
"hardDefects":[],"summary":"","recommendation":""}',
    "Scores are 0-100. Hard defects include seriously off-topic visuals, repeated generic metaphor props, broken/unreadable captions, severe generated anatomy, logos/\
watermarks, or a sequence that does not match the source story.",
  ].join("\n");
}

function calibratedVideoScore(parsed = {}, technical = {}) {
  const weighted = [
    [parsed.hookPerformance, 0.18],
    [parsed.visualQuality, 0.20],
    [parsed.sourceRelevance, 0.16],
    [parsed.sceneAlignment, 0.16],
    [parsed.continuity, 0.10],
    [technical.audioIntegrityScore, 0.10],
    [parsed.visualProgression, 0.05],
    [parsed.captionLegibility, 0.05],
  ];
  const values = weighted.map(([value]) => Number(value)).filter(Number.isFinite);
  if (values.length < 6) return score(parsed.score);
  return score(weighted.reduce((sum, [value, weight]) => sum + score(value) * weight, 0));
}

export function normaliseRenderedVideoQa(raw, {
  threshold = DEFAULT_THRESHOLD,
  technical = {},
} = {}) {
  const parsed = typeof raw === "string" ? parseStructuredJson(raw, "Blotato rendered-video QA response") : raw;
  const defects = stringArray(parsed?.defects);
  const hardDefects = stringArray(parsed?.hardDefects);
  const result = {
    score: score(parsed?.score),
    calibratedScore: calibratedVideoScore(parsed, technical),
    reportedScore: score(parsed?.score),
    threshold: Math.max(1, Math.min(100, Number(threshold || DEFAULT_THRESHOLD))),
    hookPerformance: score(parsed?.hookPerformance),
    sourceRelevance: score(parsed?.sourceRelevance),
    sceneAlignment: score(parsed?.sceneAlignment),
    continuity: score(parsed?.continuity),
    visualProgression: score(parsed?.visualProgression),
    visualQuality: score(parsed?.visualQuality),
    captionLegibility: score(parsed?.captionLegibility),
    voiceAudio: score(technical?.audioIntegrityScore),
    defects,
    hardDefects,
    summary: compact(parsed?.summary, 900),
    recommendation: compact(parsed?.recommendation, 900),
    technical,
  };
  result.pass = Boolean(
    technical?.pass !== false
      && hardDefects.length === 0
      && result.calibratedScore >= result.threshold
      && result.hookPerformance >= 55
      && result.sourceRelevance >= 70
      && result.sceneAlignment >= 65
      && result.visualProgression >= 55
      && result.captionLegibility >= 70
  );
  return result;
}

export function assessRenderedVideoQaPublication(result = {}, {
  blockSoftFailures = false,
} = {}) {
  const hardFailure = result?.technical?.pass === false
    || stringArray(result?.hardDefects).length > 0;
  const softFailure = result?.pass === false && !hardFailure;
  return {
    // Critical defects are never advisory. Configuration cannot turn a broken
    // render into a publishable one. Soft findings remain configurable for the
    // existing monthly-audit workflow.
    block: result?.pass === false && (hardFailure || Boolean(blockSoftFailures)),
    hardFailure,
    softFailure,
  };
}

export function buildRenderedVideoQaError(result = {}) {
  const reasons = [
    ...(result.technical?.defects || []),
    ...(result.hardDefects || []),
    ...(result.defects || []),
  ].slice(0, 10);
  const err = new Error(`Blotato finished-video QA failed (${result.score || 0}/${result.threshold || DEFAULT_THRESHOLD}): ${reasons.join(" | ") || "finished render did not meet visual thresholds"}`);
  err.statusCode = 422;
  err.code = "blotato-rendered-quality-rejected";
  err.renderedVideoQa = result;
  return err;
}

export async function reviewRenderedVideo({
  mediaUrl,
  pack = {},
  article = {},
  sessionId = "blotato-rendered-qa",
  frameCount = DEFAULT_FRAME_COUNT,
} = {}) {
  if (!mediaUrl) throw new Error("Rendered video QA requires a media URL.");
  const enabled = boolEnv("BLOTATO_RENDERED_QA_ENABLED", true);
  if (!enabled) return { pass: true, skipped: true, reason: "disabled" };

  const signal = AbortSignal.timeout(REVIEW_TIMEOUT_MS);
  const directory = await mkdtemp(path.join(process.env.APP_TMP_DIR || os.tmpdir(), "blotato-rendered-qa-"));
  const videoPath = path.join(directory, "render.mp4");
  const contactSheetPath = path.join(directory, "contact-sheet.jpg");

  try {
    const downloadedBytes = await downloadVideo(mediaUrl, videoPath, { signal });
    const metadata = await probeRenderedVideo(videoPath, { signal });
    const technical = evaluateRenderedVideoTechnical(metadata);
    const audioTechnical = evaluateRenderedVideoAudioTechnical(metadata);
    technical.audio = audioTechnical;
    technical.audioIntegrityScore = audioTechnical.audioIntegrityScore;
    const audioSignal = audioTechnical.pass ? await probeAudioSignal(videoPath, metadata.durationSeconds, signal) : null;
    technical.audioSignal = audioSignal;
    technical.audioSemanticEvidence = "not-assessed";
    technical.captionSyncEvidence = "not-assessed";
    technical.pass = technical.pass && audioTechnical.pass && audioSignal?.pass === true;
    technical.defects.push(...audioTechnical.defects, ...(audioSignal?.defects || []));
    if (!technical.pass) technical.audioIntegrityScore = 0;
    technical.downloadedBytes = downloadedBytes;
    if (!technical.pass) {
      return {
        pass: false,
        score: 0,
        threshold: DEFAULT_THRESHOLD,
        hookPerformance: 0,
        sourceRelevance: 0,
        sceneAlignment: 0,
        continuity: 0,
        visualProgression: 0,
        visualQuality: 0,
        captionLegibility: 0,
        defects: technical.defects,
        hardDefects: technical.defects,
        summary: "Finished render failed technical validation before visual review.",
        recommendation: "Regenerate with the configured vertical template and keep the finished render inside 35-55 seconds.",
        technical,
      };
    }

    const { resilientRequest, getProviderDiagnosticsForRoute } = await import("../../shared/utils/ai-service.js");
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(videoPath, { signal })) digest.update(chunk);
    const qaKey = qaFingerprint({ version: 3, route: "blotatoVisualQa", video: digest.digest("hex"), frameCount,
      prompt: buildRenderedVideoQaPrompt({ pack, article, technical, frameCount }), technical, schema: RENDERED_VIDEO_QA_SCHEMA,
      threshold: DEFAULT_THRESHOLD, models: getProviderDiagnosticsForRoute("blotatoVisualQa").configuredProviders,
      audioQaVersion: AUDIO_QA_VERSION, audioModels: getProviderDiagnosticsForRoute("blotatoAudioQa").configuredProviders,
      providerPolicy: Object.entries(process.env).filter(([key]) => /^OPENROUTER_(PROVIDER_|SORT_BY|DATA_COLLECTION|SERVICE_TIER)/.test(key)) });
    const cached = visualQaCache.get(qaKey);
    if (cached) return cached;
    await createContactSheet(videoPath, contactSheetPath, { durationSeconds: metadata.durationSeconds, frameCount, signal });
    const contactSheet = await readFile(contactSheetPath, { signal });
    const maxJsonAttempts = Math.max(1, Math.min(3, Number(process.env.BLOTATO_RENDERED_QA_JSON_ATTEMPTS || 2)));
    let lastQaError = null;
    let result;
    for (let attempt = 1; attempt <= maxJsonAttempts; attempt += 1) {
      signal.throwIfAborted();
      let raw;
      try {
        raw = await resilientRequest("blotatoVisualQa", {
          signal,
          sessionId: `${sessionId}-json-${attempt}`,
          max_tokens: 1400,
          temperature: attempt === 1 ? 0.1 : 0,
          reasoning: { effort: "minimal" },
          response_format: strictJsonResponseFormat("blotato_rendered_video_qa", RENDERED_VIDEO_QA_SCHEMA),
          messages: [{
            role: "user",
            content: [
              { type: "text", text: `${buildRenderedVideoQaPrompt({ pack, article, technical, frameCount })}${attempt > 1 ?
                 "\nYour previous response was invalid JSON. Return one complete JSON object only." : ""}` },
              { type: "image_url", image_url: { url: `data:image/jpeg;base64,${contactSheet.toString("base64")}` } },
            ],
          }],
        });
      } catch (error) {
        signal.throwIfAborted();
        // The model wrapper already handles transport retries/failover. Only a
        // malformed or truncated model completion warrants another QA attempt.
        if (!["AI_TRUNCATED_COMPLETION", "AI_INVALID_STRUCTURED_OUTPUT", "invalid_completion"].includes(error?.code)) throw error;
        lastQaError = error;
        continue;
      }
      signal.throwIfAborted();
      try {
        result = normaliseRenderedVideoQa(raw, { technical });
        break;
      } catch (error) {
        lastQaError = error;
      }
    }
    if (result) {
      if (result.pass || !result.hardDefects.length && result.technical?.pass !== false) {
        const audioQa = await reviewRenderedAudio({
          videoPath, audioPath: path.join(directory, "audio.wav"), contactSheet, pack,
          sampleTimes: renderedVideoSampleTimes(metadata.durationSeconds, frameCount),
          sessionId: `${sessionId}-audio`, request: resilientRequest, signal,
        });
        signal.throwIfAborted();
        result.audioQa = audioQa;
        technical.audioSemanticEvidence = audioQa.available ? "reviewed" : "unavailable";
        technical.captionSyncEvidence = audioQa.available ? "sampled" : "unavailable";
        if (audioQa.available) {
          technical.audioIntegrityScore = Math.min(audioQa.narrationScore, audioQa.pronunciationScore, audioQa.voiceQualityScore);
          result.voiceAudio = technical.audioIntegrityScore;
          result.calibratedScore = calibratedVideoScore(result, technical);
        }
        if (!audioQa.pass) {
          result.pass = false;
          result.hardDefects.push(...audioQa.hardDefects);
          result.defects.push(...audioQa.hardDefects);
          if (!audioQa.available) {
            result.skipped = true;
            result.reason = "audio_qa_evidence_unavailable";
          }
        } else if (result.calibratedScore < result.threshold) result.pass = false;
      }
      if (!result.skipped) visualQaCache.put(qaKey, result);
      return result;
    }

    if (boolEnv("BLOTATO_RENDERED_QA_INFRASTRUCTURE_FALLBACK", true)) {
      return {
        pass: false,
        skipped: true,
        reason: "qa_infrastructure_unavailable",
        error: compact(lastQaError?.message || lastQaError, 500),
        score: null,
        threshold: DEFAULT_THRESHOLD,
        technical,
        defects: ["Rendered-video visual QA evidence was unavailable."],
        hardDefects: ["missing_rendered_video_qa_evidence"],
      };
    }
    throw lastQaError || new Error("Rendered-video QA returned no valid structured result.");
  } catch (error) {
    if (boolEnv("BLOTATO_RENDERED_QA_INFRASTRUCTURE_FALLBACK", true)) {
      return {
        pass: false,
        skipped: true,
        reason: signal.aborted || error?.name === "TimeoutError" ? "qa_deadline_exceeded" : "qa_infrastructure_unavailable",
        error: compact(error?.message || error, 500),
        score: null,
        threshold: DEFAULT_THRESHOLD,
        defects: ["Rendered-video visual QA evidence was unavailable."],
        hardDefects: ["missing_rendered_video_qa_evidence"],
      };
    }
    if (!boolEnv("BLOTATO_RENDERED_QA_REQUIRED", true)) {
      return { pass: true, skipped: true, reason: "qa_unavailable", error: compact(error?.message || error, 500) };
    }
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export default {
  assessRenderedVideoQaPublication,
  buildRenderedVideoQaError,
  buildRenderedVideoQaPrompt,
  evaluateRenderedVideoTechnical,
  normaliseRenderedVideoQa,
  probeRenderedVideo,
  reviewRenderedVideo,
};
