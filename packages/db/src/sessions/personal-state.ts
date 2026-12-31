import type {
  Session,
  SessionAuthorizationListScope,
  SessionListCountsRequest,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import {
  PERSONAL_WORKSPACE_EXTERNAL_SOURCE,
  membershipOutsidePersonalWorkspace,
} from "../personal-workspace-membership";
import { nestedPostgresSqlState } from "../persistence-errors";
import {
  accountIdInRlsScope,
  subjectHasLiveWorkspaceAuthorityInScope,
} from "../workspace-authority";
import type {
  ListSessionsOptions,
  SessionListCursor,
  SessionListFilterOptions,
} from "./list-options";
import { sessionMcpServerMetadataForSessions } from "./mcp-servers";
import {
  canonicalSessionRowsFromEventCursors,
  mapSessionArchive,
  mapSessionAttention,
  mapSessionPin,
  mapSessionIfPresent,
  sessionRowArchive,
  sessionRowWithSkillsColumns,
} from "./session-rows";

export type ListSessionsForSubjectOptions = ListSessionsOptions &
  SessionListFilterOptions & {
    subjectId: string;
    /** Complete metadata totals, independent of pagination. Root or global pin pages. */
    includeTotals?: boolean;
    /**
     * For a reader that sums the totals itself: what the listed chats add to
     * them, all of them or the ones that changed. Answered instead of the
     * totals where {@link sessionListCountsApply} holds, else ignored.
     */
    counts?: SessionListCountsRequest | undefined;
    /**
     * `children`: only sub-chat rows carry `treeStats`. A reader with `counts`
     * already knows those of every top-level chat.
     */
    treeStats?: "children" | undefined;
    /**
     * `group`: runs of one automation that match the page's filters are one
     * row, the automation's first run in the page's order (its newest in
     * activity and creation order), carrying `scheduledRuns` and placed by
     * its own sort key. Only chats the scheduler started are runs. The cursor pages by those rows, so every
     * page holds new rows however many runs come before the next one.
     * Presentation only: every run still passes the same filters and access
     * checks before it is counted.
     */
    scheduledRuns?: "group" | undefined;
    cursor?: SessionListCursor | undefined;
    search?: string | undefined;
    /** Return only the complete personal pin projection; never scan/snapshot ordinary rows. */
    pinsOnly?: boolean | undefined;
    /** Skip pin hydration when the caller reads the pinned section separately. */
    includePinned?: boolean | undefined;
    /** List archived chats instead of active chats. */
    archivedOnly?: boolean | undefined;
    sortBy?: "updatedAt" | "createdAt" | "name" | "archivedAt" | undefined;
    archiveStatus?: "active" | "archived" | "all" | undefined;
    /** Return a continuation cursor. Disable for legacy one-page array reads. */
    materializeSnapshot?: boolean | undefined;
    authorizationScope?: SessionAuthorizationListScope | undefined;
    /** See {@link PersonalWorkspaceOwnerException}. Absent means "no exception". */
    personalWorkspaceOwnerException?: PersonalWorkspaceOwnerException | undefined;
  };

/**
 * Whether the caller may use the owner-only managed personal-workspace
 * exception on this request.
 *
 * A managed human's personal workspace has NO `workspace_memberships` row
 * (migration 0219 raises on one), so a bare membership fence denies the one
 * human who always belongs. The `organization_memberships.personal_workspace_id`
 * pointer is their whole grant, and
 * {@link subjectHasLiveWorkspaceAuthorityInScope} is the single resolver for it.
 *
 * **This flag is the authorization.** The resolver it gates is not: it answers
 * "does subject X hold authority here" and establishes nothing about who the
 * caller is. The exception requires verified native-cookie or dedicated
 * external owning-user provenance. Unscoped service keys and account or
 * organization administrators receive no Personal access through it.
 * A host-signed delegated bearer chooses its own `subjectId`,
 * `principalKind`, `metadata.delegated`, and `serviceInitiator` claims, so no
 * inspection of the grant can carry that distinction. Set this ONLY from
 * `hasVerifiedOwningUserAuthorization` (`@opengeni/core`),
 * which reflects HOW the request authenticated. Omitted/false keeps the
 * historical bare-membership fence exactly.
 */
export type PersonalWorkspaceOwnerException = boolean;

export class SessionPinVersionConflictError extends Error {
  constructor(readonly current: Pick<Session, "pinned" | "pinnedAt" | "pinVersion">) {
    super("session pin version conflict");
    this.name = "SessionPinVersionConflictError";
  }
}

/** Archived chats leave the Pinned list with every other list, so they cannot be pinned. */
export class SessionArchivedPinError extends Error {
  readonly code = "session_archived_pin";
  constructor() {
    super("Archived chats can't be pinned.");
    this.name = "SessionArchivedPinError";
  }
}

export class SessionAttentionVersionConflictError extends Error {
  constructor(readonly current: Pick<Session, "unread" | "activelyWorking" | "attentionVersion">) {
    super("session attention version conflict");
    this.name = "SessionAttentionVersionConflictError";
  }
}

export class SessionListAccessError extends Error {
  /** The rule that refused: the subject holds no workspace membership here. */
  readonly code = "workspace_membership_required";
  constructor(message = "workspace access denied") {
    super(message);
    this.name = "SessionListAccessError";
  }
}

/**
 * A chat's pin, attention or Archive was changed by a subject with no
 * workspace membership (an API key, or a token that only names someone) who
 * is not the verified owner of a Personal workspace.
 */
export class SessionPinAccessError extends Error {
  readonly code = "workspace_membership_required";
  constructor(message = "workspace access denied") {
    super(message);
    this.name = "SessionPinAccessError";
  }
}

/**
 * An Archive in a Personal workspace by anyone but its verified owner. The
 * message is the one every other Personal session surface answers with.
 */
export class SessionArchivePersonalWorkspaceError extends Error {
  readonly code = "personal_workspace_owner_required";
  constructor(message = "workspace access denied") {
    super(message);
    this.name = "SessionArchivePersonalWorkspaceError";
  }
}

export function isPostgresSerializationFailure(error: unknown): boolean {
  const seen = new Set<object>();
  let candidate: unknown = error;
  while (typeof candidate === "object" && candidate !== null && !seen.has(candidate)) {
    seen.add(candidate);
    if ("code" in candidate && (candidate as { code?: unknown }).code === "40001") {
      return true;
    }
    candidate = "cause" in candidate ? (candidate as { cause?: unknown }).cause : undefined;
  }
  return false;
}

export function sessionPersonalStateLockKey(workspaceId: string, subjectId: string): string {
  return `session-personal-state:${workspaceId}:${subjectId}`;
}

export async function lockSessionPersonalStateShared(
  db: Database,
  workspaceId: string,
  subjectId: string,
): Promise<void> {
  await db.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${sessionPersonalStateLockKey(workspaceId, subjectId)}, 0))`,
  );
}

async function lockSessionPersonalStateExclusive(
  db: Database,
  workspaceId: string,
  subjectId: string,
): Promise<void> {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${sessionPersonalStateLockKey(workspaceId, subjectId)}, 0))`,
  );
}

