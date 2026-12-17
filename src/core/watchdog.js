// Stops a streaming request that goes quiet. The SDK's own timeout is 10
// minutes, which looks like a frozen panel; a stalled stream should fail fast.
export const STALL_MS = 90_000;
// Backstop passed to the SDK per request: total time limit and retries.
export const REQUEST_OPTIONS = { timeout: 180_000, maxRetries: 1 };

export class StreamStalledError extends Error {
  constructor(ms) {
    super(`No data from the Anthropic API for ${Math.round(ms / 1000)} s, so the request was stopped. Try again.`);
    this.name = "StreamStalledError";
  }
}

/**
 * Returns { signal, kick, done, stalled } where signal aborts if the caller's
 * signal aborts or if kick() is not called for `ms` milliseconds.
 */
export function idleWatchdog(userSignal, ms = STALL_MS) {
  const ac = new AbortController();
  let timer;
  let stalled = false;
  const onUser = () => ac.abort(userSignal.reason);
  if (userSignal?.aborted) ac.abort(userSignal.reason);
  userSignal?.addEventListener("abort", onUser);
  const kick = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      ac.abort();
    }, ms);
  };
  kick();
  return {
    signal: ac.signal,
    kick,
    done() {
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onUser);
    },
    get stalled() {
      return stalled;
    },
  };
}
