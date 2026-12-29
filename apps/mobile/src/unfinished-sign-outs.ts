import { answerWithin, REVOKE_WAIT_MS } from "@/sign-out-credential";

/** A session nobody signs in to anymore lasts seven days on the server at most. */
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const KEY = "opengeni.sign-outs.v1";

interface UnfinishedSignOut {
  baseUrl: string;
  token: string;
  savedAt: number;
}

function isUnfinishedSignOut(value: unknown): value is UnfinishedSignOut {
  const entry = value as Partial<UnfinishedSignOut> | null;
  return (
    typeof entry?.baseUrl === "string" &&
    typeof entry.token === "string" &&
    typeof entry.savedAt === "number"
  );
}

/**
 * Sign-outs the server hasn't heard of yet. The phone has already forgotten
 * these accounts; their credentials wait here, in secure storage of their own,
 * only to end their sessions on the server. Nothing signs in with them.
 */
export function createUnfinishedSignOuts(options: {
  storage: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
  };
  /** Resolves once the server says the session is over; rejects when that isn't known. */
  endSession(baseUrl: string, token: string): Promise<unknown>;
  waitMs?: number;
}) {
  const { storage } = options;
  let changes: Promise<unknown> = Promise.resolve();
  let running: Promise<void> | null = null;
  let again = false;

  /** One change at a time. Storage that can't be read is never written over. */
  function change(
    next: (entries: UnfinishedSignOut[]) => UnfinishedSignOut[],
  ): Promise<UnfinishedSignOut[]> {
    const done = changes.then(async () => {
      const saved = await storage.get(KEY);
      let entries: UnfinishedSignOut[] = [];
      try {
        const parsed: unknown = JSON.parse(saved ?? "[]");
        if (Array.isArray(parsed)) entries = parsed.filter(isUnfinishedSignOut);
      } catch {
        // Damaged: nothing in it can be sent anymore.
      }
      const kept = next(entries);
      const value = kept.length > 0 ? JSON.stringify(kept) : null;
      if (value === null) {
        if (saved !== null) await storage.remove(KEY);
      } else if (value !== saved) await storage.set(KEY, value);
      return kept;
    });
    changes = done.catch(() => undefined);
    return done;
  }

  async function round(): Promise<void> {
    const now = Date.now();
    // Either way round, so a clock that was wrong can't keep one for good.
    const entries = await change((all) =>
      all.filter((entry) => Math.abs(now - entry.savedAt) < SESSION_LIFETIME_MS),
    );
    const ended = new Set<string>();
    await Promise.all(
      entries.map(({ baseUrl, token }) =>
        answerWithin(
          options.waitMs ?? REVOKE_WAIT_MS,
          Promise.resolve().then(() => options.endSession(baseUrl, token)),
        ).then(
          () => ended.add(token),
          () => undefined,
        ),
      ),
    );
    if (ended.size > 0) await change((all) => all.filter((entry) => !ended.has(entry.token)));
  }

  return {
    /** Remember a sign-out the server didn't confirm. */
    async keep(baseUrl: string, token: string): Promise<void> {
      await change((all) => [...all, { baseUrl, token, savedAt: Date.now() }]);
    },
    /** Tell the servers. What can't be told now waits for the next call. */
    finish(): Promise<void> {
      again = true;
      running ??= (async () => {
        while (again) {
          again = false;
          // Storage that is locked now is read the next time.
          await round().catch(() => undefined);
        }
        running = null;
      })();
      return running;
    },
  };
}
