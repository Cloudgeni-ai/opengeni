import {
  type SessionAvatar,
  type SessionEvent,
  type SessionLink,
  SessionLinkList as SessionLinkListSchema,
  type SessionWaitingOn,
  SessionWaitingOn as SessionWaitingOnSchema,
  normalizeAutomaticSessionTitle,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { setSessionAgentSetupFields } from "../agents";
import { type Database, withWorkspaceRls, withWorkspaceSessionActivityRls } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { appendSessionEvents, retryWorkspaceSessionEventActivityPersistence } from "./event-append";
import { mapEvent } from "./event-rows";
import { storedSessionAvatar, storedSessionLinks } from "./session-rows";

/**
 * Low-level row-only session-title update used by database-specific callers and
 * tests. Public product writers should use `updateSessionTitleWithEvent` so the
 * observable event commits atomically with this state transition. The clobber
 * guard lives entirely in this single atomic UPDATE: a user-set title is
 * permanent, so agent/auto writes
 * are first normalized through the shared short/sensitive-safe automatic-title
 * policy, then carry an `AND title_source IS DISTINCT FROM 'user'` guard
 * (NULL-safe in Postgres) while user writes are unconditional. Automatic
 * writes also bind the exact normalized candidate to a transaction-local
 * database capability, so a pre-policy binary cannot bypass normalization
 * during a rolling deployment. Never read-modify-write.
 *
 * `expectedCurrent`, when supplied, is an additional NULL-safe compare-and-set
 * fence. It is used by stale/retry-prone producers such as scheduled dispatch:
 * the write succeeds only if both the durable title and source still match.
 * Re-applying the exact title is also a no-op so a confused agent cannot churn
 * `updated_at` every turn. Returns `{ updated, title }`: `updated` is false when
 * the value was unchanged or an agent write was skipped because a user title
 * already pinned the session; `title` is always the resulting stored title when
 * the session exists.
 */
export async function updateSessionTitle(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    title: string;
    source: "user" | "agent";
    expectedCurrent?: {
      title: string | null;
      source: "user" | "agent" | null;
    };
  },
): Promise<{ updated: boolean; title: string | null }> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scopedDb) => {
    const title =
      input.source === "agent" ? normalizeAutomaticSessionTitle(input.title) : input.title;
    if (title === null) {
      const [existing] = await scopedDb
        .select({ title: schema.sessions.title })
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        )
        .limit(1);
      return { updated: false, title: existing?.title ?? null };
    }
    if (input.source === "agent") {
      await scopedDb.execute(
        sql`select pg_catalog.set_config('opengeni.automatic_session_title_v1_candidate', ${title}, true)`,
      );
    }
    const [row] = await scopedDb
      .update(schema.sessions)
      .set({
        title,
        titleSource: input.source,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
          sql`${schema.sessions.title} is distinct from ${title}`,
          ...(input.source === "agent"
            ? [sql`${schema.sessions.titleSource} is distinct from 'user'`]
            : []),
          ...(input.expectedCurrent
            ? [
                sql`${schema.sessions.title} is not distinct from ${input.expectedCurrent.title}`,
                sql`${schema.sessions.titleSource} is not distinct from ${input.expectedCurrent.source}`,
              ]
            : []),
        ),
      )
      .returning({ title: schema.sessions.title });
    if (row) {
      return { updated: true, title: row.title };
    }
    const [existing] = await scopedDb
      .select({ title: schema.sessions.title })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    return { updated: false, title: existing?.title ?? null };
  });
}

/**
 * Atomically set a session title and append its public `session.title_set`
 * event under the canonical workspace/session event-write lock. The row CAS,
 * durable sequence, and event either all commit or all roll back, so a newer
 * title writer can never commit between the authoritative update and an older
 * event append.
 *
 * Exact retries are naturally idempotent: the unchanged-title predicate (and,
 * for stale producers, `expectedCurrent`) makes a committed retry a no-op with
 * no duplicate event. Automatic titles retain the rolling-deployment trigger's
 * exact transaction-local candidate capability.
 */
