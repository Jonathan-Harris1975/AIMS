// Public endpoint limits, not estimates from input length or assumptions about
// provider prompt templates, native tokenization, or hidden reasoning tokens.
export const MAX_PAID_PROMPT_TOKENS = 131072;
export const MAX_PAID_COMPLETION_TOKENS = 117964;
export const MAX_PROMPT_NANOS = 180;
export const MAX_COMPLETION_NANOS = 700;
export const RESERVATION_NANOS = MAX_PAID_PROMPT_TOKENS * MAX_PROMPT_NANOS
  + MAX_PAID_COMPLETION_TOKENS * MAX_COMPLETION_NANOS;
export const CAP_NANOS = 1_000_000_000;