async function requireSessionPersonalStateWriteAuthority(
  db: Database,
  input: {
    workspaceId: string;
    subjectId: string;
    personalWorkspaceOwnerException?: PersonalWorkspaceOwnerException | undefined;
  },
): Promise<void> {
  const [membership] = await db
    .select({ id: schema.workspaceMemberships.id })
    .from(schema.workspaceMemberships)
    .where(
      and(
        eq(schema.workspaceMemberships.workspaceId, input.workspaceId),
        eq(schema.workspaceMemberships.subjectId, input.subjectId),
        membershipOutsidePersonalWorkspace(),
      ),
    )
    .limit(1);
  // Managed personal-workspace owners intentionally have no membership row.
  // The caller may assert this exception only from canonical managed-cookie
  // authentication; the live organization-membership pointer remains the
  // database authority and keeps suspended/foreign subjects denied.
  if (
    !membership &&
    !(
      input.personalWorkspaceOwnerException === true &&
      (await subjectHasLiveWorkspaceAuthorityInScope(db, {
        accountId: await accountIdInRlsScope(db),
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
      }))
    )
  ) {
    throw new SessionPinAccessError();
  }
}

/**
 * Archive is a session-control action for the whole workspace, so in a shared
 * workspace session control is all it needs: a workspace or organization API
 * key archives and restores any chat there, member or not. A Personal
 * workspace is reached only with its owner's verified proof, on every session
 * surface; a token that merely names the owner gets no further here either.
 * Throws {@link SessionArchivePersonalWorkspaceError}.
 */
