import type { EditableArtifactLiveConnection, EditableArtifactSyncScheduler } from "../types";

export function waitForConnectionClose(
  connection: EditableArtifactLiveConnection,
  signal: AbortSignal,
): Promise<Awaited<EditableArtifactLiveConnection["closed"]>> {
  if (signal.aborted) return Promise.resolve({ reason: "closed" });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value: Awaited<EditableArtifactLiveConnection["closed"]>): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(error);
    };
    const onAbort = (): void => finish({ reason: "closed" });
    signal.addEventListener("abort", onAbort, { once: true });
    void connection.closed.then(finish, fail);
  });
}

export const defaultScheduler: EditableArtifactSyncScheduler = {
  now: () => Date.now(),
  sleep: async (delayMs, signal) => {
    if (signal.aborted || delayMs <= 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, delayMs);
      const onAbort = () => done();
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve();
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  },
};
