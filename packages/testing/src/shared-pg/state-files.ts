import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat as statPath,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NATIVE_PG_URL, PORT, adminConnection } from "./server";

export const STATE_DIR = join(
  tmpdir(),
  NATIVE_PG_URL
    ? `opengeni-native-test-pg-${Bun.hash(`${adminConnection.hostname}:${adminConnection.port || "5432"}`).toString(16)}`
    : `opengeni-shared-pg-${PORT}`,
);

const LOCK_DIR = join(STATE_DIR, "lock");

const LOCK_OWNER_FILE = join(LOCK_DIR, "owner.json");

const CONTAINER_STATE_FILE = join(STATE_DIR, "container.json");

export const REAPER_MARKER_FILE = join(STATE_DIR, "reaper.json");

export const REAPER_OBSERVATIONS_FILE = join(STATE_DIR, "reaper-observations.json");

const REAPER_LOG_FILE = join(STATE_DIR, "reaper.log");

/**
 * How long a test process's last release lets its cleanup pass keep working
 * before asking it to stop. Leftovers from a crashed run are usually gone well
 * within it; a large backlog continues in the following runs instead of
 * holding up this one's teardown.
 */
export const REAPER_RELEASE_GRACE_MS = 2_000;

export const TEMPLATE_STAMP_REFRESH_MS = 60 * 60_000;

type LockOwner = {
  pid: number;
  token: string;
};

export type ContainerHandle = {
  generation: string;
  token: string;
  native?: true;
};

type ContainerState = {
  generation: string;
  holders: Record<string, { pid: number }>;
};

async function readLockOwner(): Promise<LockOwner | null> {
  try {
    const parsed = JSON.parse(await readFile(LOCK_OWNER_FILE, "utf8")) as Partial<LockOwner>;
    return typeof parsed.pid === "number" &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string"
      ? { pid: parsed.pid, token: parsed.token }
      : null;
  } catch {
    return null;
  }
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Cooperative cross-process lock via atomic mkdir.
 *
 * A migration-template build can legitimately take minutes on a loaded CI host.
 * Lock age therefore cannot prove abandonment: only a missing/dead owner may be
 * reclaimed. The token also prevents an old holder from deleting a successor's
 * lock during cleanup.
 */
export async function withLock<T>(fn: () => Promise<T>, timeoutMs = 600_000): Promise<T> {
  await mkdir(STATE_DIR, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomUUID();
  for (;;) {
    let acquired = false;
    try {
      await mkdir(LOCK_DIR); // atomic: fails if another holder exists
      acquired = true;
    } catch {
      // Reclaim only a lock whose owner is provably gone. A holder can remain
      // healthy past any wall-clock threshold while it builds the template.
      try {
        const stat = await import("node:fs/promises").then((m) => m.stat(LOCK_DIR));
        const owner = await readLockOwner();
        const ownerGone = owner ? !processIsAlive(owner.pid) : Date.now() - stat.mtimeMs > 30_000;
        if (ownerGone) {
          await rm(LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
        // lock vanished between checks — retry the mkdir
      }
    }
    if (acquired) {
      try {
        await writeFile(LOCK_OWNER_FILE, JSON.stringify({ pid: process.pid, token }), "utf8");
      } catch (error) {
        await rm(LOCK_DIR, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      break;
    }
    if (Date.now() > deadline) {
      throw new Error("shared-pg: timed out acquiring the container lock");
    }
    await Bun.sleep(50 + Math.random() * 100);
  }
  try {
    return await fn();
  } finally {
    const owner = await readLockOwner();
    if (owner?.token === token) {
      await rm(LOCK_DIR, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export async function readContainerState(): Promise<ContainerState | null> {
  let source: string;
  try {
    source = await readFile(CONTAINER_STATE_FILE, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  let parsed: Partial<ContainerState>;
  try {
    parsed = JSON.parse(source) as Partial<ContainerState>;
  } catch (error) {
    throw new Error("shared-pg: container holder state is malformed", { cause: error });
  }
  if (
    typeof parsed.generation !== "string" ||
    !/^[a-f0-9]{64}$/u.test(parsed.generation) ||
    !parsed.holders ||
    typeof parsed.holders !== "object" ||
    Array.isArray(parsed.holders)
  ) {
    throw new Error("shared-pg: container holder state has an invalid shape");
  }
  const holders: ContainerState["holders"] = {};
  for (const [token, holder] of Object.entries(parsed.holders)) {
    if (
      !/^[0-9a-f-]{36}$/iu.test(token) ||
      !holder ||
      typeof holder !== "object" ||
      typeof (holder as { pid?: unknown }).pid !== "number" ||
      !Number.isSafeInteger((holder as { pid: number }).pid) ||
      (holder as { pid: number }).pid <= 0
    ) {
      throw new Error("shared-pg: container holder state has an invalid holder");
    }
    holders[token] = { pid: (holder as { pid: number }).pid };
  }
  return { generation: parsed.generation, holders };
}

export async function writeContainerState(state: ContainerState): Promise<void> {
  const temporaryPath = join(STATE_DIR, `.container-${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(state)}\n`, "utf8");
    await rename(temporaryPath, CONTAINER_STATE_FILE);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

export function reaperNote(note: string): Promise<void> {
  return (async () => {
    await mkdir(STATE_DIR, { recursive: true });
    const size = await statPath(REAPER_LOG_FILE).then(
      (info) => info.size,
      () => 0,
    );
    if (size > 256 * 1024) await rm(REAPER_LOG_FILE, { force: true });
    await appendFile(
      REAPER_LOG_FILE,
      `${new Date().toISOString()} pid=${process.pid} ${note.split("\n")[0]}\n`,
    );
  })().catch(() => undefined);
}
