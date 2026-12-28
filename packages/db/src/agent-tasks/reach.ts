// Which tasks a chat may see: those whose asking or owning chat it may read, and
// those its person asked for. The API answers that for chats, with an embedding
// host if there is one, so it is asked outside the transaction that needs it.

/** Which of these chats the caller may read, and which it may send a message. */
export type AgentTaskReach = Record<
  "read" | "message",
  (chats: string[]) => Promise<ReadonlySet<string>>
>;

/** Chats whose rights haven't been asked. The transaction is taken back, and made again with the answer. */
class MustAsk extends Error {
  constructor(readonly chats: string[]) {
    super("An agent task names chats whose access is not known yet");
  }
}

export type MayRead = Pick<ReadonlyMap<string, boolean>, "get" | "has">;

/** For where nobody can be asked: a chat that wasn't asked about is one the caller can't read. */
export const unaskedIsNo = (mayRead: MayRead): MayRead => ({
  get: (chat) => mayRead.get(chat) ?? false,
  has: () => true,
});

/** Runs `act` until it has met no chat it doesn't know the rights to. */
export async function askingWhoMayRead<T>(
  reach: Pick<AgentTaskReach, "read">,
  act: (mayRead: MayRead) => Promise<T>,
): Promise<T> {
  const mayRead = new Map<string, boolean>();
  for (;;) {
    try {
      return await act(mayRead);
    } catch (error) {
      if (!(error instanceof MustAsk)) throw error;
      const allowed = await reach.read(error.chats);
      for (const id of error.chats) mayRead.set(id, allowed.has(id));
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
  if (unknown.size > 0) throw new MustAsk([...unknown]);
  return seen;
}

const NUMBER = /^#?0*([1-9]\d{0,8})$/;

/** Whether the caller may read this chat. */
export function mayReadChat(mayRead: MayRead, chat: string): boolean {
  const may = mayRead.get(chat);
  if (may === undefined) throw new MustAsk([chat]);
  return may;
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
