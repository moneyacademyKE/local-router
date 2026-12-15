/** Bound waits even when a DB binding, mock, or response body doesn't honor AbortSignal. */
export async function untilAborted(signal, start) {
  if (!signal) return start();
  signal.throwIfAborted();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    // Defer invocation so a synchronous throw or abort also has a race handler.
    return await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start();
    })]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function withinDeadline(ms, signal, start) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  const timer = setTimeout(() => controller.abort(new DOMException("Operation timed out", "TimeoutError")), ms);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await untilAborted(controller.signal, () => start(controller.signal));
  } catch (error) {
    // If one part of a deadline-bound group fails, cancel its sibling work too.
    controller.abort(error);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
