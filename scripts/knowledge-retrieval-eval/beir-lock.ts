/**
 * An exclusive lock for one process at a time, on a SQLite file. SQLite takes
 * the lock through the operating system, so it is released when its process
 * ends, also when the process is killed: there is no stale lock to clear.
 */
import { Database } from "bun:sqlite";

export type HeldLock = { release: () => void };

/**
 * Takes the lock on `path` (created when missing), or throws `busy` at once
 * when another open holds it, in this process or another.
 */
export function exclusiveLock(path: string, busy: string): HeldLock {
  const lock = new Database(path, { create: true });
  try {
    lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY")
      throw new Error(busy, { cause: error });
    throw error;
  }
  let held = true;
  return {
    release: () => {
      if (!held) return;
      held = false;
      lock.close();
    },
  };
}
