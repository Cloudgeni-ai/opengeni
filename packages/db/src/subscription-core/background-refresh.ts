import { nestedPostgresSqlState } from "../persistence-errors";
import { ConnectionRefreshNotAttemptedError } from "../refresh-lease";

const running = new Set<Promise<void>>();

/**
 * Refresh a token that still works while the request that found it stale goes
 * on with it. Nobody awaits the refresh, so a failure is only logged (the next
 * use tries again) and `settleSubscriptionRefreshes` lets a shutdown wait.
 */
export function refreshInBackground(connectionId: string, refresh: () => Promise<void>): void {
  const task = Promise.resolve()
    .then(refresh)
    .catch((error: unknown) => {
      // Another request refreshes, or an attempt just failed and was logged.
      if (error instanceof ConnectionRefreshNotAttemptedError) return;
      // No message: a database error would quote the credential it wrote.
      console.warn("[subscription-refresh] a background token refresh failed", {
        connectionId,
        error: error instanceof Error ? error.name : typeof error,
        code: nestedPostgresSqlState(error),
      });
    })
    .finally(() => running.delete(task));
  running.add(task);
}

/**
 * Wait for the background refreshes of this process, at most `timeoutMs`. A
 * shutdown calls it before the database closes: a refresh cut off after the
 * provider answered would lose the connection's only new token.
 */
export async function settleSubscriptionRefreshes(timeoutMs?: number): Promise<void> {
  const settled = (async () => {
    while (running.size > 0) await Promise.all(running);
  })();
  if (timeoutMs === undefined) return await settled;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    settled,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    }),
  ]);
  clearTimeout(timer);
}
