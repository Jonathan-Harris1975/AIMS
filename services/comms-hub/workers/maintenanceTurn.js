// Daily backup and housekeeping can start on the same runtime tick. D1
// exports temporarily block queries, so serialize their ordinary worker
// bodies on the shared runtime context. This is process-local coordination,
// not a replacement for durable window claims or provider retry handling.
const tails = new WeakMap();

export async function withMaintenanceTurn(context, run) {
  const previous = tails.get(context);
  let release;
  const turn = new Promise((resolve) => { release = resolve; });
  tails.set(context, turn);
  try {
    if (previous) await previous;
    return await run();
  } finally {
    release();
    if (tails.get(context) === turn) tails.delete(context);
  }
}
