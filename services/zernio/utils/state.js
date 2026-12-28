import { createHash } from "node:crypto";
import { readJsonState, readJsonStateFresh, writeJsonState, flushStateWrites } from "../../shared/utils/stateFile.js";
import { claimDurableLease, completeDurableLease, releaseDurableLease } from "../../shared/utils/durableLease.js";

const STATE_FILE = "zernio-social-state.json";
const MAX_HISTORY = 12;
const MAX_SLOT_CLAIMS = 240;
const MAX_LEDGER = 80;
const MAX_SOURCE_HISTORY = 120;
const MAX_SPOTLIGHT_PEOPLE = 24;
const PENDING_SLOT_TTL_MS = Number(process.env.ZERNIO_SLOT_PENDING_TTL_MS || 2 * 60 * 60 * 1000);
const COMPLETED_SLOT_TTL_MS = Number(process.env.ZERNIO_SLOT_COMPLETED_TTL_MS || 90 * 24 * 60 * 60 * 1000);
const activeSlotClaims = new Set();

function emptyState() {
  return {
    lanes: {},
    quiz: {
      topics: [],
      scheduled: [],
      nextFormatIndex: 0,
    },
    slotClaims: [],
    weeklyLedger: [],
    spotlightPeople: [],
    usedSocialSources: [],
  };
}

function ensureArray(value) {
  return Array.isArray(value) ? value : [];
}

function normaliseState(raw) {
  const state = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : emptyState();
  return {
    lanes: state?.lanes && typeof state.lanes === "object" ? state.lanes : {},
    quiz: {
      topics: ensureArray(state?.quiz?.topics),
      scheduled: ensureArray(state?.quiz?.scheduled),
      nextFormatIndex: Number.isInteger(state?.quiz?.nextFormatIndex) ? state.quiz.nextFormatIndex : 0,
    },
    slotClaims: ensureArray(state?.slotClaims),
    weeklyLedger: ensureArray(state?.weeklyLedger),
    spotlightPeople: ensureArray(state?.spotlightPeople),
    usedSocialSources: ensureArray(state?.usedSocialSources),
  };
}

export function readZernioState() {
  return normaliseState(readJsonState(STATE_FILE, emptyState()));
}

export async function readZernioStateFresh() {
  return normaliseState(await readJsonStateFresh(STATE_FILE, emptyState()));
}

export function writeZernioState(state) {
  writeJsonState(STATE_FILE, normaliseState(state));
}

function trimHistory(values) {
  return ensureArray(values).slice(-MAX_HISTORY);
}