export async function requireSessionArchivePersonalWorkspaceOwner(
  db: Database,
  input: {
    workspaceId: string;
    subjectId: string;
    personalWorkspaceOwnerException?: PersonalWorkspaceOwnerException | undefined;
  },
): Promise<void> {
  // Bootstrap metadata, readable without a workspace scope.
  const [workspace] = await db
    .select({ externalSource: schema.workspaces.externalSource })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, input.workspaceId))
    .limit(1);
  if (!workspace) throw new SessionArchivePersonalWorkspaceError();
  if (workspace.externalSource !== PERSONAL_WORKSPACE_EXTERNAL_SOURCE) return;
  const owner =
    input.personalWorkspaceOwnerException === true &&
    (await withWorkspaceSubjectRls(
      db,
      input.workspaceId,
      input.subjectId,
      async (scopedDb) =>
        await subjectHasLiveWorkspaceAuthorityInScope(scopedDb as unknown as Database, {
          accountId: await accountIdInRlsScope(scopedDb as unknown as Database),
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
        }),
    ));
  if (!owner) throw new SessionArchivePersonalWorkspaceError();
}

/**
 * Refusals that a deletion halfway through can also cause. The member's row goes
 * with the chat, so it then reads as version zero; and PostgreSQL refuses a new
 * row, because its policy and foreign key both need the chat.
 */
function mayComeFromDeletedChat(error: unknown): boolean {
  if (
    error instanceof SessionPinVersionConflictError ||
    error instanceof SessionAttentionVersionConflictError ||
    error instanceof SessionArchivedPinError
  )
    return true;
  const state = nestedPostgresSqlState(error);
  return state === "42501" || state === "23503";
}

/**
 * Run one member's change to a chat, or return null when it was refused and the
 * chat turns out to be deleted. A refusal for a chat that still exists stands.
 */
async function writePersonalState(
  scopedDb: Database,
  input: { workspaceId: string; sessionId: string },
  write: (tx: Database) => Promise<Session | null>,
): Promise<Session | null> {
  try {
    return await scopedDb.transaction(async (tx) => await write(tx as unknown as Database));
  } catch (error) {
    if (!mayComeFromDeletedChat(error)) throw error;
    const [present] = await scopedDb
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    if (present) throw error;
    return null;
  }
}

/**
 * Idempotently set a member's pin without mutating the session's lifecycle or
 * activity timestamps. A subject-scoped transaction advisory lock serializes
 * personal pin mutations across API replicas and fences list projections;
 * expectedVersion rejects stale tabs.
 */
