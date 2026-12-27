// Daily backup and housekeeping can start on the same runtime tick. D1
// exports temporarily block queries, so serialize their ordinary worker
// bodies on the shared runtime context. This is process-local coordination,
// not a replacement for durable window claims or provider retry handling.
const tails = new WeakMap();

function resolveTimeoutMs(options) {
  if (typeof options === "number") return options;
  if (options && typeof options === "object") return options.timeoutMs;
  return undefined;
}

export async function withMaintenanceTurn(context, run, options) {
  const timeoutMs = resolveTimeoutMs(options);
  const previous = tails.get(context);
  let release;
  const turn = new Promise((resolve) => { release = resolve; });
  tails.set(context, turn);
  let timeoutId;
  try {
    if (previous) await previous;
    if (timeoutMs && timeoutMs > 0) {
      return await Promise.race([
        Promise.resolve().then(run),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error(`maintenance turn timed out after ${timeoutMs}ms`)), timeoutMs);
          timeoutId.unref?.();
        })
      ]);
    }
    return await run();
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    release();
    if (tails.get(context) === turn) tails.delete(context);
  }
}