function normaliseSlotPart(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function buildScheduleSlotKey({ scope, scheduledDateTime, profileName, accountId }) {
  return [
    normaliseSlotPart(scope || "zernio"),
    normaliseSlotPart(scheduledDateTime),
    normaliseSlotPart(profileName),
    normaliseSlotPart(accountId),
  ].join("|");
}

function sameScheduleSlot(claim = {}, input = {}) {
  return normaliseSlotPart(claim.scope || "zernio") === normaliseSlotPart(input.scope || "zernio")
    && normaliseSlotPart(claim.scheduledDateTime) === normaliseSlotPart(input.scheduledDateTime)
    && normaliseSlotPart(claim.profileName) === normaliseSlotPart(input.profileName)
    && normaliseSlotPart(claim.accountId) === normaliseSlotPart(input.accountId);
}

function cleanSlotClaims(claims, now = Date.now()) {
  return ensureArray(claims)
    .filter((claim) => claim && typeof claim.key === "string")
    .filter((claim) => {
      const expiresAt = Number(claim.expiresAt) || 0;
      return expiresAt > now;
    })
    .slice(-MAX_SLOT_CLAIMS);
}

function slotTtlForState(state) {
  return state === "completed" ? COMPLETED_SLOT_TTL_MS : PENDING_SLOT_TTL_MS;
}

function makeSlotClaim(input, state = "pending") {
  const now = Date.now();
  return {
    key: buildScheduleSlotKey(input),
    scope: input.scope || "zernio",
    scheduledDateTime: input.scheduledDateTime || null,
    profileName: input.profileName || null,
    accountId: input.accountId || null,
    imageUrl: input.imageUrl || null,
    sourceIntentHash: input.sourceIntentHash || null,
    state,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    expiresAt: now + slotTtlForState(state),
    result: input.result || null,
  };
}

export async function claimScheduleSlot(input = {}) {
  const key = buildScheduleSlotKey(input);
  if (activeSlotClaims.has(key)) {
    return {
      claimed: false,
      duplicatePrevented: true,
      key,
      state: "pending",
      reason: "same-slot-already-running",
    };
  }

  const state = await readZernioStateFresh();
  const slotClaims = cleanSlotClaims(state.slotClaims);
  const existingIndex = slotClaims.findIndex((claim) => claim.key === key || sameScheduleSlot(claim, input));
  const existing = existingIndex >= 0 ? slotClaims[existingIndex] : null;
  if (existing) {
    // Migrate pre-fix claims whose key also contained image/source hashes to
    // the canonical slot identity. Content can change on a rerun; the posting
    // slot itself must remain unique.
    if (existing.key !== key) {
      slotClaims[existingIndex] = { ...existing, key };
    }
    if (existing.state === "completed") {
      state.slotClaims = slotClaims;
      writeZernioState(state);
      await flushStateWrites({ throwOnError: process.env.NODE_ENV === "production" });
      return {
        claimed: false,
        duplicatePrevented: true,
        key,
        state: "completed",
        reason: "same-slot-already-completed",
        existing,
      };
    }

    // A pending claim can belong to another live Koyeb instance. Absence from
    // this process's in-memory set does not make it orphaned. The expiry is the
    // only safe automatic recovery boundary.
    state.slotClaims = slotClaims;
    writeZernioState(state);
    await flushStateWrites({ throwOnError: process.env.NODE_ENV === "production" });
    return {
      claimed: false,
      duplicatePrevented: true,
      key,
      state: "pending",
      reason: "same-slot-already-running",
      existing,
    };
  }

  const durable = await claimDurableLease({
    namespace: "zernio-schedule",
    key,
    pendingTtlMs: PENDING_SLOT_TTL_MS,
    completedTtlMs: COMPLETED_SLOT_TTL_MS,
    metadata: {
      scope: input.scope || "zernio",
      scheduledDateTime: input.scheduledDateTime || null,
      profileName: input.profileName || null,
      accountId: input.accountId || null,
    },
  });
  if (!durable.claimed) {
    return {
      claimed: false,
      duplicatePrevented: true,
      key,
      state: durable.state || "pending",
      reason: durable.state === "completed" ? "same-slot-already-completed" : "same-slot-already-running",
      existing: durable.existing || null,
      durableLease: null,
    };
  }

  const claim = makeSlotClaim(input, "pending");
  activeSlotClaims.add(key);
  state.slotClaims = [...slotClaims, claim].slice(-MAX_SLOT_CLAIMS);
  writeZernioState(state);
  try {
    await flushStateWrites({ throwOnError: process.env.NODE_ENV === "production" });
  } catch (error) {
    activeSlotClaims.delete(key);
    await releaseDurableLease(durable.lease, { reason: "zernio-state-write-failed" });
    throw error;
  }

  return {
    claimed: true,
    duplicatePrevented: false,
    key,
    state: "pending",
    claim,
    durableLease: durable.lease,
  };
}

export async function completeScheduleSlot(slotClaim, result = {}, { requireOwnedLease = false } = {}) {
  if (!slotClaim?.key) {
    if (requireOwnedLease) throw new Error("A durable slot claim is required before provider submission.");
    return;
  }
  if (requireOwnedLease && !slotClaim.durableLease) throw new Error("A durable slot lease is required before provider submission.");
  if (slotClaim.approvedPayload && !result.approvedPayload) {
    if (approvedSchedulePayloadHash(slotClaim.approvedPayload) !== slotClaim.approvedPayloadSha256) {
      throw new Error("Original approved checkpoint digest could not be verified.");
    }
    result = { ...result, approvedPayload: slotClaim.approvedPayload, approvedPayloadSha256: slotClaim.approvedPayloadSha256 };
  }
  if (slotClaim.durableLease) {
    const completed = await completeDurableLease(slotClaim.durableLease, result);
    if (requireOwnedLease && !completed?.updated) throw new Error("Could not durably checkpoint the approved provider payload.");
  }
  const now = Date.now();
  const state = await readZernioStateFresh();
  const slotClaims = cleanSlotClaims(state.slotClaims, now);
  const index = slotClaims.findIndex((claim) => claim.key === slotClaim.key);
  const existing = index >= 0 ? slotClaims[index] : { key: slotClaim.key };
  const completed = {
    ...existing,
    key: slotClaim.key,
    state: "completed",
    updatedAt: new Date(now).toISOString(),
    expiresAt: now + COMPLETED_SLOT_TTL_MS,
    result,
  };

  if (index >= 0) {
    slotClaims[index] = completed;
  } else {
    slotClaims.push(completed);
  }

  activeSlotClaims.delete(slotClaim.key);
  state.slotClaims = slotClaims.slice(-MAX_SLOT_CLAIMS);
  writeZernioState(state);
  await flushStateWrites({ throwOnError: process.env.NODE_ENV === "production" });
}

function hasOnlyKeys(value, allowed) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function publicMediaUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
      ![...url.searchParams.keys()].some((key) => /token|signature|password|cookie|secret|credential|auth|session|api[-_.]?key|access[-_.]?key|x-amz-|^sig$|^key$|^code$/i.test(key));
  } catch { return false; }
}

