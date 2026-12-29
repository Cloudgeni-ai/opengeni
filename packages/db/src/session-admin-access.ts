import {
  MAX_SESSION_ADMIN_ACCESS_HOURS,
  Permission,
  resolveSessionUnattended,
  sessionMetadataUnattended,
  type SessionUnattendedSetting,
} from "@opengeni/contracts";
import { assertOrganizationAdministrationAuthority } from "./organization-administration-directory";
import { and, desc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";

import { nestedPostgresSqlState } from "./persistence-errors";
import { type Database, setSubjectRlsContext, withRlsContext } from "./database";
import * as schema from "./schema";
import { sentWithLimitedCredentialContext } from "./turn-initiator";
import { subjectHasLiveWorkspaceAuthorityInScope } from "./workspace-authority";

/**
 * Full access for agent sessions (migration 0691; stored as "admin access").
 * An organization allows it (off by default); any member then gives a session
 * they started themselves their own access for a number of hours or with no
 * time limit, and the agent there can do what that person can do, never more:
 * every action it runs is checked against the person's live access. Every use
 * goes through {@link resolveSessionAdminAuthority}, which re-checks the
 * allowance, the grant, its time limit and that the person still belongs to
 * the session's workspace. What a turn may do with it goes through
 * {@link resolveSessionAppActionAuthority}: only turns the person who gave it
 * caused run as them, so another member's message in the same shared chat
 * never does.
 *
 * A session can have full access in its own workspace instead (migration
 * 2282), under the same switch and with the same live checks: changes there
 * run without asking, and everything that reaches further asks. It is stored
 * apart, so a release that doesn't know it never reads it as access
 * everywhere. With both, access everywhere counts while it lasts.
 */
export type OrganizationAgentAdminAccess = {
  sessionAdminAccessAllowed: boolean;
  /** In-chat app actions, each change confirmed by the person (0971). On unless turned off. */
  chatActionsAllowed: boolean;
  updatedAt: string | null;
};

export type SessionAdminAccessGrant = {
  sessionId: string;
  grantedBySubjectId: string;
  grantedAt: string;
  /** When it ends by itself; null means no time limit. */
  expiresAt: string | null;
};

/** Raised when the organization does not allow admin access for sessions. */
export class SessionAdminAccessNotAllowedError extends Error {
  constructor() {
    super("This organization doesn't allow full access for agent sessions");
    this.name = "SessionAdminAccessNotAllowedError";
  }
}

/** Raised when the person no longer belongs to the session's workspace. */
export class SessionAdminAccessNotWorkspaceMemberError extends Error {
  constructor() {
    super("Only someone who can use this workspace can give a session their access");
    this.name = "SessionAdminAccessNotWorkspaceMemberError";
  }
}

/**
 * Raised when the session isn't the person's own: only a session someone
 * started themselves can be given their access, so nobody else's agent ever
 * acts as them.
 */
export class SessionAdminAccessNotOwnSessionError extends Error {
  constructor() {
    super("Only a session you started yourself can be given your access");
    this.name = "SessionAdminAccessNotOwnSessionError";
  }
}

export async function readAllowance(scopedDb: Database, accountId: string, lock = false) {
  const query = scopedDb
    .select()
    .from(schema.organizationAgentAdminAccess)
    .where(eq(schema.organizationAgentAdminAccess.accountId, accountId))
    .limit(1);
  const [row] = lock ? await query.for("update") : await query;
  return {
    sessionAdminAccessAllowed: row?.sessionAdminAccessAllowed ?? false,
    chatActionsAllowed: row?.chatActionsAllowed ?? true,
    updatedAt: row?.updatedAt.toISOString() ?? null,
  } satisfies OrganizationAgentAdminAccess;
}

/** Raises 42501 unless `subjectId` is an active owner or admin of the organization. */
async function assertOrganizationAdministrator(
  scopedDb: Database,
  organizationId: string,
  subjectId: string,
): Promise<void> {
  await setSubjectRlsContext(scopedDb, subjectId);
  await assertOrganizationAdministrationAuthority(scopedDb, organizationId, subjectId);
}

/**
 * Whether `subjectId` can give a session in `workspaceId` their access, and
 * whether a grant they gave still holds: they still belong to the workspace
 * (live), or they are an active owner or admin of the organization. Runs in
 * its own savepoint so a refused administrator check never aborts the caller.
 */
export async function canActInWorkspace(
  scopedDb: Database,
  input: { accountId: string; workspaceId: string; subjectId: string },
): Promise<boolean> {
  return await scopedDb.transaction(async (nested) => {
    await setSubjectRlsContext(nested, input.subjectId);
    if (await subjectHasLiveWorkspaceAuthorityInScope(nested, input)) return true;
    try {
      await nested.transaction(async (inner) => {
        await assertOrganizationAdministrator(inner, input.accountId, input.subjectId);
      });
      return true;
    } catch (error) {
      if (nestedPostgresSqlState(error) === "42501") return false;
      throw error;
    }
  });
}

/** Where a session's full access reaches: everywhere the person can, or its own workspace. */
export type SessionAccessReach = "everywhere" | "workspace";

/** The table that holds one reach; both have the same columns. */
function accessTable(reach: SessionAccessReach) {
  return reach === "everywhere" ? schema.sessionAdminAccess : schema.sessionWorkspaceAccess;
}

function mapGrant(
  row: Pick<
    typeof schema.sessionAdminAccess.$inferSelect,
    "sessionId" | "grantedBySubjectId" | "grantedAt" | "expiresAt"
  >,
): SessionAdminAccessGrant {
  return {
    sessionId: row.sessionId,
    grantedBySubjectId: row.grantedBySubjectId,
    grantedAt: row.grantedAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}

/** A grant still in effect: no time limit, or one not yet reached (database clock). */
function grantNotExpired(table: ReturnType<typeof accessTable>) {
  return or(isNull(table.expiresAt), gt(table.expiresAt, sql`now()`));
}

/** The session's grants of these reaches that are within their time limit, in one statement. */
async function readGrantsInTime(
  scopedDb: Database,
  reaches: readonly SessionAccessReach[],
  input: { workspaceId: string; sessionId: string },
): Promise<(SessionAdminAccessGrant & { reach: SessionAccessReach })[]> {
  const read = (reach: SessionAccessReach) => {
    const table = accessTable(reach);
    return scopedDb
      .select({
        reach: sql<SessionAccessReach>`${reach}::text`,
        sessionId: table.sessionId,
        grantedBySubjectId: table.grantedBySubjectId,
        grantedAt: table.grantedAt,
        expiresAt: table.expiresAt,
      })
      .from(table)
      .where(
        and(
          eq(table.sessionId, input.sessionId),
          eq(table.workspaceId, input.workspaceId),
          grantNotExpired(table),
        ),
      );
  };
  const [first, second] = reaches;
  if (!first) return [];
  const rows = second ? await read(first).unionAll(read(second)) : await read(first);
  return rows.map(({ reach, ...row }) => ({ reach, ...mapGrant(row) }));
}

/** One recorded grant of this reach, whether or not it still holds; or null. */
async function readGrant(
  scopedDb: Database,
  reach: SessionAccessReach,
  input: { workspaceId: string; sessionId: string },
  only: "any" | "not_expired",
): Promise<SessionAdminAccessGrant | null> {
  const table = accessTable(reach);
  const [row] = await scopedDb
    .select()
    .from(table)
    .where(
      and(
        eq(table.sessionId, input.sessionId),
        eq(table.workspaceId, input.workspaceId),
        ...(only === "not_expired" ? [grantNotExpired(table)] : []),
      ),
    )
    .limit(1);
  return row ? mapGrant(row) : null;
}

/** The organization's agent choices. Absent reads as full access off, in-chat actions on. */
export async function getOrganizationAgentAdminAccess(
  db: Database,
  accountId: string,
): Promise<OrganizationAgentAdminAccess> {
  return await withRlsContext(db, { accountId, workspaceId: null }, async (scopedDb) =>
    readAllowance(scopedDb, accountId),
  );
}

/**
 * Allow or stop full access for sessions, in-chat app actions, or both; an
 * omitted choice stays as it is. Only an owner or admin may change them.
 * Turning full access off also removes every session's full access (a trigger
 * removes access in a workspace, 2282), so turning it on again never silently
 * restores old grants.
 */
export async function setOrganizationAgentAdminAccess(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    sessionAdminAccessAllowed?: boolean | undefined;
    chatActionsAllowed?: boolean | undefined;
  },
): Promise<OrganizationAgentAdminAccess> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await assertOrganizationAdministrator(scopedDb, input.organizationId, input.actorSubjectId);
      const changes = {
        ...(input.sessionAdminAccessAllowed !== undefined
          ? { sessionAdminAccessAllowed: input.sessionAdminAccessAllowed }
          : {}),
        ...(input.chatActionsAllowed !== undefined
          ? { chatActionsAllowed: input.chatActionsAllowed }
          : {}),
      };
      await scopedDb
        .insert(schema.organizationAgentAdminAccess)
        .values({
          accountId: input.organizationId,
          ...changes,
          updatedBySubjectId: input.actorSubjectId,
        })
        .onConflictDoUpdate({
          target: schema.organizationAgentAdminAccess.accountId,
          set: {
            ...changes,
            updatedBySubjectId: input.actorSubjectId,
            updatedAt: new Date(),
          },
        });
      if (input.sessionAdminAccessAllowed === false) {
        await scopedDb
          .delete(schema.sessionAdminAccess)
          .where(eq(schema.sessionAdminAccess.accountId, input.organizationId));
      }
      return await readAllowance(scopedDb, input.organizationId);
    },
  );
}