export async function setSessionPin(
  db: Database,
  input: {
    workspaceId: string;
    subjectId: string;
    sessionId: string;
    pinned: boolean;
    expectedVersion?: number | undefined;
    /** See {@link PersonalWorkspaceOwnerException}. Absent means "no exception". */
    personalWorkspaceOwnerException?: PersonalWorkspaceOwnerException | undefined;
  },
): Promise<Session | null> {
  return await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (scopedDb) =>
      await writePersonalState(scopedDb, input, async (tx) => {
        // An exclusive subject fence keeps list projections stable and
        // serializes with member removal before changing personal state. A stale
        // API grant cannot recreate a pin after removal commits.
        await lockSessionPersonalStateExclusive(tx, input.workspaceId, input.subjectId);
        await requireSessionPersonalStateWriteAuthority(tx, input);
        const [storedSession] = await tx
          .select(sessionRowWithSkillsColumns)
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .limit(1);
        if (!storedSession) return null;
        const [session] = await canonicalSessionRowsFromEventCursors(tx, input.workspaceId, [
          storedSession,
        ]);
        if (!session) return null;
        const [existing] = await tx
          .select()
          .from(schema.sessionPins)
          .where(
            and(
              eq(schema.sessionPins.workspaceId, input.workspaceId),
              eq(schema.sessionPins.subjectId, input.subjectId),
              eq(schema.sessionPins.sessionId, input.sessionId),
            ),
          )
          .limit(1);
        const current = mapSessionPin(existing);
        // Desired-state retries are idempotent even when their OCC revision is
        // stale. This is essential for a client that timed out after the server
        // committed: retrying the same pin/unpin must observe success, not a
        // conflict. OCC only protects a request that would CHANGE current state.
        if (current.pinned === input.pinned) {
          const mcpServers = await sessionMcpServerMetadataForSessions(tx, input.workspaceId, [
            session.id,
          ]);
          return await mapSessionIfPresent(
            tx as unknown as Database,
            session,
            mcpServers.get(session.id) ?? [],
            mapSessionPin(existing),
            mapSessionAttention(session, existing),
            mapSessionArchive(existing),
          );
        }
        if (input.expectedVersion !== undefined && input.expectedVersion !== current.pinVersion) {
          throw new SessionPinVersionConflictError(current);
        }
        // The Pinned list shows chats that are not archived, so an archived
        // chat cannot be pinned; unpinning one is always allowed.
        if (input.pinned && sessionRowArchive(session).archived) {
          throw new SessionArchivedPinError();
        }
        let pin = existing ?? null;
        if (!existing) {
          const [inserted] = await tx
            .insert(schema.sessionPins)
            .values({
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              subjectId: input.subjectId,
              sessionId: input.sessionId,
              // The equal-state return above means an absent row can only
              // transition false -> true here; initial unpin stays row-free at
              // version zero instead of manufacturing an OCC revision.
              pinned: true,
              pinnedAt: new Date(),
              attentionVersion: 0,
              archiveVersion: 0,
            })
            // A turn claim may have created this subject's row for the same
            // session between the read above and here, to acknowledge a
            // consumed child lifecycle notice. That writer keeps the pin domain
            // exactly at the absent-row projection (`pinned` false, version 0),
            // so the conflict path is the same false -> true transition; only
            // the attention fence it owns must survive untouched.
            .onConflictDoUpdate({
              target: [
                schema.sessionPins.subjectId,
                schema.sessionPins.workspaceId,
                schema.sessionPins.sessionId,
              ],
              set: {
                pinned: true,
                pinnedAt: new Date(),
                version: sql`${schema.sessionPins.version} + 1`,
              },
            })
            .returning();
          pin = inserted ?? null;
        } else if (existing.pinned !== input.pinned) {
          const [updated] = await tx
            .update(schema.sessionPins)
            .set({
              pinned: input.pinned,
              pinnedAt: input.pinned ? new Date() : null,
              version: sql`${schema.sessionPins.version} + 1`,
            })
            .where(
              and(
                eq(schema.sessionPins.workspaceId, input.workspaceId),
                eq(schema.sessionPins.subjectId, input.subjectId),
                eq(schema.sessionPins.sessionId, input.sessionId),
              ),
            )
            .returning();
          pin = updated ?? null;
        }
        const mcpServers = await sessionMcpServerMetadataForSessions(tx, input.workspaceId, [
          session.id,
        ]);
        return await mapSessionIfPresent(
          tx as unknown as Database,
          session,
          mcpServers.get(session.id) ?? [],
          mapSessionPin(pin),
          mapSessionAttention(session, pin),
          mapSessionArchive(pin),
        );
      }),
  );
}

/**
 * Idempotently update one member's explicit follow-up state. Route reads remain
 * side-effect free: a foreground client acknowledges its exact rendered event
 * frontier through this mutation, and later durable events remain unread.
 */