// The checkpoint is only the bounded provider JSON for approved public copy.
// No request headers, authorization, credentials, or model prompts are stored.
export function approvedSchedulePayloadHash(payload) {
  if (!hasOnlyKeys(payload, ["title", "content", "scheduledFor", "timezone", "platforms", "mediaItems"]) ||
      typeof payload.content !== "string" || !payload.content.trim() || payload.content.length > 4000 ||
      (payload.title !== undefined && (typeof payload.title !== "string" || payload.title.length > 200)) ||
      typeof payload.scheduledFor !== "string" || payload.scheduledFor.length > 50 ||
      typeof payload.timezone !== "string" || payload.timezone.length > 80 ||
      !Array.isArray(payload.platforms) || !payload.platforms.length || payload.platforms.length > 100 ||
      !payload.platforms.every((row) => hasOnlyKeys(row, ["platform", "accountId", "customContent", "platformSpecificData"]) &&
        typeof row.platform === "string" && /^[a-z0-9-]{1,32}$/i.test(row.platform) &&
        typeof row.accountId === "string" && row.accountId.length > 0 && row.accountId.length <= 256 &&
        (row.customContent === undefined || (typeof row.customContent === "string" && row.customContent.length <= 4000)) &&
        (row.platformSpecificData === undefined || (hasOnlyKeys(row.platformSpecificData, ["isAiGenerated"]) &&
          typeof row.platformSpecificData.isAiGenerated === "boolean"))) ||
      (payload.mediaItems !== undefined && (!Array.isArray(payload.mediaItems) || payload.mediaItems.length !== 1 ||
        !payload.mediaItems.every((item) => hasOnlyKeys(item, ["type", "url"]) && item.type === "image" && publicMediaUrl(item.url))))) {
    throw new Error("Approved public provider payload does not match the bounded submission contract.");
  }
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json) > 64 * 1024) throw new Error("Approved provider payload exceeds checkpoint size limit.");
  return createHash("sha256").update(json).digest("hex");
}

export function approvedSchedulePayloadMatches(payload, digest) {
  try { return typeof digest === "string" && approvedSchedulePayloadHash(payload) === digest; } catch { return false; }
}

// This deliberately closes the ordinary create path before the provider POST.
// A restart may read and reconcile only this exact approved public artifact.
export async function checkpointApprovedScheduleSubmission(slotClaim, approvedPayload, expectedScheduledDateTime) {
  const approvedPayloadSha256 = approvedSchedulePayloadHash(approvedPayload);
  const snapshot = structuredClone(approvedPayload);
  await completeScheduleSlot(slotClaim, {
    reconciliationRequired: true,
    submissionPending: true,
    approvedPayload: snapshot,
    approvedPayloadSha256,
    expectedTargets: snapshot.platforms,
    scheduleVerification: { accepted: false, expectedScheduledDateTime },
  }, { requireOwnedLease: true });
  slotClaim.approvedPayload = snapshot;
  slotClaim.approvedPayloadSha256 = approvedPayloadSha256;
  slotClaim.retainProviderHandoff = true;
}

export async function releaseScheduleSlot(slotClaim) {
  if (!slotClaim?.claimed || !slotClaim.key || slotClaim.retainProviderHandoff) return;
  if (slotClaim.durableLease) {
    await releaseDurableLease(slotClaim.durableLease, { reason: "zernio-schedule-not-confirmed" });
  }
  activeSlotClaims.delete(slotClaim.key);

  const state = await readZernioStateFresh();
  const slotClaims = cleanSlotClaims(state.slotClaims).filter((claim) => {
    if (claim.key !== slotClaim.key) return true;
    return claim.state === "completed";
  });
  state.slotClaims = slotClaims;
  writeZernioState(state);
  await flushStateWrites({ throwOnError: process.env.NODE_ENV === "production" });
}

export async function clearScheduleSlotClaim(slotClaim) {
  if (!slotClaim?.key) return;
  if (slotClaim.durableLease) {
    await releaseDurableLease(slotClaim.durableLease, { reason: "zernio-schedule-claim-cleared" });
  }
  activeSlotClaims.delete(slotClaim.key);
  const state = await readZernioStateFresh();
  state.slotClaims = cleanSlotClaims(state.slotClaims).filter((claim) => claim.key !== slotClaim.key);
  writeZernioState(state);
  await flushStateWrites({ throwOnError: process.env.NODE_ENV === "production" });
}