/** The session's admin access as recorded; null when it has none. */
export async function getSessionAdminAccess(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<SessionAdminAccessGrant | null> {
  return await withRlsContext(db, { accountId: input.accountId, workspaceId: null }, (scopedDb) =>
    readGrant(scopedDb, "everywhere", input, "any"),
  );
}

/**
 * Give a session admin access as `actorSubjectId`, who must belong to the
 * session's workspace (or be an active owner or admin), in an organization
 * that allows it, on a session they started themselves, for `durationHours` hours or, when null, with no time limit.
 * Giving it again while it is on sets a new time limit from now; after it
 * ended by itself, it counts as given anew.
 *
 * `reach` "workspace" gives it in the session's own workspace only, instead of
 * any access everywhere the session had.
 */
export async function grantSessionAdminAccess(
  db: Database,
  input: GrantSessionAccessInput,
): Promise<SessionAdminAccessGrant> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: input.workspaceId },
    async (scopedDb) => await grantSessionAccessInScope(scopedDb, input),
  );
}

type GrantSessionAccessInput = {
  organizationId: string;
  workspaceId: string;
  sessionId: string;
  actorSubjectId: string;
  durationHours: number | null;
  reach?: SessionAccessReach;
};

async function grantSessionAccessInScope(
  scopedDb: Database,
  input: GrantSessionAccessInput,
): Promise<SessionAdminAccessGrant> {
  const table = accessTable(input.reach ?? "everywhere");
  const hours = input.durationHours;
  if (
    hours !== null &&
    (!Number.isInteger(hours) || hours < 1 || hours > MAX_SESSION_ADMIN_ACCESS_HOURS)
  ) {
    throw new RangeError(
      `Admin access lasts 1 to ${MAX_SESSION_ADMIN_ACCESS_HOURS} hours, or has no time limit`,
    );
  }
  const expiresAt = hours === null ? null : sql`now() + make_interval(hours => ${hours}::int)`;
  if (
    !(await canActInWorkspace(scopedDb, {
      accountId: input.organizationId,
      workspaceId: input.workspaceId,
      subjectId: input.actorSubjectId,
    }))
  ) {
    throw new SessionAdminAccessNotWorkspaceMemberError();
  }
  const allowance = await readAllowance(scopedDb, input.organizationId, true);
  if (!allowance.sessionAdminAccessAllowed) throw new SessionAdminAccessNotAllowedError();
  const [own] = await scopedDb
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.id, input.sessionId),
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.accountId, input.organizationId),
        eq(schema.sessions.createdByKind, "subject"),
        eq(schema.sessions.createdBySubjectId, input.actorSubjectId),
      ),
    )
    .limit(1);
  if (!own) throw new SessionAdminAccessNotOwnSessionError();
  if (input.reach === "workspace") {
    await scopedDb
      .delete(schema.sessionAdminAccess)
      .where(eq(schema.sessionAdminAccess.sessionId, input.sessionId));
  }
  const [row] = await scopedDb
    .insert(table)
    .values({
      sessionId: input.sessionId,
      accountId: input.organizationId,
      workspaceId: input.workspaceId,
      grantedBySubjectId: input.actorSubjectId,
      expiresAt,
    })
    .onConflictDoUpdate({
      target: table.sessionId,
      set: {
        expiresAt,
        grantedBySubjectId: input.actorSubjectId,
        grantedAt: sql`case
          when ${table.expiresAt} is not null
            and ${table.expiresAt} <= now()
          then now()
          else ${table.grantedAt}
        end`,
      },
    })
    .returning();
  if (!row) throw new Error("session admin access could not be recorded");
  return mapGrant(row);
}

