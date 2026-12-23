/**
 * Runs one piece of work at a time, taking the keys in turn, so someone who
 * queues a lot waits behind their own work rather than holding up everyone
 * else. A failure hands the turn on as a result does.
 */
export function createFairQueue() {
  // Keys in the order of their next turn, each with its waiting work.
  const waiting = new Map<string, (() => void)[]>();
  /** The key whose turn it is; null when nothing runs. */
  let current: string | null = null;

  const next = () => {
    const keys = [...waiting.keys()];
    // Not the same key again while another waits.
    const key = keys.find((candidate) => candidate !== current) ?? keys[0] ?? null;
    current = key;
    if (key === null) return;
    const starts = waiting.get(key)!;
    const start = starts.shift()!;
    waiting.delete(key);
    if (starts.length > 0) waiting.set(key, starts);
    start();
  };

  return async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    if (current === null) current = key;
    else {
      await new Promise<void>((start) => {
        const starts = waiting.get(key);
        if (starts) starts.push(start);
        else waiting.set(key, [start]);
      });
    }
    try {
      return await work();
    } finally {
      next();
    }
  };
}
