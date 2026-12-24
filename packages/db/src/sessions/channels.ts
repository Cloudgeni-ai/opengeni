import type { Channel, SessionAvatar } from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../database";
import { sessionCreateConnectionSelectionFailure } from "../mcp-account-bindings";
import { nestedPostgresSqlState, safeDatabaseErrorFacts } from "../persistence-errors";
import { WorkspaceArtifactNotFoundError } from "../workspace-artifacts";
import { SessionIdConflictError } from "./creation-replay";
import { storedSessionAvatar } from "./session-rows";

// --- Channels ---------------------------------------------------------------
// Workspace-shared rail organization for root sessions. Pure metadata: filing
// a session into a channel never affects execution, authority, or history.

export class ChannelNameConflictError extends Error {
  constructor(name: string) {
    super(`channel name is already in use: ${name}`);
    this.name = "ChannelNameConflictError";
  }
}

export class ChannelNotFoundError extends Error {
  constructor(channelId: string) {
    super(`unknown channelId: ${channelId}`);
    this.name = "ChannelNotFoundError";
  }
}

/**
 * An Only me project holds only its owner's own Only me chats and Sites
 * (1161), so nothing in it is ever visible to anyone else.
 */
export class ChannelAudienceMismatchError extends Error {
  constructor(kind: "chat" | "app") {
    super(`An Only me project holds only your own Only me ${kind}s.`);
    this.name = "ChannelAudienceMismatchError";
  }
}

function isChannelNameUniqueViolation(error: unknown): boolean {
  const constraint = safeDatabaseErrorFacts(error).constraint;
  return (
    nestedPostgresSqlState(error) === "23505" &&
    (constraint === "channels_workspace_name_idx" || constraint === "channels_owner_name_idx")
  );
}

/** Whether an item fits a project: anything fits a shared one. */
function fitsProject(
  project: { visibility: string; ownerSubjectId: string | null },
  item: { visibility: string; ownerSubjectId: string | null },
): boolean {
  return (
    project.visibility !== "user_private" ||
    (item.visibility === "user_private" &&
      item.ownerSubjectId !== null &&
      item.ownerSubjectId === project.ownerSubjectId)
  );
}

/**
 * A write raced a concurrent channel delete: the sessions.channel_id FK
 * rejected the row after the workspace-scoped existence check passed. Mapped
 * to the same typed not-found error the pre-check throws, so callers keep
 * one 422 path instead of a driver-level 500.
 */
export function isSessionChannelFkViolation(error: unknown): boolean {
  return (
    nestedPostgresSqlState(error) === "23503" &&
    safeDatabaseErrorFacts(error).constraint === "sessions_channel_id_fkey"
  );
}

/**
 * A requested id this workspace deleted stays retired (1871's trigger on
 * sessions): its deletion record keeps the deleted chat's audience for that
 * chat's usage, so a new session under the same id would share it.
 */
function isRetiredSessionIdViolation(error: unknown): boolean {
  return (
    nestedPostgresSqlState(error) === "23505" &&
    safeDatabaseErrorFacts(error).constraint === "deleted_sessions_pkey"
  );
}

export function translateSessionCreateError(error: unknown, requestedSessionId?: string): never {
  if (requestedSessionId && isRetiredSessionIdViolation(error))
    throw new SessionIdConflictError(requestedSessionId);
  const connectionFailure = sessionCreateConnectionSelectionFailure(error);
  if (connectionFailure) throw connectionFailure;
  throw error;
}

function mapChannel(row: typeof schema.channels.$inferSelect): Channel {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    name: row.name,
    description: row.description ?? null,
    avatar: storedSessionAvatar(row.avatar),
    pinned: row.pinned,
    sortOrder: row.sortOrder,
    visibility: row.visibility === "user_private" ? "private" : "workspace",
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function createChannel(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    name: string;
    description?: string | null;
    avatar?: SessionAvatar | null;
    createdBy?: string | null;
    /**
     * Who sees it; Only me needs its owner. Omitted, shared with the
     * workspace, as every project was before audiences.
     */
    audience?: { visibility: "user_private" | "workspace_shared"; ownerSubjectId: string | null };
  },
): Promise<Channel> {
  const visibility = input.audience?.visibility ?? "workspace_shared";
  const ownerSubjectId = input.audience?.ownerSubjectId ?? null;
  if (visibility === "user_private" && !ownerSubjectId)
    throw new TypeError("An Only me project needs an owner");
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      try {
        const nextSortOrder =
          (
            await scopedDb
              .select({
                nextSortOrder: sql<number>`coalesce(max(${schema.channels.sortOrder}), -1) + 1`,
              })
              .from(schema.channels)
              .where(eq(schema.channels.workspaceId, input.workspaceId))
          )[0]?.nextSortOrder ?? 0;
        const [row] = await scopedDb
          .insert(schema.channels)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            name: input.name,
            description: input.description ?? null,
            avatar: input.avatar ?? null,
            sortOrder: nextSortOrder,
            visibility,
            ownerSubjectId,
            createdBy: input.createdBy ?? null,
          })
          .returning();
        if (!row) {
          throw new Error("Failed to create channel");
        }
        return mapChannel(row);
      } catch (error) {
        if (isChannelNameUniqueViolation(error)) {
          throw new ChannelNameConflictError(input.name);
        }
        throw error;
      }
    },
  );
}