/**
 * Hold the organization's setting still for the rest of this transaction, before
 * it locks a session: the order in which access is given and turned off.
 */
export async function lockSessionAccessAllowance(tx: Database, accountId: string): Promise<void> {
  await readAllowance(tx, accountId, true);
}

/**
 * Give a session full access in its workspace, without a time limit, inside the
 * transaction that records what the person approved with it: by the same rules as
 * {@link grantSessionAdminAccess}, which throw, so that neither is left. Access
 * everywhere that is on already covers it and stays. Do this last: it sets the
 * person as the transaction's subject.
 */
export async function grantSessionWorkspaceAccessInTransaction(
  tx: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; actorSubjectId: string },
): Promise<void> {
  const [everywhere] = await readGrantsInTime(tx, ["everywhere"], input);
  if (everywhere) return;
  await grantSessionAccessInScope(tx, {
    organizationId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    actorSubjectId: input.actorSubjectId,
    durationHours: null,
    reach: "workspace",
  });
}

/**
 * End a session's full access, everywhere and in its workspace. Returns whether
 * it had any. `endedOnly` removes only access past its time limit, which is
 * how the person dismisses that their chat says so.
 */
export async function revokeSessionAdminAccess(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; endedOnly?: boolean },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: null },
    async (scopedDb) => {
      let removed = 0;
      for (const reach of ["everywhere", "workspace"] as const) {
        const table = accessTable(reach);
        const rows = await scopedDb
          .delete(table)
          .where(
            and(
              eq(table.sessionId, input.sessionId),
              eq(table.workspaceId, input.workspaceId),
              ...(input.endedOnly ? [lte(table.expiresAt, sql`now()`)] : []),
            ),
          )
          .returning({ sessionId: table.sessionId });
        removed += rows.length;
      }
      return removed > 0;
    },
  );
}

