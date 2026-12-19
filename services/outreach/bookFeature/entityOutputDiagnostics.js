// Fixed, content-free diagnostics may be retained on the occurrence for support.
export const MAX_CANDIDATES_PER_REQUEST = 12;
export const MAX_CANDIDATES_PER_MANUSCRIPT = 120;
export const BOOK_FEATURE_OUTPUT_INVALID = "BOOK_FEATURE_ENTITY_OUTPUT_INVALID";
const BATCH_ONLY = new Set(["invalid_json", "candidate_count", "omitted_candidate", "validation_error"]);

const OUTPUT_REJECTIONS = Object.freeze({
  invalid_json: "Book Feature entity analysis was not valid JSON.",
  candidate_count: "Book Feature entity analysis did not classify every candidate exactly once.",
  invalid_row: "Book Feature entity analysis returned an invalid or ungrounded classification.",
  unknown_candidate_id: "Book Feature entity analysis returned an invalid or ungrounded classification.",
  duplicate_candidate_id: "Book Feature entity analysis returned an invalid or ungrounded classification.",
  invalid_entity_type: "Book Feature entity analysis returned an invalid or ungrounded classification.",
  invalid_sentiment: "Book Feature entity analysis returned an invalid or ungrounded classification.",
  invalid_mention_type: "Book Feature entity analysis returned an invalid or ungrounded classification.",
  invalid_confidence: "Book Feature entity analysis returned an invalid or ungrounded classification.",
  invalid_rationale: "Book Feature entity analysis returned an invalid or ungrounded classification.",
  omitted_candidate: "Book Feature entity analysis omitted one or more candidates.",
  validation_error: "Book Feature entity analysis could not validate its output.",
});

export function invalidOutput(reason, batchOrdinal, rowOrdinal = null) {
  // Job persistence retains error.message. Use only code-owned strings and
  // array ordinals, never raw provider output, manuscript data, or parse errors.
  const location = rowOrdinal === null ? `batch=${batchOrdinal}` : `batch=${batchOrdinal}, row=${rowOrdinal}`;
  return Object.assign(new Error(`${OUTPUT_REJECTIONS[reason]} [reason=${reason}, ${location}]`), {
    code: BOOK_FEATURE_OUTPUT_INVALID,
    reason,
    batchOrdinal,
    rowOrdinal,
  });
}

export function sanitiseBookFeatureOutputDiagnostic(value) {
  const { reason, batchOrdinal, rowOrdinal } = value ?? {};
  const maxBatch = Math.ceil(MAX_CANDIDATES_PER_MANUSCRIPT / MAX_CANDIDATES_PER_REQUEST);
  if (typeof reason !== "string" || !Object.hasOwn(OUTPUT_REJECTIONS, reason) || !Number.isSafeInteger(batchOrdinal) ||
      batchOrdinal < 1 || batchOrdinal > maxBatch) return null;
  if (BATCH_ONLY.has(reason) ? rowOrdinal !== null : !Number.isSafeInteger(rowOrdinal) ||
      rowOrdinal < 1 || rowOrdinal > MAX_CANDIDATES_PER_REQUEST) return null;
  return { reason, batchOrdinal, rowOrdinal };
}