export async function listChannels(db: Database, workspaceId: string): Promise<Channel[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.workspaceId, workspaceId))
      .orderBy(
        desc(schema.channels.pinned),
        asc(schema.channels.sortOrder),
        asc(schema.channels.id),
      );
    return rows.map(mapChannel);
  });
}

export async function getChannel(
  db: Database,
  workspaceId: string,
  channelId: string,
): Promise<Channel | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.channels)
      .where(and(eq(schema.channels.workspaceId, workspaceId), eq(schema.channels.id, channelId)))
      .limit(1);
    return row ? mapChannel(row) : null;
  });
}

export async function updateChannel(
  db: Database,
  workspaceId: string,
  channelId: string,
  input: {
    name?: string | undefined;
    description?: string | null | undefined;
    avatar?: SessionAvatar | null | undefined;
    pinned?: boolean | undefined;
    /** Shares an Only me project with the workspace; never narrows. */
    visibility?: "workspace_shared" | undefined;
  },
): Promise<Channel | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    // Sharing keeps the name, which then has to be free among shared projects.
    const conflictName =
      input.name ??
      (input.visibility === undefined
        ? ""
        : ((
            await scopedDb
              .select({ name: schema.channels.name })
              .from(schema.channels)
              .where(
                and(
                  eq(schema.channels.workspaceId, workspaceId),
                  eq(schema.channels.id, channelId),
                ),
              )
              .limit(1)
          )[0]?.name ?? ""));
    try {
      const [row] = await scopedDb
        .update(schema.channels)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
          ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
          ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(schema.channels.workspaceId, workspaceId), eq(schema.channels.id, channelId)))
        .returning();
      return row ? mapChannel(row) : null;
    } catch (error) {
      if (isChannelNameUniqueViolation(error)) {
        throw new ChannelNameConflictError(conflictName);
      }
      throw error;
    }
  });
}

export async function deleteChannel(
  db: Database,
  workspaceId: string,
  channelId: string,
): Promise<boolean> {
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
    // Detaching sessions changes project-filter membership. Enroll matching
    // rows in the activity commit gate while preserving their recency sort so
    // an already-open filtered cursor remains a frozen membership snapshot.
    await scopedDb
      .update(schema.sessions)
      .set({ channelId: null, updatedAt: sql`${schema.sessions.updatedAt}` })
      .where(
        and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.channelId, channelId)),
      );
    const rows = await scopedDb
      .delete(schema.channels)
      .where(and(eq(schema.channels.workspaceId, workspaceId), eq(schema.channels.id, channelId)))
      .returning({ id: schema.channels.id });
    return rows.length > 0;
  });
}

/**
 * Replaces the complete project order in one workspace-scoped transaction.
 * Callers must supply every current project exactly once so a stale drag can
 * never silently discard a concurrently created project.
 */
export async function reorderChannels(
  db: Database,
  workspaceId: string,
  channelIds: readonly string[],
): Promise<Channel[] | null> {
  return await withWorkspaceRls(
    db,
    workspaceId,
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const existing = await tx
          .select({ id: schema.channels.id })
          .from(schema.channels)
          .where(eq(schema.channels.workspaceId, workspaceId))
          .orderBy(asc(schema.channels.sortOrder), asc(schema.channels.id))
          .for("update");
        const existingIds = new Set(existing.map((channel) => channel.id));
        if (
          existing.length !== channelIds.length ||
          new Set(channelIds).size !== channelIds.length ||
          channelIds.some((channelId) => !existingIds.has(channelId))
        ) {
          return null;
        }
        const updatedAt = new Date();
        for (const [sortOrder, channelId] of channelIds.entries()) {
          await tx
            .update(schema.channels)
            .set({ sortOrder, updatedAt })
            .where(
              and(eq(schema.channels.workspaceId, workspaceId), eq(schema.channels.id, channelId)),
            );
        }
        const rows = await tx
          .select()
          .from(schema.channels)
          .where(eq(schema.channels.workspaceId, workspaceId))
          .orderBy(
            desc(schema.channels.pinned),
            asc(schema.channels.sortOrder),
            asc(schema.channels.id),
          );
        return rows.map(mapChannel);
      }),
  );
}

