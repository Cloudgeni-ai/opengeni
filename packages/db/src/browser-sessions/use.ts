import { and, eq, type SQL, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext } from "../database";

/** Who uses a browser, or a desktop its window is on. Decides whether the
 * browser may ever be removed as unused (migration 2174). */
export type InteractionUse = {
  /** The caller is not an agent's own attempt, also when it only watches. */
  usedByPerson?: boolean;
  /** The chat of the agent that uses it. */
  usingChat?: { sessionId: string; actorSubjectId: string };
};

type UsedBrowsers = { workspaceId: string; browsers: SQL };

const chatNotLinked = (sessionId: string) => sql`not exists (
  select 1 from browser_session_associations linked
  where linked.workspace_id = browser_sessions.workspace_id
    and linked.browser_session_id = browser_sessions.id
    and linked.session_id = ${sessionId}::uuid)`;

/** The browser itself. Only one on a machine is ever removed as unused, so
 * only there does the chat using it need recording. */
export function usedBrowser(workspaceId: string, browserSessionId: string): UsedBrowsers {
  return {
    workspaceId,
    browsers: and(
      eq(schema.browserSessions.id, browserSessionId),
      eq(schema.browserSessions.placementKind, "connected_machine"),
    )!,
  };
}

/** The browsers whose windows can be on this desktop now: every one on its
 * machine, also when another computer session or none is linked to it. Only a
 * headless or offscreen one has no window; one whose controller doesn't say may
 * have one. */
export function browsersOnComputer(workspaceId: string, computerSessionId: string): UsedBrowsers {
  return {
    workspaceId,
    browsers: and(
      eq(schema.browserSessions.placementKind, "connected_machine"),
      eq(schema.browserSessions.lifecycle, "active"),
      sql`browser_sessions.connected_sandbox_id = (
        select computer.connected_sandbox_id from computer_sessions computer
        where computer.workspace_id = ${workspaceId} and computer.id = ${computerSessionId}::uuid)`,
      sql`(browser_sessions.linked_computer_session_id is not null
        or (not browser_sessions.headless
          and browser_sessions.display is distinct from 'offscreen'))`,
    )!,
  };
}

/** Lock the browsers in one order, so two uses of a desktop never deadlock. */
async function lockUsedBrowsers(tx: Database, used: UsedBrowsers): Promise<void> {
  await tx.execute(sql`
    select browser_sessions.id from browser_sessions
    where browser_sessions.workspace_id = ${used.workspaceId} and ${used.browsers}
    order by browser_sessions.id for update`);
}

/**
 * Whether the chat must still be linked to a browser it uses. Locks the chat's
 * row for the link's foreign key, so call it before locking the browser: a
 * transaction that holds a chat may go on to lock its browsers. A chat of
 * another workspace cannot be linked.
 */
export async function lockChatToLink(
  tx: Database,
  used: UsedBrowsers,
  use: InteractionUse,
): Promise<boolean> {
  if (!use.usingChat) return false;
  const rows = await rawRows<{ id: string }>(
    tx,
    sql`select chat.id from sessions chat
      where chat.workspace_id = ${used.workspaceId} and chat.id = ${use.usingChat.sessionId}::uuid
        and exists (
          select 1 from browser_sessions
          where browser_sessions.workspace_id = ${used.workspaceId} and ${used.browsers}
            and ${chatNotLinked(use.usingChat.sessionId)})
      for key share of chat`,
  );
  return rows.length === 1;
}

/** Link the chat to the browsers it uses, so they stay while it is open. */
export async function linkUsingChat(
  tx: Database,
  used: UsedBrowsers,
  chat: NonNullable<InteractionUse["usingChat"]>,
): Promise<void> {
  await tx.execute(sql`
    insert into browser_session_associations
      (account_id, workspace_id, browser_session_id, session_id, relationship, actor_subject_id)
    select browser_sessions.account_id, browser_sessions.workspace_id, browser_sessions.id,
      ${chat.sessionId}::uuid, 'using', ${chat.actorSubjectId}
    from browser_sessions
    where browser_sessions.workspace_id = ${used.workspaceId} and ${used.browsers}
      and ${chatNotLinked(chat.sessionId)}
    on conflict do nothing
  `);
}

/** Someone used the desktop: that uses the browsers whose windows are on it. */
export async function useBrowsersOnComputer(
  tx: Database,
  used: UsedBrowsers,
  input: InteractionUse & { at: Date; linkChat: boolean },
): Promise<void> {
  await lockUsedBrowsers(tx, used);
  await tx
    .update(schema.browserSessions)
    .set({
      lastUsedAt: input.at,
      ...(input.usedByPerson ? { personLastUsedAt: input.at } : {}),
      updatedAt: input.at,
    })
    .where(and(eq(schema.browserSessions.workspaceId, used.workspaceId), used.browsers));
  if (input.linkChat && input.usingChat) await linkUsingChat(tx, used, input.usingChat);
}

/** An agent uses a saved password or passkey in the browser, or on the desktop
 * its window is on. The browser may hold that sign-in from now on, so it is
 * kept like one a person used. */
export async function recordBrowserSignIn(
  db: Database,
  input: { accountId: string; workspaceId: string } & (
    | { browserSessionId: string }
    | { computerSessionId: string }
  ),
): Promise<void> {
  const used =
    "browserSessionId" in input
      ? usedBrowser(input.workspaceId, input.browserSessionId)
      : browsersOnComputer(input.workspaceId, input.computerSessionId);
  await withRlsContext(db, input, async (scopedDb) =>
    scopedDb.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      await lockUsedBrowsers(tx, used);
      await tx
        .update(schema.browserSessions)
        .set({ personLastUsedAt: new Date() })
        .where(and(eq(schema.browserSessions.workspaceId, used.workspaceId), used.browsers));
    }),
  );
}