/** A grant in effect: the person whose access the session uses, since when and until when. */
export type SessionAccessAuthority = {
  subjectId: string;
  grantedAt: string;
  expiresAt: string | null;
};
export type SessionAccessAuthorities = Record<SessionAccessReach, SessionAccessAuthority | null>;

/**
 * The person whose access this session uses right now, or null. Live on every
 * call: the organization must still allow it, the grant must still exist and
 * be within its time limit, and the person who gave it must still belong to
 * the session's workspace (or be an active owner or admin).
 *
 * This describes the session (its grant state and tool listing), not a turn:
 * anything acting for a turn uses {@link resolveSessionAppActionAuthority}.
 */
export async function resolveSessionAdminAuthority(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<SessionAccessAuthority | null> {
  return (await resolveGrantsInEffect(db, input, ["everywhere"])).everywhere;
}

/**
 * The person whose access this session uses in its own workspace right now, or
 * null, checked live in the same way. It never stands for access everywhere:
 * a caller that can't tell the two apart must keep to the one above.
 */
export async function resolveSessionWorkspaceAuthority(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<SessionAccessAuthority | null> {
  return (await resolveGrantsInEffect(db, input, ["workspace"])).workspace;
}

/** Both of the above, in one transaction, for a caller that needs to tell them apart. */
export async function resolveSessionAccessAuthorities(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<SessionAccessAuthorities> {
  return await resolveGrantsInEffect(db, input, ["everywhere", "workspace"]);
}

async function resolveGrantsInEffect(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
  reaches: readonly SessionAccessReach[],
): Promise<SessionAccessAuthorities> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: null },
    async (scopedDb) => {
      const inEffect: SessionAccessAuthorities = { everywhere: null, workspace: null };
      const allowance = await readAllowance(scopedDb, input.accountId);
      if (!allowance.sessionAdminAccessAllowed) return inEffect;
      // Whether each person who gave one still belongs here, asked once each.
      const belongs = new Map<string, boolean>();
      for (const { reach, ...grant } of await readGrantsInTime(scopedDb, reaches, input)) {
        const subjectId = grant.grantedBySubjectId;
        if (!belongs.has(subjectId))
          belongs.set(
            subjectId,
            await canActInWorkspace(scopedDb, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              subjectId,
            }),
          );
        if (belongs.get(subjectId))
          inEffect[reach] = {
            subjectId,
            grantedAt: grant.grantedAt,
            expiresAt: grant.expiresAt,
          };
      }
      return inEffect;
    },
  );
}

/**
 * What a viewer needs to show and change a session's admin access: whether
 * the organization allows it, the grant while it is within its time limit,
 * whether it is in effect right now, whether the viewer started this
 * session, and whether they are an owner or admin (who may end anyone's).
 */
export async function getSessionAdminAccessView(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; viewerSubjectId: string },
): Promise<{
  allowed: boolean;
  grant: SessionAdminAccessGrant | null;
  active: boolean;
  /** The same for full access in the session's own workspace. */
  workspaceGrant: SessionAdminAccessGrant | null;
  workspaceActive: boolean;
  /** Access the viewer gave that reached its time limit lately; see readEnded. */
  ended: { reach: SessionAccessReach; endedAt: string } | null;
  viewerStartedSession: boolean;
  viewerIsAdministrator: boolean;
}> {
  const [authorities, details] = await Promise.all([
    resolveSessionAccessAuthorities(db, input),
    withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) => {
        const allowance = await readAllowance(scopedDb, input.accountId);
        const grant = await readGrant(scopedDb, "everywhere", input, "not_expired");
        const workspaceGrant = await readGrant(scopedDb, "workspace", input, "not_expired");
        const [session] = await scopedDb
          .select({
            createdByKind: schema.sessions.createdByKind,
            createdBySubjectId: schema.sessions.createdBySubjectId,
          })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.id, input.sessionId),
              eq(schema.sessions.workspaceId, input.workspaceId),
            ),
          )
          .limit(1);
        let viewerIsAdministrator = true;
        try {
          await scopedDb.transaction(async (nested) => {
            await assertOrganizationAdministrator(nested, input.accountId, input.viewerSubjectId);
          });
        } catch (error) {
          if (nestedPostgresSqlState(error) !== "42501") throw error;
          viewerIsAdministrator = false;
        }
        return {
          allowed: allowance.sessionAdminAccessAllowed,
          grant,
          workspaceGrant,
          ended: allowance.sessionAdminAccessAllowed ? await readEnded(scopedDb, input) : null,
          viewerStartedSession:
            session?.createdByKind === "subject" &&
            session.createdBySubjectId === input.viewerSubjectId,
          viewerIsAdministrator,
        };
      },
    ),
  ]);
  const active = authorities.everywhere !== null;
  const workspaceActive = authorities.workspace !== null;
  // Nothing to say while the session still has at least what ended.
  const replaced = active || (workspaceActive && details.ended?.reach === "workspace");
  return { ...details, ended: replaced ? null : details.ended, active, workspaceActive };
}

