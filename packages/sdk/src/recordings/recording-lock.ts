// --- Capture locks --------------------------------------------------------------

const LOCK_PREFIX = "opengeni-recording:";

type LockManagerLike = {
  request(name: string, callback: () => Promise<void>): Promise<void>;
  query(): Promise<{ held?: Array<{ name?: string }> }>;
};

function lockManager(): LockManagerLike | null {
  const locks = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
  return locks && typeof locks.request === "function" ? locks : null;
}

export async function recordingLockHeld(recordingId: string): Promise<boolean> {
  const locks = lockManager();
  if (!locks) return false;
  const state = await locks.query();
  return (state.held ?? []).some((lock) => lock.name === `${LOCK_PREFIX}${recordingId}`);
}

/** Hold the recording's capture lock (across tabs) until release() is called. */
export function holdRecordingLock(recordingId: string): { release: () => void } {
  const locks = lockManager();
  let release = () => {};
  if (locks) {
    const held = new Promise<void>((done) => {
      release = done;
    });
    void locks.request(`${LOCK_PREFIX}${recordingId}`, () => held).catch(() => undefined);
  }
  return { release: () => release() };
}