// Re-files one session (rail organization only). Resolves the target channel
// workspace-scoped so a foreign channel id can never be attached; null moves
// the session back to the unfiled inbox. Filing advances the activity revision
// used to freeze filtered cursor membership, while preserving updatedAt so it
// never reorders the rail's recency buckets.
export async function setSessionChannel(
  db: Database,
  input: { workspaceId: string; sessionId: string; channelId: string | null },
): Promise<boolean> {
  // Session-row writers require the activity-gated handle (migration 0214's
  // commit gate); filing is organizational but it is still a sessions UPDATE.
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scopedDb) => {
    if (input.channelId !== null) {
      const [channel] = await scopedDb
        .select({
          id: schema.channels.id,
          visibility: schema.channels.visibility,
          ownerSubjectId: schema.channels.ownerSubjectId,
        })
        .from(schema.channels)
        .where(
          and(
            eq(schema.channels.workspaceId, input.workspaceId),
            eq(schema.channels.id, input.channelId),
          ),
        )
        .limit(1);
      if (!channel) {
        throw new ChannelNotFoundError(input.channelId);
      }
      if (channel.visibility === "user_private") {
        const [session] = await scopedDb
          .select({
            visibility: schema.sessions.visibility,
            ownerSubjectId: schema.sessions.ownerSubjectId,
          })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .limit(1);
        if (!session) return false;
        if (
          !fitsProject(channel, {
            visibility: session.visibility,
            ownerSubjectId: session.ownerSubjectId ?? null,
          })
        )
          throw new ChannelAudienceMismatchError("chat");
      }
    }
    try {
      const rows = await scopedDb
        .update(schema.sessions)
        // Naming updatedAt in the SET list enrolls this row in the commit gate;
        // the self-assignment deliberately preserves the activity sort time.
        .set({ channelId: input.channelId, updatedAt: sql`${schema.sessions.updatedAt}` })
        .where(
          and(
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        )
        .returning({ id: schema.sessions.id });
      return rows.length > 0;
    } catch (error) {
      // The channel passed the existence check above but was deleted before
      // the UPDATE committed.
      if (input.channelId !== null && isSessionChannelFkViolation(error)) {
        throw new ChannelNotFoundError(input.channelId);
      }
      throw error;
    }
  });
}

/** Bound on the conversations one Site row move re-files. */
export const SITE_PROJECT_MOVE_LIMIT = 500;

/**
 * The conversations a Site row in one project stands for, as this person sees
 * them: the Site's top-level conversations filed in that project (null is
 * Default), archived or pinned ones included, so none stays behind. Up to
 * SITE_PROJECT_MOVE_LIMIT + 1 ids, so a caller can refuse an oversized move.
 */
export async function listSiteProjectConversationIds(
  db: Database,
  input: { workspaceId: string; subjectId: string; siteId: string; channelId: string | null },
): Promise<string[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (scoped) => {
    const rows = await scoped
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.siteId, input.siteId),
          isNotNull(schema.sessions.siteAccessRootId),
          isNull(schema.sessions.parentSessionId),
          input.channelId === null
            ? isNull(schema.sessions.channelId)
            : eq(schema.sessions.channelId, input.channelId),
        ),
      )
      .orderBy(schema.sessions.id)
      .limit(SITE_PROJECT_MOVE_LIMIT + 1);
    return rows.map((row) => row.id);
  });
}

/**
 * Moves a Site's sidebar row from one project to another (null is Default),
 * like moving a chat. The row is the Site itself when that project is its
 * home as this person sees it (the project someone moved it to, else the
 * creating chat's): then the Site moves for everyone, and its new
 * conversations are filed there. The row's conversations move with it; the
 * caller passes the ids it authorized, and only those still filed in the
 * source project move. Only a Site in this person's audience can move; a row
 * left behind by a Site that is no longer theirs to see still moves its
 * conversations, as a chat owner can always move their own chat. Nothing
 * about the Site, its publication or audience changes.
 */