export async function updateSessionTitleWithEvent(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    title: string;
    source: "user" | "agent";
    expectedCurrent?: {
      title: string | null;
      source: "user" | "agent" | null;
    };
  },
): Promise<{ updated: boolean; title: string | null; events: SessionEvent[] }> {
  const title =
    input.source === "agent" ? normalizeAutomaticSessionTitle(input.title) : input.title;
  return await retryWorkspaceSessionEventActivityPersistence(
    db,
    input.workspaceId,
    true,
    {
      stage: "session_title.update_with_event",
      eventTypes: ["session.title_set"],
      maxAttempts: 3,
    },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          controlLock: "none",
          sessionIds: [input.sessionId],
        });
        const session = locks.sessions[0];
        if (!session) return { updated: false, title: null, events: [] };
        if (title === null) {
          return { updated: false, title: session.title, events: [] };
        }
        if (input.source === "agent") {
          await tx.execute(
            sql`select pg_catalog.set_config('opengeni.automatic_session_title_v1_candidate', ${title}, true)`,
          );
        }
        const now = new Date();
        const sequence = session.lastSequence + 1;
        const [updated] = await tx
          .update(schema.sessions)
          .set({
            title,
            titleSource: input.source,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
              sql`${schema.sessions.title} is distinct from ${title}`,
              ...(input.source === "agent"
                ? [sql`${schema.sessions.titleSource} is distinct from 'user'`]
                : []),
              ...(input.expectedCurrent
                ? [
                    sql`${schema.sessions.title} is not distinct from ${input.expectedCurrent.title}`,
                    sql`${schema.sessions.titleSource} is not distinct from ${input.expectedCurrent.source}`,
                  ]
                : []),
            ),
          )
          .returning({ title: schema.sessions.title });
        if (!updated) {
          return { updated: false, title: session.title, events: [] };
        }
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence,
                type: "session.title_set",
                payload: {
                  title: updated.title ?? title,
                  source: input.source,
                },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append session.title_set event");
        return {
          updated: true,
          title: updated.title,
          events: [mapEvent(event)],
        };
      }),
  );
}

/**
 * A chat's name and avatar, as a bot shows itself outside the console (its
 * Slack posts). Null when the chat does not exist in this workspace.
 */
export async function getSessionBotIdentity(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<{ title: string | null; avatar: SessionAvatar | null } | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ title: schema.sessions.title, avatar: schema.sessions.avatar })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!row) return null;
    return { title: row.title?.trim() || null, avatar: storedSessionAvatar(row.avatar) };
  });
}

/**
 * Set a chat's description and/or avatar (display metadata) and append its
 * public `session.profile_set` event under the canonical session event-write
 * lock, like {@link updateSessionTitleWithEvent}. Only the named fields change;
 * null clears one. Writing the values it already has is a no-op with no event.
 */
export async function updateSessionProfileWithEvent(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    description?: string | null;
    avatar?: SessionAvatar | null;
    source: "user" | "agent";
  },
): Promise<{
  updated: boolean;
  description: string | null;
  avatar: SessionAvatar | null;
  events: SessionEvent[];
}> {
  return await retryWorkspaceSessionEventActivityPersistence(
    db,
    input.workspaceId,
    true,
    {
      stage: "session_profile.update_with_event",
      eventTypes: ["session.profile_set"],
      maxAttempts: 3,
    },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          controlLock: "none",
          sessionIds: [input.sessionId],
        });
        const session = locks.sessions[0];
        if (!session) return { updated: false, description: null, avatar: null, events: [] };
        const [current] = await tx
          .select({
            description: schema.sessions.description,
            avatar: schema.sessions.avatar,
          })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .limit(1);
        const currentDescription = current?.description ?? null;
        const currentAvatar = storedSessionAvatar(current?.avatar);
        const description =
          input.description !== undefined ? input.description : currentDescription;
        const avatar = input.avatar !== undefined ? input.avatar : currentAvatar;
        if (
          description === currentDescription &&
          JSON.stringify(avatar) === JSON.stringify(currentAvatar)
        ) {
          return { updated: false, description, avatar, events: [] };
        }
        const now = new Date();
        const sequence = session.lastSequence + 1;
        await tx
          .update(schema.sessions)
          .set({ description, avatar, updatedAt: now })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          );
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence,
                type: "session.profile_set",
                payload: { description, avatar, source: input.source },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append session.profile_set event");
        return { updated: true, description, avatar, events: [mapEvent(event)] };
      }),
  );
}