/**
 * The latest full access the viewer gave this session that reached its time
 * limit in the last seven days, so their chat can say that it ended. The row
 * stays until they dismiss it, give access again or the session is removed.
 */
async function readEnded(
  scopedDb: Database,
  input: { workspaceId: string; sessionId: string; viewerSubjectId: string },
): Promise<{ reach: SessionAccessReach; endedAt: string } | null> {
  let latest: { reach: SessionAccessReach; endedAt: string } | null = null;
  for (const reach of ["everywhere", "workspace"] as const) {
    const table = accessTable(reach);
    const [row] = await scopedDb
      .select({ expiresAt: table.expiresAt })
      .from(table)
      .where(
        and(
          eq(table.sessionId, input.sessionId),
          eq(table.workspaceId, input.workspaceId),
          eq(table.grantedBySubjectId, input.viewerSubjectId),
          lte(table.expiresAt, sql`now()`),
          gt(table.expiresAt, sql`now() - interval '7 days'`),
        ),
      )
      .limit(1);
    const endedAt = row?.expiresAt?.toISOString();
    if (endedAt && (!latest || endedAt > latest.endedAt)) latest = { reach, endedAt };
  }
  return latest;
}

type TurnCause = {
  createdByKind: string;
  parentSessionId: string | null;
  source: string;
  initiatorKind: string;
  initiatorSubjectId: string;
  initiatorContext: Record<string, unknown>;
  initiatingHumanSubjectId: string | null;
  /** A schedule's run, or a session set to work without a person: nobody is asked there. */
  nobodyAnswers: boolean;
  frozen: {
    subjectId: string;
    changes: string;
    permissions: string[];
  } | null;
};

/** A turn of this session with who caused it and its frozen app-action grant, or null. */
async function readTurnCause(
  scopedDb: Database,
  input: { workspaceId: string; sessionId: string; turnId: string },
): Promise<TurnCause | null> {
  const [row] = await scopedDb
    .select({
      createdByKind: schema.sessions.createdByKind,
      parentSessionId: schema.sessions.parentSessionId,
      source: schema.sessionTurns.source,
      initiatorKind: schema.sessionTurns.initiatorKind,
      initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
      initiatorContext: schema.sessionTurns.initiatorContext,
      initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
      // As scheduledTurnMcpServerIds reads it (core).
      scheduled: sql<boolean>`coalesce(jsonb_typeof(${schema.sessionTurns.metadata} -> 'scheduledEffectiveMcpServerIds') = 'array', false)`,
      unattendedSetting: schema.sessions.unattendedSetting,
      sessionMetadata: schema.sessions.metadata,
      forkedFromSessionId: schema.sessions.forkedFromSessionId,
    })
    .from(schema.sessionTurns)
    .innerJoin(schema.sessions, eq(schema.sessions.id, schema.sessionTurns.sessionId))
    .where(
      and(
        eq(schema.sessionTurns.id, input.turnId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessions.workspaceId, input.workspaceId),
      ),
    )
    .limit(1);
  if (!row) return null;
  const [frozen] = await scopedDb
    .select({
      subjectId: schema.sessionTurnAppActionGrants.subjectId,
      changes: schema.sessionTurnAppActionGrants.changes,
      permissions: schema.sessionTurnAppActionGrants.permissions,
    })
    .from(schema.sessionTurnAppActionGrants)
    .where(
      and(
        eq(schema.sessionTurnAppActionGrants.turnId, input.turnId),
        eq(schema.sessionTurnAppActionGrants.workspaceId, input.workspaceId),
      ),
    )
    .limit(1);
  const { scheduled, unattendedSetting, sessionMetadata, forkedFromSessionId, ...cause } = row;
  const nobodyAnswers =
    scheduled ||
    resolveSessionUnattended({
      setting: (unattendedSetting as SessionUnattendedSetting | null) ?? null,
      createdUnattended: sessionMetadataUnattended(sessionMetadata),
      forked: forkedFromSessionId !== null,
    });
  return { ...cause, nobodyAnswers, frozen: frozen ?? null };
}

