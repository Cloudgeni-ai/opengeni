// Which tasks a chat may see: those whose asking or owning chat it may read, and
// those its person asked for. The API answers that for chats, with an embedding
// host if there is one, so it is asked outside the transaction that needs it.

/** Which of these chats the caller may read, which it may send a message, and which can take a task. */
export type AgentTaskReach = Record<"read" | "take", Ask> & {
  /** Null for a chat that may message no other, and so may give none of them work. */
  message: Ask | null;
};
type Ask = (chats: string[]) => Promise<ReadonlySet<string>>;

/** Chats whose rights haven't been asked. The transaction is taken back, and made again with the answer. */
export class MustAsk extends Error {
  constructor(readonly chats: { read?: string[]; take?: string[] }) {
    super("An agent task names chats whose access is not known yet");
  }
}

export type MayRead = Pick<ReadonlyMap<string, boolean>, "get" | "has">;

/** For where nobody can be asked: a chat that wasn't asked about is one the caller can't read. */
export const unaskedIsNo = (mayRead: MayRead): MayRead => ({
  get: (chat) => mayRead.get(chat) ?? false,
  has: () => true,
});

export type CanTake = ReadonlyMap<string, boolean>;

/** Runs `act` until it has met no chat it doesn't know the rights to. */
export async function askingWhoMayRead<T>(
  reach: Pick<AgentTaskReach, "read"> & Partial<Pick<AgentTaskReach, "take">>,
  act: (mayRead: MayRead, canTake: CanTake) => Promise<T>,
  /** Asked already. */
  canTake: CanTake = new Map(),
): Promise<T> {
  const known = { read: new Map<string, boolean>(), take: new Map(canTake) };
  for (;;) {
    try {
      return await act(known.read, known.take);
    } catch (error) {
      if (!(error instanceof MustAsk)) throw error;
      for (const question of ["read", "take"] as const) {
        const chats = [...new Set(error.chats[question])];
        if (chats.length === 0) continue;
        const allowed = await reach[question]!(chats);
        for (const id of chats) known[question].set(id, allowed.has(id));
      }
    }
  }
}

/** Those of these tasks that the reader sees. */
export function seenAgentTasks<
  T extends { owner: string | null; asker: string | null; askedBy: string | null },
>(
  reader: { sessionId: string | null; subjectId: string | null },
  mayRead: MayRead,
  tasks: readonly T[],
): T[] {
  const unknown = new Set<string>();
  const seen = tasks.filter(({ owner, asker, askedBy }) => {
    const chats = [owner, asker].filter((id) => id !== null);
    if (reader.sessionId !== null && chats.includes(reader.sessionId)) return true;
    if (reader.subjectId !== null && askedBy === reader.subjectId) return true;
    if (chats.some((id) => mayRead.get(id))) return true;
    for (const id of chats) if (!mayRead.has(id)) unknown.add(id);
    return false;
  });
  if (unknown.size > 0) throw new MustAsk({ read: [...unknown] });
  return seen;
}

const NUMBER = /^#?0*([1-9]\d{0,8})$/;

/** Whether the caller may read this chat. */
export function mayReadChat(mayRead: MayRead, chat: string): boolean {
  const may = mayRead.get(chat);
  if (may === undefined) throw new MustAsk({ read: [chat] });
  return may;
}

/** Whether this chat has the tools of tasks, without which it can't take one. */
export function chatCanTake(canTake: CanTake, chat: string): boolean {
  const can = canTake.get(chat);
  if (can === undefined) throw new MustAsk({ take: [chat] });
  return can;
}

/** What an agent gave, without NUL, which PostgreSQL can't store. Only spaces are nothing. */
export function given(text: string | undefined): string | undefined {
  const kept = text?.replaceAll("\0", "");
  return kept?.trim() ? kept : undefined;
}

/** A task's number, given as `120` or `#120`. Anything else names it by its key. */
export function agentTaskNumber(ref: string): number | null {
  const [, digits] = NUMBER.exec(ref.trim()) ?? [];
  return digits === undefined ? null : Number(digits);
}