/** The chat's Linked items, in the caller's RLS scope. Null when the chat is not visible. */
export async function getSessionLinks(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionLink[] | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ links: schema.sessions.links })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    return row ? storedSessionLinks(row.links) : null;
  });
}

/**
 * Change a chat's Linked items or who it waits on, and append the matching
 * public event under the canonical session event-write lock, like
 * {@link updateSessionProfileWithEvent}. `change` sees the current values and
 * returns the new ones, or null for no change (no event).
 */
export async function updateSessionCoordinationWithEvent(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    change: (current: {
      links: SessionLink[];
      waitingOn: (SessionWaitingOn & { turnId: string | null }) | null;
    }) =>
      | { kind: "links"; links: SessionLink[] }
      | { kind: "waiting_on"; waitingOn: (SessionWaitingOn & { turnId: string | null }) | null }
      | null;
  },
): Promise<{ updated: boolean; links: SessionLink[]; events: SessionEvent[] } | null> {
  return await retryWorkspaceSessionEventActivityPersistence(
    db,
    input.workspaceId,
    true,
    {
      stage: "session_coordination.update_with_event",
      eventTypes: ["session.links.changed", "session.waiting_on.changed"],
      maxAttempts: 3,
    },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          controlLock: "none",
          sessionIds: [input.sessionId],
        });
        const session = locks.sessions[0];
        if (!session) return null;
        const [current] = await tx
          .select({ links: schema.sessions.links, waitingOn: schema.sessions.waitingOn })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .limit(1);
        const links = storedSessionLinks(current?.links);
        const storedWaiting = current?.waitingOn ?? null;
        const waitingParsed = storedWaiting
          ? SessionWaitingOnSchema.safeParse(storedWaiting)
          : null;
        const waitingOn =
          storedWaiting && waitingParsed?.success
            ? { ...waitingParsed.data, turnId: storedWaiting.turnId ?? null }
            : null;
        const next = input.change({ links, waitingOn });
        if (!next) return { updated: false, links, events: [] };
        const now = new Date();
        const sequence = session.lastSequence + 1;
        const values =
          next.kind === "links"
            ? { links: SessionLinkListSchema.parse(next.links) }
            : { waitingOn: next.waitingOn };
        await tx
          .update(schema.sessions)
          .set({ ...values, updatedAt: now })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          );
        const payload =
          next.kind === "links"
            ? { links: next.links }
            : {
                waitingOn: next.waitingOn
                  ? (({ turnId: _turnId, ...rest }) => rest)(next.waitingOn)
                  : null,
              };
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence,
                type:
                  next.kind === "links" ? "session.links.changed" : "session.waiting_on.changed",
                payload,
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append session coordination event");
        return {
          updated: true,
          links: next.kind === "links" ? next.links : links,
          events: [mapEvent(event)],
        };
      }),
  );
}

/**
 * Sets keys of a guided setup chat's record under the chat's event lock (see
 * `setSessionAgentSetupFields` for `expect`) and appends
 * `session.agent_setup.changed`, so open views read it again. Null, with
 * nothing written, when `expect` no longer holds.
 */
export async function updateSessionAgentSetupWithEvent(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    set: Record<string, unknown>;
    expect?: Record<string, number | boolean | null> | undefined;
    stamp?: string | undefined;
  },
): Promise<SessionEvent[] | null> {
  let saved = false;
  const events = await appendSessionEvents(
    db,
    input.workspaceId,
    input.sessionId,
    [{ type: "session.agent_setup.changed", payload: {} }],
    {
      onlyIf: async (tx) => {
        saved = await setSessionAgentSetupFields(tx, input);
        return saved;
      },
    },
  );
  return saved ? events : null;
}