export async function setSessionAttention(
  db: Database,
  input: {
    workspaceId: string;
    subjectId: string;
    sessionId: string;
    unread?: boolean | undefined;
    acknowledgedThroughSequence?: number | undefined;
    activelyWorking?: boolean | undefined;
    expectedVersion?: number | undefined;
    /** See {@link PersonalWorkspaceOwnerException}. Absent means "no exception". */
    personalWorkspaceOwnerException?: PersonalWorkspaceOwnerException | undefined;
  },
): Promise<Session | null> {
  return await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (scopedDb) =>
      await writePersonalState(scopedDb, input, async (tx) => {
        await lockSessionPersonalStateExclusive(tx, input.workspaceId, input.subjectId);
        await requireSessionPersonalStateWriteAuthority(tx, input);

        const [storedSession] = await tx
          .select(sessionRowWithSkillsColumns)
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .limit(1);
        if (!storedSession) return null;
        const [session] = await canonicalSessionRowsFromEventCursors(tx, input.workspaceId, [
          storedSession,
        ]);
        if (!session) return null;

        const [existing] = await tx
          .select()
          .from(schema.sessionPins)
          .where(
            and(
              eq(schema.sessionPins.workspaceId, input.workspaceId),
              eq(schema.sessionPins.subjectId, input.subjectId),
              eq(schema.sessionPins.sessionId, input.sessionId),
            ),
          )
          .limit(1);
        const current = mapSessionAttention(session, existing);
        const currentAcknowledgedSequence = existing?.acknowledgedSequence ?? 0;
        const acknowledgedSequence =
          input.unread === undefined
            ? currentAcknowledgedSequence
            : input.unread
              ? -1
              : Math.max(
                  currentAcknowledgedSequence,
                  Math.min(
                    input.acknowledgedThroughSequence ?? session.lastSequence,
                    session.lastSequence,
                  ),
                );
        const desiredActivelyWorking = input.activelyWorking ?? current.activelyWorking;
        const manuallyUnreadThrough =
          input.unread === undefined
            ? (existing?.manuallyUnreadThrough ?? null)
            : input.unread
              ? session.lastSequence
              : null;
        if (
          acknowledgedSequence === currentAcknowledgedSequence &&
          manuallyUnreadThrough === (existing?.manuallyUnreadThrough ?? null) &&
          desiredActivelyWorking === current.activelyWorking
        ) {
          const mcpServers = await sessionMcpServerMetadataForSessions(tx, input.workspaceId, [
            session.id,
          ]);
          return await mapSessionIfPresent(
            tx as unknown as Database,
            session,
            mcpServers.get(session.id) ?? [],
            mapSessionPin(existing),
            current,
          );
        }
        if (
          input.expectedVersion !== undefined &&
          input.expectedVersion !== current.attentionVersion
        ) {
          throw new SessionAttentionVersionConflictError(current);
        }

        // A turn claim acknowledging a consumed child lifecycle notice advances
        // this same fence for this same subject without holding the personal
        // state fence above (it must not: membership removal takes that fence
        // BEFORE the workspace/session lock prefix a claim already owns). Marking
        // read must therefore never regress a fence that committed after the read
        // above. An explicit mark-unread is the one deliberate regression and
        // keeps its exact sentinel.
        const monotonicAcknowledgment = input.unread !== true;
        const acknowledgedSequenceWrite = monotonicAcknowledgment
          ? sql`greatest(${schema.sessionPins.acknowledgedSequence}, ${acknowledgedSequence})`
          : acknowledgedSequence;
        let state = existing ?? null;
        if (!existing) {
          const [inserted] = await tx
            .insert(schema.sessionPins)
            .values({
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              subjectId: input.subjectId,
              sessionId: input.sessionId,
              pinned: false,
              pinnedAt: null,
              version: 0,
              acknowledgedSequence,
              manuallyUnreadThrough,
              activelyWorking: desiredActivelyWorking,
              attentionVersion: 1,
              archiveVersion: 0,
            })
            .onConflictDoUpdate({
              target: [
                schema.sessionPins.subjectId,
                schema.sessionPins.workspaceId,
                schema.sessionPins.sessionId,
              ],
              set: {
                acknowledgedSequence: acknowledgedSequenceWrite,
                manuallyUnreadThrough,
                activelyWorking: desiredActivelyWorking,
                attentionVersion: sql`${schema.sessionPins.attentionVersion} + 1`,
              },
            })
            .returning();
          state = inserted ?? null;
        } else {
          const [updated] = await tx
            .update(schema.sessionPins)
            .set({
              acknowledgedSequence: acknowledgedSequenceWrite,
              manuallyUnreadThrough,
              activelyWorking: desiredActivelyWorking,
              attentionVersion: sql`${schema.sessionPins.attentionVersion} + 1`,
            })
            .where(
              and(
                eq(schema.sessionPins.workspaceId, input.workspaceId),
                eq(schema.sessionPins.subjectId, input.subjectId),
                eq(schema.sessionPins.sessionId, input.sessionId),
              ),
            )
            .returning();
          state = updated ?? null;
        }
        const mcpServers = await sessionMcpServerMetadataForSessions(tx, input.workspaceId, [
          session.id,
        ]);
        return await mapSessionIfPresent(
          tx as unknown as Database,
          session,
          mcpServers.get(session.id) ?? [],
          mapSessionPin(state),
          mapSessionAttention(session, state),
          mapSessionArchive(state),
        );
      }),
  );
}