/** A message a person sent themselves (not a schedule, goal, inbox or other continuation). */
function sentByPerson(turn: TurnCause): boolean {
  return turn.initiatorKind === "subject" && (turn.source === "user" || turn.source === "api");
}

/**
 * The person who caused this turn, as far as full access is concerned: for a
 * person's message, its sender, when the grant frozen with it is theirs; for
 * any other turn (a schedule, a goal, an inbox delivery, another agent's
 * message), the causal person recorded when it was accepted. Null when nobody
 * is recorded (a workspace key, a service, pure service work), and when the
 * work came from a credential limited to selected workspaces: full access
 * reaches further than that credential was given.
 */
function turnCausalPerson(turn: TurnCause): string | null {
  if (sentWithLimitedCredentialContext(turn.initiatorContext)) return null;
  if (sentByPerson(turn)) {
    return turn.frozen?.subjectId === turn.initiatorSubjectId ? turn.initiatorSubjectId : null;
  }
  return turn.initiatingHumanSubjectId?.trim() || null;
}

/**
 * Whether a session lists the app-action tools: it is one a person started
 * themselves (not a child or service session). Fixed for the session's life,
 * so its tool list never changes because of it.
 */
export async function sessionStartedByPerson(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<boolean> {
  return (await sessionToolFacts(db, input)).startedByPerson;
}

/**
 * Facts fixed for a session's life that shape its Opengeni tools, read
 * together from its row: whether a person started it themselves, and its
 * guided setup record (`metadata.agentSetup`, under its key so
 * `agentSetupRecordOf` reads it; null without one).
 */
export async function sessionToolFacts(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<{
  startedByPerson: boolean;
  /** The chat whose agent started it; null for a top-level chat. */
  parentSessionId: string | null;
  /** The top-level chat it is under, or it itself; null when the chat is gone. */
  rootSessionId: string | null;
  workspaceSettings: unknown;
  agentSetup: { agentSetup: unknown } | null;
}> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [session] = await scopedDb
        .select({
          createdByKind: schema.sessions.createdByKind,
          parentSessionId: schema.sessions.parentSessionId,
          rootSessionId: schema.sessions.rootSessionId,
          workspaceSettings: schema.workspaces.settings,
          agentSetup: sql<unknown>`${schema.sessions.metadata} -> 'agentSetup'`,
        })
        .from(schema.sessions)
        .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.sessions.workspaceId))
        .where(
          and(
            eq(schema.sessions.id, input.sessionId),
            eq(schema.sessions.workspaceId, input.workspaceId),
          ),
        )
        .limit(1);
      return {
        startedByPerson: session?.createdByKind === "subject" && session.parentSessionId === null,
        parentSessionId: session?.parentSessionId ?? null,
        rootSessionId: session?.rootSessionId ?? null,
        workspaceSettings: session?.workspaceSettings ?? null,
        agentSetup:
          session?.agentSetup !== null && session?.agentSetup !== undefined
            ? { agentSetup: session.agentSetup }
            : null,
      };
    },
  );
}

/** Why an app action can't run as anyone in this turn. */
export type SessionAppActionUnavailableReason =
  | "organization_off"
  | "not_person_session"
  | "no_person_present"
  | "not_signed_in_person"
  | "not_member";

/**
 * What one turn's message may do through app actions, frozen when the message
 * is accepted and never changed: who sent it, whether they can confirm changes
 * from where they sent it, and the most it may do (their own access then).
 */
export type TurnAppActionGrant = {
  subjectId: string;
  /**
   * `confirm`: each change runs after this person confirms it in the chat
   * (signed in to the app itself, or an embed whose host opted in).
   * `none`: reads only (any other embed or integration).
   */
  changes: "confirm" | "none";
  permissions: readonly Permission[];
};

/** Record a turn's frozen app-action grant, inside the transaction that accepts its message. */
export async function recordTurnAppActionGrant(
  tx: Database,
  input: { accountId: string; workspaceId: string; turnId: string; grant: TurnAppActionGrant },
): Promise<void> {
  await tx
    .insert(schema.sessionTurnAppActionGrants)
    .values({
      turnId: input.turnId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.grant.subjectId,
      changes: input.grant.changes,
      permissions: [...new Set(input.grant.permissions)],
    })
    .onConflictDoNothing({ target: schema.sessionTurnAppActionGrants.turnId });
}