export async function resetScheduleSlotClaim(input = {}) {
  const key = buildScheduleSlotKey(input);
  const state = await readZernioStateFresh();
  const slotClaims = cleanSlotClaims(state.slotClaims).filter((claim) => claim.key !== key && !sameScheduleSlot(claim, input));
  const existing = cleanSlotClaims(state.slotClaims).find((claim) => claim.key === key || sameScheduleSlot(claim, input));
  if (existing?.result?.reconciliationRequired) {
    return { claimed: false, duplicatePrevented: true, key, state: "completed", reason: "same-slot-already-completed", existing };
  }
  if (existing?.state === "pending") {
    return {
      claimed: false,
      duplicatePrevented: true,
      key,
      state: "pending",
      reason: "same-slot-already-running",
      existing,
    };
  }

  const durable = await claimDurableLease({
    namespace: "zernio-schedule",
    key,
    pendingTtlMs: PENDING_SLOT_TTL_MS,
    completedTtlMs: COMPLETED_SLOT_TTL_MS,
    force: true,
    metadata: {
      scope: input.scope || "zernio",
      scheduledDateTime: input.scheduledDateTime || null,
      profileName: input.profileName || null,
      accountId: input.accountId || null,
    },
  });
  if (!durable.claimed) {
    return {
      claimed: false,
      duplicatePrevented: true,
      key,
      state: durable.state || "pending",
      reason: durable.state === "completed" ? "same-slot-already-completed" : "same-slot-already-running",
      existing: durable.existing || null,
    };
  }
  const claim = makeSlotClaim(input, "pending");

  activeSlotClaims.add(key);
  state.slotClaims = [...slotClaims, claim].slice(-MAX_SLOT_CLAIMS);
  writeZernioState(state);
  await flushStateWrites({ throwOnError: process.env.NODE_ENV === "production" });

  return {
    claimed: true,
    duplicatePrevented: false,
    key,
    state: "pending",
    claim,
    durableLease: durable.lease,
    repairedStaleCompletedSlot: true,
  };
}

export async function forgetScheduleSlot(slotClaimOrKey) {
  const key = typeof slotClaimOrKey === "string" ? slotClaimOrKey : slotClaimOrKey?.key;
  if (!key) return false;

  if (typeof slotClaimOrKey === "object" && slotClaimOrKey?.durableLease) {
    await releaseDurableLease(slotClaimOrKey.durableLease, { reason: "zernio-schedule-forgotten" });
  }
  activeSlotClaims.delete(key);
  const state = await readZernioStateFresh();
  state.slotClaims = cleanSlotClaims(state.slotClaims).filter((claim) => claim.key !== key);
  writeZernioState(state);
  await flushStateWrites({ throwOnError: process.env.NODE_ENV === "production" });
  return true;
}

export function getLaneHistory(laneKey) {
  const state = readZernioState();
  const lane = state.lanes?.[laneKey] || {};
  return {
    topics: trimHistory(lane.topics),
    scheduled: trimHistory(lane.scheduled),
  };
}

export function recordLaneSchedule(laneKey, entry) {
  const state = readZernioState();
  const lane = state.lanes?.[laneKey] || { topics: [], scheduled: [] };
  const topics = trimHistory([...ensureArray(lane.topics), entry?.topic].filter(Boolean));
  const scheduled = trimHistory([
    ...ensureArray(lane.scheduled).filter((item) => item?.scheduledDateTime !== entry?.scheduledDateTime),
    {
      scheduledDateTime: entry?.scheduledDateTime,
      topic: entry?.topic || null,
      title: entry?.title || null,
      imageUrl: entry?.imageUrl || null,
      imageStatus: entry?.imageStatus || null,
      imageFallbackReason: entry?.imageFallbackReason || null,
      recordedAt: new Date().toISOString(),
    },
  ]);

  state.lanes[laneKey] = { topics, scheduled };
  if (entry?.topic || entry?.title) {
    state.weeklyLedger = trimHistory([
      ...ensureArray(state.weeklyLedger),
      {
        lane: laneKey,
        topic: entry?.topic || null,
        format: entry?.format || null,
        title: entry?.title || null,
        scheduledDateTime: entry?.scheduledDateTime || null,
        recordedAt: new Date().toISOString(),
      },
    ]).slice(-MAX_LEDGER);
  }
  writeZernioState(state);
  return state.lanes[laneKey];
}