export async function moveSiteToProject(
  db: Database,
  input: {
    workspaceId: string;
    subjectId: string;
    siteId: string;
    fromChannelId: string | null;
    channelId: string | null;
    sessionIds: readonly string[];
  },
): Promise<{ siteMoved: boolean; movedSessionIds: string[] }> {
  return await withWorkspaceSubjectSessionActivityRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (scoped) => {
      // One move of a Site at a time, so concurrent moves cannot leave the Site
      // in one project and its conversations in another.
      await scoped.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`site-project:${input.workspaceId}:${input.siteId}`}, 0))`,
      );
      const [site] = await rawRows<{
        accountId: string;
        homeChannelId: string | null;
        inAudience: boolean;
        visibility: string;
        ownerSubjectId: string | null;
      }>(
        scoped,
        sql`
          select artifact.account_id as "accountId",
            (case when placement.site_id is not null then placement.channel_id
              else creator.channel_id end)::text as "homeChannelId",
            (artifact.visibility = 'workspace_shared'
              or artifact.owner_subject_id = ${input.subjectId}) as "inAudience",
            artifact.visibility as "visibility",
            artifact.owner_subject_id as "ownerSubjectId"
          from ${schema.workspaceArtifacts} artifact
          left join ${schema.siteProjectPlacements} placement
            on placement.workspace_id = artifact.workspace_id and placement.site_id = artifact.id
          left join ${schema.workspaceArtifactVersions} version
            on version.workspace_id = artifact.workspace_id and version.artifact_id = artifact.id
            and version.revision = 1
          left join ${schema.sessions} source
            on source.workspace_id = artifact.workspace_id
            and source.id = version.source_session_id
          left join ${schema.sessions} creator
            on creator.workspace_id = artifact.workspace_id
            and creator.id = source.root_session_id and creator.site_access_root_id is null
          where artifact.workspace_id = ${input.workspaceId} and artifact.id = ${input.siteId}
          limit 1`,
      );
      if (!site || (!site.inAudience && input.sessionIds.length === 0))
        throw new WorkspaceArtifactNotFoundError("App not found");
      if (input.fromChannelId === input.channelId) return { siteMoved: false, movedSessionIds: [] };
      if (input.channelId !== null) {
        const [channel] = await scoped
          .select({
            id: schema.channels.id,
            visibility: schema.channels.visibility,
            ownerSubjectId: schema.channels.ownerSubjectId,
          })
          .from(schema.channels)
          .where(
            and(
              eq(schema.channels.workspaceId, input.workspaceId),
              eq(schema.channels.id, input.channelId),
            ),
          )
          .limit(1);
        if (!channel) throw new ChannelNotFoundError(input.channelId);
        // An Only me project takes only its owner's Only me Site, and the
        // conversations that move with a row must fit it too.
        if (channel.visibility === "user_private") {
          if (!fitsProject(channel, site)) throw new ChannelAudienceMismatchError("app");
          const misfits =
            input.sessionIds.length === 0
              ? []
              : await scoped
                  .select({ id: schema.sessions.id })
                  .from(schema.sessions)
                  .where(
                    and(
                      eq(schema.sessions.workspaceId, input.workspaceId),
                      inArray(schema.sessions.id, [...input.sessionIds]),
                      or(
                        ne(schema.sessions.visibility, "user_private"),
                        isNull(schema.sessions.ownerSubjectId),
                        ne(schema.sessions.ownerSubjectId, channel.ownerSubjectId ?? ""),
                      ),
                    ),
                  )
                  .limit(1);
          if (misfits.length > 0) throw new ChannelAudienceMismatchError("chat");
        }
      }
      const siteMoved = site.inAudience && site.homeChannelId === input.fromChannelId;
      try {
        if (siteMoved) {
          await scoped
            .insert(schema.siteProjectPlacements)
            .values({
              accountId: site.accountId,
              workspaceId: input.workspaceId,
              siteId: input.siteId,
              channelId: input.channelId,
              placedBySubjectId: input.subjectId,
            })
            .onConflictDoUpdate({
              target: [
                schema.siteProjectPlacements.workspaceId,
                schema.siteProjectPlacements.siteId,
              ],
              set: {
                channelId: input.channelId,
                placedBySubjectId: input.subjectId,
                updatedAt: sql`now()`,
              },
            });
        }
        const moved =
          input.sessionIds.length === 0
            ? []
            : await scoped
                .update(schema.sessions)
                // As for a chat move: the self-assignment keeps the activity time.
                .set({ channelId: input.channelId, updatedAt: sql`${schema.sessions.updatedAt}` })
                .where(
                  and(
                    eq(schema.sessions.workspaceId, input.workspaceId),
                    inArray(schema.sessions.id, [...input.sessionIds]),
                    eq(schema.sessions.siteId, input.siteId),
                    isNotNull(schema.sessions.siteAccessRootId),
                    isNull(schema.sessions.parentSessionId),
                    input.fromChannelId === null
                      ? isNull(schema.sessions.channelId)
                      : eq(schema.sessions.channelId, input.fromChannelId),
                  ),
                )
                .returning({ id: schema.sessions.id });
        return { siteMoved, movedSessionIds: moved.map((row) => row.id).sort() };
      } catch (error) {
        // The project passed the check above but was deleted before the write.
        if (
          input.channelId !== null &&
          nestedPostgresSqlState(error) === "23503" &&
          /channel/u.test(safeDatabaseErrorFacts(error).constraint ?? "")
        ) {
          throw new ChannelNotFoundError(input.channelId);
        }
        throw error;
      }
    },
  );
}