/** One turn's frozen app-action grant when it is `subjectId`'s, inside the caller's transaction. */
export async function readTurnAppActionGrant(
  tx: Database,
  input: { workspaceId: string; turnId: string; subjectId: string },
): Promise<TurnAppActionGrant | null> {
  const grants = schema.sessionTurnAppActionGrants;
  const [row] = await tx
    .select({
      subjectId: grants.subjectId,
      changes: grants.changes,
      permissions: grants.permissions,
    })
    .from(grants)
    .where(
      and(
        eq(grants.turnId, input.turnId),
        eq(grants.workspaceId, input.workspaceId),
        eq(grants.subjectId, input.subjectId),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    subjectId: row.subjectId,
    changes: row.changes === "confirm" ? "confirm" : "none",
    permissions: row.permissions.flatMap((value) => {
      const parsed = Permission.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    }),
  };
}

/**
 * What one person's sign-in could do in this workspace when they last sent a
 * message to this chat (the frozen grants above, whatever the organization
 * allows through app actions): the same effective access their chat shows,
 * narrowed by an embed's token and including their own workspace. This
 * turn's own grant when they sent its message; otherwise, for a turn the
 * platform started for them (a wake-up, a child's result, a goal
 * continuation), their latest message's grant in the same chat. `null` when
 * they never sent one here.
 */
export async function readTurnSenderAccess(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    subjectId: string;
  },
): Promise<{ permissions: Permission[] } | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const grants = schema.sessionTurnAppActionGrants;
      const [frozen] = await scopedDb
        .select({ permissions: grants.permissions })
        .from(grants)
        .innerJoin(schema.sessionTurns, eq(schema.sessionTurns.id, grants.turnId))
        .where(
          and(
            eq(grants.workspaceId, input.workspaceId),
            eq(grants.subjectId, input.subjectId),
            eq(schema.sessionTurns.workspaceId, input.workspaceId),
            eq(schema.sessionTurns.sessionId, input.sessionId),
          ),
        )
        // This turn's own grant first, then the latest message's.
        .orderBy(sql`${grants.turnId} = ${input.turnId} desc`, desc(grants.createdAt))
        .limit(1);
      if (!frozen) return null;
      return {
        permissions: frozen.permissions.flatMap((value) => {
          const parsed = Permission.safeParse(value);
          return parsed.success ? [parsed.data] : [];
        }),
      };
    },
  );
}

/**
 * As whom an app action in this turn runs, checked live on every call:
 *
 * - `full_access`: the session has full access and this turn is one the
 *   person who gave it caused: their own message (with the grant frozen with
 *   it theirs), or a continuation whose recorded causal person is them. That
 *   person, with everything they can do, no confirmation. `sentByPerson`
 *   marks their own message, for a change that needs them present. A turn
 *   someone else caused continues below exactly as without full access.
 * - `workspace_access`: the session has full access in its own workspace and
 *   the person who gave it caused this turn, as above. They run as that person
 *   too, but only what stays in the workspace (`workspaceAccessDecision` in the
 *   contracts) runs without asking; anything else needs their confirmation.
 *   `canConfirm` says whether they can give one: not when the organization
 *   turned confirmations off, in a schedule's run or a session set to work
 *   without them, nor for a message they sent from an embed that can't confirm
 *   changes.
 * - `confirm`: the person who sent this turn's message, in a session a person
 *   started, in an organization that allows in-chat actions, from where they
 *   can confirm (see {@link TurnAppActionGrant}). Reads run; each change runs
 *   only after that same person confirms it in the chat.
 * - `read_only`: the same, from an embed or integration that can't confirm
 *   changes; reads run, changes never do.
 * - `unavailable`: nobody; scheduled, goal and other unattended turns, child
 *   and service sessions gain nothing.
 *
 * `confirm` and `read_only` carry the turn's frozen permissions: an action
 * never runs with more than the sender's own access when they sent it, and
 * each route still checks their live access.
 */
