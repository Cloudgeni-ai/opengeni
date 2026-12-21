import { closeSync, constants, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Foreground input belongs to the whole desktop, not to one session: the
 * window in front, the keyboard focus and the pointer are one per OS login.
 * Bringing a window forward, sending it input and giving the foreground back
 * are separate steps, so two sessions doing them at once can take the
 * window from under each other. Every session that sends foreground input to
 * a desktop therefore holds its lease from the first of those steps to the
 * last.
 *
 * A connected machine runs one controller process per workspace, so sessions
 * of different workspaces drive one desktop from different processes. The
 * lease is taken in this process first, in the order asked for, and then
 * from the operating system, which other processes on the same desktop also
 * ask and which frees it when its holder exits. Reads and background input
 * never take it, and an isolated virtual desktop has none.
 */
export type DesktopInputLease = {
  /** Waits for the desktop and returns its release. */
  acquire(): Promise<() => void>;
};

/** The machine-wide half of a lease: a lock other processes on the same
 * desktop also take, which the operating system frees when its holder exits. */
export type DesktopInputLock = {
  /** Takes the lock if it is free, without waiting. */
  tryAcquire(): boolean;
  release(): void;
};

const POLL_MIN_MS = 5;
const POLL_MAX_MS = 50;

export function desktopInputLease(
  lock: DesktopInputLock | null | Promise<DesktopInputLock | null>,
): DesktopInputLease {
  let tail: Promise<void> = Promise.resolve();
  return {
    acquire: async () => {
      let leave!: () => void;
      const turn = new Promise<void>((resolve) => {
        leave = resolve;
      });
      const previous = tail;
      tail = previous.then(() => turn);
      await previous;
      let held: DesktopInputLock | null = null;
      try {
        held = await lock;
        if (held) {
          let wait = POLL_MIN_MS;
          while (!held.tryAcquire()) {
            await Bun.sleep(wait);
            wait = Math.min(wait * 2, POLL_MAX_MS);
          }
        }
      } catch (error) {
        leave();
        throw error;
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          held?.release();
        } finally {
          leave();
        }
      };
    },
  };
}

let physical: DesktopInputLease | null = null;

/** The lease of the desktop this process runs on, shared by all its sessions. */
export function physicalDesktopInputLease(): DesktopInputLease {
  physical ??= desktopInputLease(osDesktopInputLock());
  return physical;
}

/** The operating system's lock for this login's desktop. Without one (an
 * unexpected platform or a failed load), sessions of this process still wait
 * for each other. */
export async function osDesktopInputLock(): Promise<DesktopInputLock | null> {
  try {
    if (process.platform === "win32") return await windowsDesktopInputLock();
    if (process.platform === "darwin" || process.platform === "linux")
      return await posixDesktopInputLock(
        join(tmpdir(), `opengeni-desktop-input-${process.getuid?.() ?? "user"}.lock`),
      );
  } catch {
    // Fall back to this process's own order.
  }
  return null;
}

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

/** An exclusive flock on a file private to this user. macOS gives each user
 * a temporary directory of their own; the user id in the name keeps users
 * apart where it is shared. */
export async function posixDesktopInputLock(path: string): Promise<DesktopInputLock> {
  const { dlopen, FFIType } = await import("bun:ffi");
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  let fd: number | null = null;
  return {
    tryAcquire: () => {
      fd ??= openSync(
        path,
        constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      return libc.symbols.flock(fd, LOCK_EX | LOCK_NB) === 0;
    },
    release: () => {
      if (fd === null) return;
      libc.symbols.flock(fd, LOCK_UN);
      closeSync(fd);
      fd = null;
    },
  };
}

const WAIT_OBJECT_0 = 0;
const WAIT_ABANDONED = 0x80;

/** A named mutex in this logon session's namespace, which is its desktop. A
 * mutex whose holder exited is handed to the next waiter as abandoned. */
async function windowsDesktopInputLock(): Promise<DesktopInputLock> {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const kernel32 = dlopen("kernel32.dll", {
    CreateMutexW: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.u64 },
    WaitForSingleObject: { args: [FFIType.u64, FFIType.u32], returns: FFIType.u32 },
    ReleaseMutex: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  const name = Buffer.from("Local\\OpengeniDesktopInput\0", "utf16le");
  const mutex = kernel32.symbols.CreateMutexW(null, 0, ptr(name));
  if (!mutex) throw new Error("desktop input mutex is unavailable");
  return {
    tryAcquire: () => {
      const result = kernel32.symbols.WaitForSingleObject(mutex, 0);
      return result === WAIT_OBJECT_0 || result === WAIT_ABANDONED;
    },
    release: () => {
      kernel32.symbols.ReleaseMutex(mutex);
    },
  };
}
