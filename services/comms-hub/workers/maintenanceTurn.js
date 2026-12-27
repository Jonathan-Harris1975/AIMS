import { CommsHubError } from "../errors.js";

// Ordinary backup and housekeeping can start on the same runtime tick. D1
// exports temporarily block queries. Coordinate only these worker bodies;
// durable window claims and provider retry policies remain independent.
const states = new WeakMap();
const DEFAULT_WAIT_TIMEOUT_MS = 15 * 60 * 1000;

async function acquire(context, waitTimeoutMs) {
  const current = states.get(context);
  if (!current) {
    const state = { waiters: [] };
    states.set(context, state);
    return state;
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, timer: null };
    current.waiters.push(waiter);
    waiter.timer = setTimeout(() => {
      const index = current.waiters.indexOf(waiter);
      if (index < 0) return;
      current.waiters.splice(index, 1);
      reject(new CommsHubError(503, "maintenance_turn_wait_timeout",
        "Another maintenance worker did not settle within the wait budget.", {
          retryable: true, failureClass: "temporary",
        }));
    }, waitTimeoutMs);
  });
}

function release(context, state) {
  const next = state.waiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve(state);
  } else {
    states.delete(context);
  }
}

export async function withMaintenanceTurn(context, run, { waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS } = {}) {
  const state = await acquire(context, waitTimeoutMs);
  try {
    // Never release ownership on a timer while an export could still be
    // running: a Promise.race would not cancel the provider operation.
    // Existing provider request and export polling limits bound ordinary
    // work. A pathological stall fails each waiter visibly, not silently.
    return await run();
  } finally {
    release(context, state);
  }
}