export async function resolveSessionAppActionAuthority(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<
  | { kind: "full_access"; subjectId: string; sentByPerson?: true }
  | { kind: "workspace_access"; subjectId: string; canConfirm: boolean }
  | { kind: "confirm" | "read_only"; subjectId: string; permissions: Permission[] }
  | { kind: "unavailable"; reason: SessionAppActionUnavailableReason }
> {
  return await resolveTurnAppActionAuthority(
    db,
    input,
    await resolveSessionAccessAuthorities(db, input),
  );
}

/**
 * How the session's app-action changes run, for telling the model: the
 * session's own full access whoever caused this turn, else whether the person
 * of this turn can confirm them. It grants nothing; every call is still
 * checked with {@link resolveSessionAppActionAuthority}.
 */
export async function resolveSessionPermissionMode(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<"full_access" | "workspace_access" | "approvals" | "nobody_confirms"> {
  const given = await resolveSessionAccessAuthorities(db, input);
  if (given.everywhere) return "full_access";
  if (given.workspace) return "workspace_access";
  const turn = await resolveTurnAppActionAuthority(db, input, given);
  return turn.kind === "confirm" ? "approvals" : "nobody_confirms";
}

/**
 * The person who both gave this session full access and sent this turn's
 * message themselves, or null. Narrower than `full_access` above, which also
 * covers that person's schedules, goals and other continuations: use it where
 * a change that reaches beyond the chat needs them present. Full access in the
 * session's workspace never counts: such a change reaches further than it.
 */
export async function resolveSentTurnFullAccess(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<string | null> {
  const full = await resolveSessionAdminAuthority(db, input);
  if (!full) return null;
  const turn = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => readTurnCause(scopedDb, input),
  );
  return turn && sentByPerson(turn) && turnCausalPerson(turn) === full.subjectId
    ? full.subjectId
    : null;
}

async function resolveTurnAppActionAuthority(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
  given: SessionAccessAuthorities,
): ReturnType<typeof resolveSessionAppActionAuthority> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const turn = await readTurnCause(scopedDb, input);
      const causedBy = turn ? turnCausalPerson(turn) : null;
      const { everywhere: full, workspace } = given;
      if (full && turn && causedBy === full.subjectId) {
        return {
          kind: "full_access",
          subjectId: full.subjectId,
          ...(sentByPerson(turn) ? { sentByPerson: true as const } : {}),
        } as const;
      }
      const allowance = await readAllowance(scopedDb, input.accountId);
      if (workspace && turn && causedBy === workspace.subjectId) {
        return {
          kind: "workspace_access",
          subjectId: workspace.subjectId,
          canConfirm:
            allowance.chatActionsAllowed &&
            !turn.nobodyAnswers &&
            (!sentByPerson(turn) || turn.frozen?.changes === "confirm"),
        } as const;
      }
      if (!allowance.chatActionsAllowed) {
        return { kind: "unavailable", reason: "organization_off" } as const;
      }
      if (!turn || turn.createdByKind !== "subject" || turn.parentSessionId !== null) {
        return { kind: "unavailable", reason: "not_person_session" } as const;
      }
      // Only a message a person sent; schedules, goals, inbox and other
      // continuations run with nobody there to confirm anything.
      if (!sentByPerson(turn)) {
        return { kind: "unavailable", reason: "no_person_present" } as const;
      }
      const { frozen } = turn;
      // No frozen grant: an API key, a service, or a message accepted before
      // this existed. Nobody signed in to act for.
      if (!frozen || frozen.subjectId !== turn.initiatorSubjectId) {
        return { kind: "unavailable", reason: "not_signed_in_person" } as const;
      }
      if (
        !(await canActInWorkspace(scopedDb, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: turn.initiatorSubjectId,
        }))
      ) {
        return { kind: "unavailable", reason: "not_member" } as const;
      }
      return {
        kind: frozen.changes === "confirm" ? "confirm" : "read_only",
        subjectId: turn.initiatorSubjectId,
        permissions: frozen.permissions.flatMap((value) => {
          const parsed = Permission.safeParse(value);
          return parsed.success ? [parsed.data] : [];
        }),
      } as const;
    },
  );
}

/**
 * The saved arguments of app-action changes `subjectId` confirmed in the chat
 * that this attempt is running right now: approved by that person while signed
 * in where a change may be confirmed (the app itself, or an embed the
 * deployment opted in), and marked as executing by this exact attempt. An
 * Allow sent with a key, a chat integration button or another token carrying
 * the same identity confirms nothing. The API runs a change without full access
 * only when its arguments are one of these.
 */
export async function listConfirmedAppActionChanges(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    subjectId: string;
    toolName: string;
  },
): Promise<string[]> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .select({ reviewArguments: schema.connectorActionRequests.reviewArguments })
        .from(schema.connectorActionRequests)
        .where(
          and(
            eq(schema.connectorActionRequests.workspaceId, input.workspaceId),
            eq(schema.connectorActionRequests.sessionId, input.sessionId),
            eq(schema.connectorActionRequests.turnId, input.turnId),
            eq(schema.connectorActionRequests.executionAttemptId, input.attemptId),
            eq(schema.connectorActionRequests.serverId, "opengeni"),
            eq(schema.connectorActionRequests.toolName, input.toolName),
            eq(schema.connectorActionRequests.status, "executing"),
            eq(schema.connectorActionRequests.decision, "approve"),
            eq(schema.connectorActionRequests.decisionBySubjectId, input.subjectId),
            eq(schema.connectorActionRequests.decisionByKind, "human"),
            eq(schema.connectorActionRequests.decisionBySignedInPerson, true),
          ),
        );
      return rows.flatMap((row) => (row.reviewArguments === null ? [] : [row.reviewArguments]));
    },
  );
}