export function getQuizHistory() {
  const state = readZernioState();
  return {
    topics: trimHistory(state.quiz?.topics),
    scheduled: trimHistory(state.quiz?.scheduled),
    nextFormatIndex: Number.isInteger(state.quiz?.nextFormatIndex) ? state.quiz.nextFormatIndex : 0,
  };
}

export function recordQuizSchedule(entry) {
  const state = readZernioState();
  state.quiz = {
    topics: trimHistory([...ensureArray(state.quiz?.topics), entry?.topic].filter(Boolean)),
    scheduled: trimHistory([
      ...ensureArray(state.quiz?.scheduled).filter((item) => item?.questionDateTime !== entry?.questionDateTime),
      {
        questionDateTime: entry?.questionDateTime,
        answerDateTime: entry?.answerDateTime,
        topic: entry?.topic || null,
        questionTitle: entry?.questionTitle || null,
        answerTitle: entry?.answerTitle || null,
        question: entry?.question || null,
        options: Array.isArray(entry?.options) ? entry.options.slice(0, 4) : [],
        correctAnswer: entry?.correctAnswer && typeof entry.correctAnswer === "object" ? entry.correctAnswer : null,
        recordedAt: new Date().toISOString(),
      },
    ]),
    nextFormatIndex: (Number.isInteger(state.quiz?.nextFormatIndex) ? state.quiz.nextFormatIndex : 0) + 1,
  };

  if (entry?.topic || entry?.questionTitle || entry?.answerTitle) {
    state.weeklyLedger = trimHistory([
      ...ensureArray(state.weeklyLedger),
      {
        lane: "quiz",
        topic: entry?.topic || null,
        title: entry?.questionTitle || entry?.answerTitle || null,
        scheduledDateTime: entry?.questionDateTime || null,
        recordedAt: new Date().toISOString(),
      },
    ]).slice(-MAX_LEDGER);
  }

  writeZernioState(state);
  return state.quiz;
}


function normaliseIdentity(value = "") {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function socialSourceKey({ title = "", link = "" } = {}) {
  const normalisedLink = String(link || "").trim().replace(/\/$/, "").toLowerCase();
  return normalisedLink || normaliseIdentity(title).slice(0, 180);
}

export function getWeeklyTopicLedger() {
  const state = readZernioState();
  const entries = ensureArray(state.weeklyLedger).slice(-MAX_LEDGER);
  return {
    topics: entries.map((entry) => [entry.lane, entry.topic || entry.title].filter(Boolean).join(": ")).filter(Boolean).slice(-12),
    entries,
  };
}

export function isRecentSpotlightPerson(person) {
  const key = normaliseIdentity(person);
  if (!key) return false;
  const state = readZernioState();
  return ensureArray(state.spotlightPeople).slice(-12).some((entry) => normaliseIdentity(entry?.person) === key);
}

export function getRecentSpotlightPeople() {
  return ensureArray(readZernioState().spotlightPeople)
    .slice(-12)
    .map((entry) => String(entry?.person || "").trim())
    .filter(Boolean);
}

export function recordSpotlightPerson(person, context = {}) {
  const cleaned = String(person || "").trim();
  if (!cleaned) return readZernioState().spotlightPeople || [];
  const state = readZernioState();
  const key = normaliseIdentity(cleaned);
  state.spotlightPeople = [
    ...ensureArray(state.spotlightPeople).filter((entry) => normaliseIdentity(entry?.person) !== key),
    {
      person: cleaned,
      topic: context.topic || null,
      title: context.title || null,
      scheduledDateTime: context.scheduledDateTime || null,
      recordedAt: new Date().toISOString(),
    },
  ].slice(-MAX_SPOTLIGHT_PEOPLE);
  writeZernioState(state);
  return state.spotlightPeople;
}

export function hasRecentSocialSource(source = {}) {
  const key = socialSourceKey(source);
  if (!key) return false;
  const state = readZernioState();
  return ensureArray(state.usedSocialSources).some((entry) => entry?.key === key);
}

export function recordUsedSocialSource(source = {}) {
  const key = socialSourceKey(source);
  if (!key) return readZernioState().usedSocialSources || [];
  const state = readZernioState();
  state.usedSocialSources = [
    ...ensureArray(state.usedSocialSources).filter((entry) => entry?.key !== key),
    {
      key,
      lane: source.lane || null,
      title: source.title || null,
      link: source.link || null,
      pubDate: source.pubDate || null,
      scheduledDateTime: source.scheduledDateTime || null,
      recordedAt: new Date().toISOString(),
    },
  ].slice(-MAX_SOURCE_HISTORY);
  writeZernioState(state);
  return state.usedSocialSources;
}
