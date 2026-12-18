import { setTimeout } from "node:timers/promises";

/** Space usage request starts even when multiple accounts are refreshed together. */
export function paceClaudeRequests(
  api: typeof fetch,
  now = () => performance.now(),
  wait = (ms: number) => setTimeout(ms),
): typeof fetch {
  let queued = Promise.resolve();
  let nextStart = 0;
  return async (input, init) => {
    const start = queued.then(async () => {
      for (let remaining = nextStart - now(); remaining > 0; remaining = nextStart - now()) {
        await wait(remaining);
      }
      init?.signal?.throwIfAborted();
      nextStart = now() + 2_000;
      return undefined;
    });
    queued = start.catch(() => undefined);
    await start;
    return api(input, init);
  };
}
