import { sql } from "drizzle-orm";
import type { Database } from "./database";
import { withRlsContext } from "./database";

/**
 * The workspace persona a chat's system prompt is built from: the workspace
 * agent identity (Instructions > Agent identity) and the earlier-settings
 * workspace instructions when no instruction policy replaces them. Both are
 * workspace settings a person can edit while chats run.
 */
export type SessionPromptWorkspacePersona = {
  identity: string | null;
  template: string | null;
};

function parsePersona(value: unknown): SessionPromptWorkspacePersona | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const text = (field: unknown) => (typeof field === "string" && field ? field : null);
  if (
    (record.identity !== null && typeof record.identity !== "string") ||
    (record.template !== null && typeof record.template !== "string")
  )
    return null;
  return { identity: text(record.identity), template: text(record.template) };
}

/**
 * Pin the persona a chat's system prompt is built from, once: the first turn
 * that builds the prompt stores what it read, and every later turn, attempt
 * and compaction of the chat builds the prompt from that pin. An edit made
 * since then reaches the chat as a note in its workspace governance item,
 * appended before the next turn, so the text earlier requests sent never
 * changes (prompt caching keys on that prefix). Concurrent first attempts
 * agree on whichever pin committed first: the losing update waits for the
 * winner's row lock, skips the row, and reads the winner's pin.
 */
export async function pinSessionPromptWorkspacePersona(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    current: SessionPromptWorkspacePersona;
  },
): Promise<SessionPromptWorkspacePersona> {
  const current = {
    identity: input.current.identity || null,
    template: input.current.template || null,
  };
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scoped) => {
      const pinned = (await scoped.execute(sql`
        update sessions
          set prompt_workspace_persona = ${JSON.stringify(current)}::jsonb
          where workspace_id = ${input.workspaceId}::uuid
            and id = ${input.sessionId}::uuid
            and prompt_workspace_persona is null
          returning prompt_workspace_persona as persona
      `)) as unknown as Array<{ persona: unknown }>;
      // Nothing pinned here: another attempt pinned first. A separate
      // statement reads its committed pin (one statement's snapshot would
      // still show the null the update skipped).
      const rows = pinned.length
        ? pinned
        : ((await scoped.execute(sql`
            select prompt_workspace_persona as persona from sessions
              where workspace_id = ${input.workspaceId}::uuid
                and id = ${input.sessionId}::uuid
          `)) as unknown as Array<{ persona: unknown }>);
      // A pin this release cannot read (or a session that vanished) keeps
      // today's behavior: the prompt follows the current settings.
      return parsePersona(rows[0]?.persona) ?? current;
    },
  );
}
