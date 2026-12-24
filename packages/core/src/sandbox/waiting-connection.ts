import { type Database, getLiveConnectionInstance } from "@opengeni/db";

/** The least time between two reads of one machine's connection. */
export const WAITING_CONNECTION_READ_SPACING_MS = 500;

/**
 * Reads of one value for everyone waiting on it. A caller always gets a read
 * that starts after it asked, never an earlier or cached one, and callers that
 * ask before that read starts share it. Reads of one key start at least
 * `spacingMs` apart, so a caller waits up to that long for its read. A failed
 * read fails for each caller that shared it, and for nobody after it.
 */
export class JoinedReads<T> {
  private readonly entries = new Map<string, { next: Promise<T> | null; startedAt: number }>();

  constructor(private readonly spacingMs: number) {}

  read(key: string, load: () => Promise<T>): Promise<T> {
    let entry = this.entries.get(key);
    if (!entry) this.entries.set(key, (entry = { next: null, startedAt: -Infinity }));
    if (entry.next) return entry.next;
    const joined = entry;
    const wait = Math.max(0, joined.startedAt + this.spacingMs - performance.now());
    joined.next = new Promise<void>((resolve) => setTimeout(resolve, wait)).then(async () => {
      // Closed before it is sent: whoever asks from here on gets a later read.
      joined.next = null;
      const startedAt = performance.now();
      joined.startedAt = startedAt;
      const forget = setTimeout(() => {
        // A later read keeps the key: the one after it has to keep its distance.
        if (!joined.next && joined.startedAt === startedAt) this.entries.delete(key);
      }, this.spacingMs);
      (forget as { unref?: () => void }).unref?.();
      return await load();
    });
    return joined.next;
  }

  /** Keys read within the last spacing, or about to be. */
  get size(): number {
    return this.entries.size;
  }
}

const connectionReads = new WeakMap<Database, JoinedReads<string | null>>();

/**
 * The connection instance a machine is live on now, for the requests of this
 * process that wait for its reply. A machine that answers slowly has many of
 * those at once, from many sessions, and each asks every second whether the
 * connection it was sent on was replaced. The answer is the same for all, so
 * they share the read.
 *
 * It decides only whether to keep waiting, so it reads the enrollment alone.
 * Whether a session may use the machine is checked before each request is sent,
 * on a read of its own.
 */
export function waitingConnectionInstance(
  db: Database,
  machine: { workspaceId: string; enrollmentId: string },
): Promise<string | null> {
  let reads = connectionReads.get(db);
  if (!reads) {
    reads = new JoinedReads(WAITING_CONNECTION_READ_SPACING_MS);
    connectionReads.set(db, reads);
  }
  const { workspaceId, enrollmentId } = machine;
  return reads.read(`${workspaceId}:${enrollmentId}`, () =>
    getLiveConnectionInstance(db, workspaceId, enrollmentId),
  );
}
