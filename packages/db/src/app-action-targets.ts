import {
  APP_ACTION_ROUTE_TARGET,
  appActionCallPathIds,
  type AppActionTarget,
  type AppActionTargets,
} from "@opengeni/contracts/app-actions";
import { connectionAccountLabel } from "@opengeni/contracts/connection-account-label";
import {
  personalInstructionChangeText,
  type PersonalInstructionChange,
  type ToolReviewContext,
} from "@opengeni/contracts";
import { scheduleSummary, targetDay, targetMoment } from "@opengeni/contracts/target-wording";
import { CONSOLE_TEST_CHAT_SUBJECT_PREFIX } from "@opengeni/contracts/organization-agents";
import { sessionTitleIsPending } from "@opengeni/contracts/session-titles";
import { and, eq, isNull, or, sql, type AnyColumn } from "drizzle-orm";
import {
  rawRows,
  setSubjectRlsContext,
  withAccountRls,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
  type Database,
} from "./database";
import { connectionSubjectVisibility } from "./connection-metadata";
import { withSessionRlsActorContext } from "./database/actor-context";
import { fileReadableById } from "./file-read-authority";
import { getRig } from "./rigs/rigs";
import { getManagedUserProfilesByIds } from "./workspaces/people";
import { listOrganizationMcpConnections } from "./mcp-oauth";
import { getSessionCreator } from "./console-roles";
import { findOrgAgentTestWorkspace, getOrgAgent } from "./organization-agents";
import {
  getOrganizationInvitationForAdministration,
  listOrganizationMembers,
  listSelfOrganizationMemberships,
} from "./organization-membership-lifecycle";
import { accountPermissionsForOrganizationRole } from "./organization-role-permissions";
import {
  getPersonalInstructionChange,
  PersonalInstructionNotFoundError,
} from "./personal-instructions";
import { membershipOutsidePersonalWorkspace } from "./personal-workspace-membership";
import { readPrivateSubject } from "./private-subject";
import { readAntigravityAccounts } from "./subscription-core-antigravity";
import { readCursorAccounts } from "./subscription-core-cursor";
import { getOwnTeamsLink, getWorkspaceTeamsInstallation } from "./teams-conversations";
import { getVault, getVaultItem, VaultError, type VaultDbContext } from "./vaults";
import { normalizeWorkspaceMembershipPermissions } from "./workspace-membership-permissions";
import * as schema from "./schema";

/**
 * What an app action changes, read from Opengeni's own records when its
 * approval is prepared, so the card can name it ("Remove the Gmail connection
 * for anna@example.com?"). Only ids from the call's path are looked up, only
 * in the chat's own organization, and as the person the chat acts for: what
 * they can't see stays unresolved, never someone else's name, and "not found"
 * follows only a lookup that sees what they see. Nothing
 * the agent wrote becomes a name. A lookup that fails leaves the id
 * unresolved, so the card keeps its plain wording instead of guessing.
 */
export async function resolveAppActionTargets(
  db: Database,
  scope: {
    accountId: string;
    /** The chat's workspace, where the person is known to act. */
    workspaceId: string;
    /** The person the chat acts for; nothing is read without one. */
    subjectId: string | null;
    /** Told about a lookup that failed; its id stays unresolved. */
    onLookupError?: (error: unknown, parameter: string) => void;
    /** How long one lookup may take before the card asks without it. */
    timeoutMs?: number;
    /**
     * False reads only whether the target is there for this person, and its
     * version: not the values an approval compares, some of them large.
     */
    values?: boolean;
    /** Read only this path parameter's target. */
    only?: string;
  },
  args: unknown,
): Promise<AppActionTargets> {
  const call = appActionCallPathIds(args, scope.workspaceId);
  const subjectId = scope.subjectId;
  if (!call || !subjectId) return {};
  const segments = call.entry.path.split("/");
  // Read live, once per call, as the API's routes read them: a turn's frozen
  // permissions can imply account:admin for a workspace admin.
  let role: Promise<LiveMembership> | undefined;
  const organizationMembership = () =>
    (role ??= liveOrganizationMembership(db, scope.accountId, subjectId).catch((error: unknown) => {
      scope.onLookupError?.(error, "organizationRole");
      return { permissions: [], personalWorkspaceId: null, inactive: true };
    }));
  const memberships = new Map<string, Promise<readonly string[] | null>>();
  const workspacePermissions = (workspaceId: string) => {
    let read = memberships.get(workspaceId);
    if (!read) {
      read = membershipPermissions(db, scope.accountId, workspaceId, subjectId);
      memberships.set(workspaceId, read);
    }
    return read;
  };
  // Someone whose organization membership is suspended or ended has no live
  // workspace authority, as the API reads it: nothing is named for them.
  if ((await organizationMembership()).inactive) return {};
  const found = await Promise.all(
    [
      ...Object.entries(call.ids),
      ...(ROUTE_LOOKUPS[routeWords(segments)] ? [[APP_ACTION_ROUTE_TARGET, ""] as const] : []),
    ].map(async ([parameter, id]) => {
      // The chat's own workspace reads as "this workspace"; nothing to look up.
      if (parameter === "workspaceId" && id === scope.workspaceId) return null;
      if (scope.only !== undefined && parameter !== scope.only) return null;
      const lookup =
        parameter === APP_ACTION_ROUTE_TARGET
          ? ROUTE_LOOKUPS[routeWords(segments)]
          : lookupFor(segments, parameter);
      if (!lookup) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const target = await Promise.race([
          lookup({
            db,
            accountId: scope.accountId,
            chatWorkspaceId: scope.workspaceId,
            subjectId,
            organizationMembership,
            workspacePermissions,
            ids: call.ids,
            id,
            segments,
            organization: segments[2] === "organizations",
            values: scope.values !== false,
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`the ${parameter} lookup took too long`)),
              scope.timeoutMs ?? LOOKUP_TIMEOUT_MS,
            );
          }),
        ]);
        return [parameter, target] as const;
      } catch (error) {
        if (!(error instanceof Unresolved)) scope.onLookupError?.(error, parameter);
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return Object.fromEntries(found.filter((entry) => entry !== null));
}

const LOOKUP_TIMEOUT_MS = 3_000;

type LiveMembership = {
  /** The account permissions their active role holds, right now. */
  permissions: readonly string[];
  /** Their own Personal workspace in this organization. */
  personalWorkspaceId: string | null;
  /** Their membership exists but isn't active (suspended, ended), or couldn't be read. */
  inactive: boolean;
};

/** The person's active membership in the chat's organization, right now. */
async function liveOrganizationMembership(
  db: Database,
  accountId: string,
  subjectId: string,
): Promise<LiveMembership> {
  const memberships = (await listSelfOrganizationMemberships(db, subjectId)).filter(
    (candidate) => candidate.organizationId === accountId,
  );
  const membership = memberships.find((candidate) => candidate.status === "active");
  return membership
    ? {
        permissions: accountPermissionsForOrganizationRole(membership.role),
        personalWorkspaceId: membership.personalWorkspaceId ?? null,
        inactive: false,
      }
    : { permissions: [], personalWorkspaceId: null, inactive: memberships.length > 0 };
}

/**
 * The person's permissions in a workspace, as the API's workspace grant reads
 * them (its membership's permissions, never its role label), or null for
 * someone who isn't a member. A row in a Personal workspace is not membership
 * (migration 1159): the owner reaches it only through their pointer.
 */
async function membershipPermissions(
  db: Database,
  accountId: string,
  workspaceId: string,
  subjectId: string,
): Promise<readonly string[] | null> {
  return await withAccountRls(db, accountId, async (scoped) => {
    const [found] = await scoped
      .select({ permissions: schema.workspaceMemberships.permissions })
      .from(schema.workspaceMemberships)
      .where(
        and(
          eq(schema.workspaceMemberships.accountId, accountId),
          eq(schema.workspaceMemberships.workspaceId, workspaceId),
          eq(schema.workspaceMemberships.subjectId, subjectId),
          membershipOutsidePersonalWorkspace(),
        ),
      )
      .limit(1);
    return found ? normalizeWorkspaceMembershipPermissions(found.permissions) : null;
  });
}

/** As hasPermission reads a person's grant: the permission itself, or workspace:admin. */
function holds(permissions: readonly string[] | null, permission: string): boolean {
  return Boolean(permissions?.includes(permission) || permissions?.includes("workspace:admin"));
}

/**
 * The lookup can't read this as the person (no workspace in the route, a
 * workspace they don't act in, an organization record without admin), so the
 * id stays unresolved and the card keeps its plain wording: never a name they
 * couldn't see, and never "not found" for something that may exist.
 */
class Unresolved extends Error {}
function unresolved(): never {
  throw new Unresolved("unresolved");
}

type LookupContext = {
  db: Database;
  accountId: string;
  /** The chat's own workspace. */
  chatWorkspaceId: string;
  subjectId: string;
  /** Their membership in the chat's organization, from their live role. */
  organizationMembership: () => Promise<LiveMembership>;
  /** Their permissions in a workspace, from its membership; null when they aren't a member. */
  workspacePermissions: (workspaceId: string) => Promise<readonly string[] | null>;
  /** Every path id of the call, by parameter. */
  ids: Record<string, string>;
  /** The id this lookup resolves. */
  id: string;
  /** The call's route, split at "/" ("", "v1", "workspaces", ":workspaceId", …). */
  segments: readonly string[];
  /** The route lives under /v1/organizations/:organizationId. */
  organization: boolean;
  /** Whether to read the values an update's approval compares; see `resolveAppActionTargets`. */
  values: boolean;
};
type Lookup = (where: LookupContext) => Promise<AppActionTarget>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Only a canonical id is looked up. PostgreSQL also reads other spellings of
 * a UUID (no hyphens, braces), which some routes pass straight to SQL, so a
 * miss on one of those could be a false "not found": it stays unresolved.
 */
function canonicalUuid(id: string): void {
  if (!UUID.test(id)) unresolved();
}
export { scheduleSummary, targetDay, targetMoment };

type Fact = NonNullable<AppActionTarget["facts"]>[number];
function facts(...entries: Array<[string, string | null | undefined]>): Fact[] {
  return entries.flatMap(([label, value]) =>
    typeof value === "string" && value.trim() ? [{ label, value: value.trim() }] : [],
  );
}

function missing(kind: string): AppActionTarget {
  return { kind };
}

/**
 * The person may read this workspace's rows as the route does: it belongs to
 * the chat's organization and their membership holds the route's permission.
 * Checked before any row is read, so "not found" never stands in for "not yours".
 */
async function workspaceAccess(
  where: LookupContext,
  workspaceId: string | undefined,
  permission: string,
): Promise<string> {
  if (!workspaceId || !UUID.test(workspaceId)) unresolved();
  // Outside the organization, or not theirs to act in: it may well exist.
  if (!(await ownsWorkspace(where, workspaceId))) unresolved();
  if (!(await mayIn(where, workspaceId, permission))) unresolved();
  return workspaceId;
}

/** The workspace the call names, read as the person the chat acts for, for a route needing `permission`. */
async function inWorkspace<T>(
  where: LookupContext,
  permission: string,
  run: (db: Database, workspaceId: string) => Promise<T | null>,
): Promise<T | null> {
  return await asPersonIn(
    where,
    await workspaceAccess(where, where.ids.workspaceId, permission),
    run,
  );
}

/** Reads a workspace already checked with workspaceAccess, as the person the chat acts for. */
async function asPersonIn<T>(
  where: LookupContext,
  workspaceId: string,
  run: (db: Database, workspaceId: string) => Promise<T | null>,
): Promise<T | null> {
  // A read-only lookup that may be abandoned on timeout takes no tenancy lock.
  return await withWorkspaceSubjectRls(
    where.db,
    workspaceId,
    where.subjectId,
    (db) => run(db, workspaceId),
    undefined,
    "none",
  );
}

/**
 * The person's membership holds `permission` here, as hasPermission reads it.
 * Without a membership row only their own Personal workspace counts, as the
 * API's workspace grant reads it. An organization role reaches no further
 * into workspaces.
 */
async function mayIn(
  where: LookupContext,
  workspaceId: string,
  permission: string,
): Promise<boolean> {
  const held = await where.workspacePermissions(workspaceId);
  if (held === null)
    return (
      workspaceId === where.chatWorkspaceId &&
      (await where.organizationMembership()).personalWorkspaceId === workspaceId
    );
  return holds(held, permission);
}

/** Organization records are read only by someone whose role holds one of these, as its route requires. */
async function organizationMay(where: LookupContext, ...permissions: string[]): Promise<void> {
  const held = (await where.organizationMembership()).permissions;
  if (!permissions.some((permission) => held.includes(permission))) unresolved();
}

/** Only the chat's own organization is read; another's may exist, so it stays unresolved. */
function ownOrganization(where: LookupContext): void {
  if (where.ids.organizationId !== where.accountId) unresolved();
}

/**
 * The person manages this workspace's keys (api_keys:manage) or webhooks
 * (workspace settings, workspace:admin), as their routes require, from their
 * membership's permissions.
 */
async function managesWorkspace(
  where: LookupContext,
  workspaceId: string | undefined,
  permission: "api_keys:manage" | "workspace:admin",
): Promise<void> {
  if (!workspaceId || !UUID.test(workspaceId)) unresolved();
  if (!holds(await where.workspacePermissions(workspaceId), permission)) unresolved();
}

/** Shared with the workspace, or the person's own. */
function visibleTo(
  table: { visibility: AnyColumn; ownerSubjectId: AnyColumn },
  subjectId: string,
  shared = "workspace_shared",
) {
  return or(eq(table.visibility, shared), eq(table.ownerSubjectId, subjectId));
}

/** The workspace belongs to the chat's organization. */
async function ownsWorkspace(where: LookupContext, workspaceId: string): Promise<boolean> {
  return await withAccountRls(where.db, where.accountId, async (db) => {
    const [row] = await db
      .select({ id: schema.workspaces.id })
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.id, workspaceId),
          eq(schema.workspaces.accountId, where.accountId),
        ),
      )
      .limit(1);
    return Boolean(row);
  });
}

/** A row of a workspace table by uuid, for a route needing `permission`, or not found. */
function workspaceRow<T>(
  kind: string,
  permission: string,
  read: (
    db: Database,
    workspaceId: string,
    id: string,
    where: LookupContext,
  ) => Promise<T | undefined>,
  target: (row: T, where: LookupContext) => AppActionTarget,
): Lookup {
  return async (where) => {
    const workspaceId = await workspaceAccess(where, where.ids.workspaceId, permission);
    canonicalUuid(where.id);
    const row = await asPersonIn(
      where,
      workspaceId,
      async (db, id) => (await read(db, id, where.id, where)) ?? null,
    );
    return row ? target(row, where) : missing(kind);
  };
}

/** A row of an organization table by uuid, only in the chat's own organization, for a role its route allows. */
function organizationRow<T>(
  kind: string,
  permissions: string[],
  read: (db: Database, accountId: string, id: string) => Promise<T | undefined>,
  target: (row: T) => AppActionTarget,
): Lookup {
  return async (where) => {
    ownOrganization(where);
    await organizationMay(where, ...permissions);
    canonicalUuid(where.id);
    const row = await withAccountRls(where.db, where.accountId, (db) =>
      read(db, where.accountId, where.id),
    );
    return row ? target(row) : missing(kind);
  };
}

const workspaceLookup: Lookup = async (where) => {
  canonicalUuid(where.id);
  if (!(await ownsWorkspace(where, where.id))) unresolved();
  // Its name is a member's to see. Organization admins' pages list
  // workspaces too, but not members' Personal ones, which a lookup can't
  // tell apart; for anyone else it stays unresolved.
  if (!(await mayIn(where, where.id, "workspace:read"))) unresolved();
  const row = await withAccountRls(where.db, where.accountId, async (db) => {
    const [found] = await db
      .select({ name: schema.workspaces.name })
      .from(schema.workspaces)
      .where(
        and(eq(schema.workspaces.id, where.id), eq(schema.workspaces.accountId, where.accountId)),
      )
      .limit(1);
    return found;
  });
  return row ? { kind: "workspace", name: row.name } : missing("workspace");
};

const organizationLookup: Lookup = async (where) => {
  if (where.id !== where.accountId) unresolved();
  const row = await withAccountRls(where.db, where.accountId, async (db) => {
    const [found] = await db
      .select({ name: schema.managedAccounts.name })
      .from(schema.managedAccounts)
      .where(eq(schema.managedAccounts.id, where.accountId))
      .limit(1);
    return found;
  });
  return row ? { kind: "organization", name: row.name } : missing("organization");
};

const sessionLookup = workspaceRow(
  "chat",
  "sessions:read",
  async (db, workspaceId, id, where) =>
    (
      await db
        .select({
          title: schema.sessions.title,
          titleSource: schema.sessions.titleSource,
          createdAt: schema.sessions.createdAt,
        })
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.id, id),
            eq(schema.sessions.workspaceId, workspaceId),
            visibleTo(schema.sessions, where.subjectId),
            // As getSessionForSubject: a chat started in someone else's
            // private Slack thread is theirs alone.
            sql`not exists (
              select 1
              from ${schema.slackInteractions} private_slack_interaction
              where private_slack_interaction.workspace_id = ${schema.sessions.workspaceId}
                and private_slack_interaction.session_reservation_id = ${schema.sessions.rootSessionId}
                and private_slack_interaction.visibility = 'private'
                and private_slack_interaction.owning_subject_id <> ${where.subjectId}
            )`,
          ),
        )
        .limit(1)
    )[0],
  (row) => ({
    kind: "chat",
    name: row.title?.trim() || "Untitled chat",
    // "New conversation" is what every chat is called until it has a title.
    ...(sessionTitleIsPending({
      title: row.title,
      titleSource: row.titleSource === "user" ? "user" : null,
    })
      ? { unnamed: true as const }
      : {}),
    facts: facts(["Started", targetMoment(row.createdAt)]),
  }),
);

const CONNECTION_STATUS: Record<string, string> = {
  needs_reauth: "Needs reconnecting",
  error: "Not working",
  revoked: "Already removed",
};

/** The integration's name for a provider, from the shared catalog only. */
async function integrationName(db: Database, providerDomain: string): Promise<string> {
  const rows = await db
    .selectDistinct({ name: schema.capabilityCatalogItems.name })
    .from(schema.capabilityCatalogItems)
    .where(
      and(
        eq(schema.capabilityCatalogItems.providerDomain, providerDomain),
        isNull(schema.capabilityCatalogItems.accountId),
      ),
    )
    .limit(2);
  // Two products on one domain can't be told apart by it; the domain is true.
  return rows.length === 1 && rows[0]!.name.trim() ? rows[0]!.name.trim() : providerDomain;
}

const connectionLookup = workspaceRow(
  "connection",
  "connections:read",
  async (db, workspaceId, id, where) => {
    const [row] = await db
      .select({
        providerDomain: schema.connections.providerDomain,
        status: schema.connections.status,
        subjectId: schema.connections.subjectId,
        metadata: schema.connections.metadata,
        label: schema.connections.label,
        createdAt: schema.connections.createdAt,
        lastUsedAt: schema.connections.lastUsedAt,
      })
      .from(schema.connections)
      .where(
        and(
          eq(schema.connections.id, id),
          eq(schema.connections.workspaceId, workspaceId),
          // Someone else's own connection is theirs alone, as the API reads it.
          connectionSubjectVisibility(where.subjectId),
        ),
      )
      .limit(1);
    if (!row) return undefined;
    return { ...row, name: await integrationName(db, row.providerDomain) };
  },
  (row) => {
    const account = connectionAccountLabel(
      { metadata: (row.metadata ?? {}) as Record<string, unknown>, label: row.label },
      "",
    );
    return {
      kind: "connection",
      name: row.name,
      ...(account ? { account } : {}),
      facts: facts(
        ["Status", CONNECTION_STATUS[row.status]],
        [
          "Who can use it",
          // Only shared ones and the person's own are found at all.
          row.subjectId === null ? "Everyone in this workspace" : "Only you",
        ],
        ["Added", targetMoment(row.createdAt)],
        ["Last used", targetDay(row.lastUsedAt) ?? "Never"],
      ),
    };
  },
);

const SOCIAL_NAMES: Record<string, string> = { x: "X", reddit: "Reddit", linkedin: "LinkedIn" };
const socialConnectionLookup = workspaceRow(
  "connection",
  "connections:read",
  async (db, workspaceId, id, where) =>
    (
      await db
        .select({
          provider: schema.socialConnections.provider,
          handle: schema.socialConnections.accountHandle,
          accountName: schema.socialConnections.accountName,
          createdAt: schema.socialConnections.createdAt,
        })
        .from(schema.socialConnections)
        .where(
          and(
            eq(schema.socialConnections.id, id),
            eq(schema.socialConnections.workspaceId, workspaceId),
            // A colleague's personal one is theirs alone (also its row policy).
            or(
              isNull(schema.socialConnections.subjectId),
              eq(schema.socialConnections.subjectId, where.subjectId),
            ),
          ),
        )
        .limit(1)
    )[0],
  (row) => {
    const account = row.handle?.trim() || row.accountName?.trim();
    return {
      kind: "connection",
      name: SOCIAL_NAMES[row.provider] ?? row.provider,
      ...(account ? { account } : {}),
      facts: facts(["Added", targetMoment(row.createdAt)]),
    };
  },
);

const organizationMcpConnectionLookup: Lookup = async (where) => {
  ownOrganization(where);
  await organizationMay(where, "account:admin");
  canonicalUuid(where.id);
  const [row] = await listOrganizationMcpConnections(where.db, {
    accountId: where.accountId,
    connectionId: where.id,
  });
  return row
    ? {
        kind: "connected agent",
        name: row.clientName?.trim() || "Unnamed agent",
        facts: facts(
          ["Connected", targetMoment(row.connectedAt)],
          ["Last used", targetDay(row.lastUsedAt) ?? "Never"],
        ),
      }
    : missing("connected agent");
};

const siteLookup = workspaceRow(
  "app",
  "artifacts:read",
  async (db, workspaceId, id, where) =>
    (
      await db
        .select({
          title: schema.workspaceArtifacts.title,
          slug: schema.workspaceArtifacts.slug,
          updatedAt: schema.workspaceArtifacts.updatedAt,
        })
        .from(schema.workspaceArtifacts)
        .where(
          and(
            eq(schema.workspaceArtifacts.id, id),
            eq(schema.workspaceArtifacts.workspaceId, workspaceId),
            visibleTo(schema.workspaceArtifacts, where.subjectId),
          ),
        )
        .limit(1)
    )[0],
  (row) => ({
    kind: "app",
    name: row.title?.trim() || row.slug,
    facts: facts(["Last changed", targetMoment(row.updatedAt)]),
  }),
);

const scheduledTaskLookup = workspaceRow(
  "scheduled task",
  "scheduled_tasks:run",
  async (db, workspaceId, id, where) =>
    (
      await db
        .select({
          name: schema.scheduledTasks.name,
          status: schema.scheduledTasks.status,
          schedule: schema.scheduledTasks.schedule,
          createdAt: schema.scheduledTasks.createdAt,
          visibility: schema.scheduledTasks.visibility,
          runMode: schema.scheduledTasks.runMode,
          overlapPolicy: schema.scheduledTasks.overlapPolicy,
          steersAnyTurn: schema.scheduledTasks.steersAnyTurn,
          // Its prompt and model; not read when only presence is asked.
          agentConfig: where.values
            ? schema.scheduledTasks.agentConfig
            : sql<unknown>`null`.as("agent_config"),
        })
        .from(schema.scheduledTasks)
        .where(
          and(
            eq(schema.scheduledTasks.id, id),
            eq(schema.scheduledTasks.workspaceId, workspaceId),
            isNull(schema.scheduledTasks.deletedAt),
            visibleTo(schema.scheduledTasks, where.subjectId),
          ),
        )
        .limit(1)
    )[0],
  (row) => ({
    kind: "scheduled task",
    name: row.name,
    facts: [
      // Shown whole: cut as a name is, five weekdays would lose their time zone.
      ...facts(["Runs", scheduleSummary(row.schedule)]).map((fact) => ({ ...fact, text: true })),
      ...facts(
        ["Status", row.status === "paused" ? "Paused" : undefined],
        ["Created", targetMoment(row.createdAt)],
      ),
    ],
    // As its update request names them, so an approval shows what changes.
    current: {
      values: {
        name: row.name,
        schedule: row.schedule,
        visibility: row.visibility === "private" ? "private" : "workspace",
        runMode: row.runMode,
        overlapPolicy: row.overlapPolicy,
        steersAnyTurn: row.steersAnyTurn && row.overlapPolicy === "steer",
        status: row.status,
        ...scheduledTaskAgentValues(row.agentConfig),
      },
    },
  }),
);

/**
 * A schedule's prompt, model and effort, by every path its update request
 * sets them at: `prompt`, `agentConfig.*` and `agentConfigPatch.*`.
 */
function scheduledTaskAgentValues(agentConfig: unknown): Record<string, unknown> {
  const config =
    agentConfig && typeof agentConfig === "object" && !Array.isArray(agentConfig)
      ? (agentConfig as Record<string, unknown>)
      : {};
  const values: Record<string, unknown> = {};
  if (typeof config.prompt === "string") values.prompt = config.prompt;
  for (const name of ["prompt", "model", "reasoningEffort"]) {
    const value = typeof config[name] === "string" ? config[name] : null;
    if (name === "prompt" && value === null) continue;
    values[`agentConfig.${name}`] = value;
    values[`agentConfigPatch.${name}`] = value;
  }
  return values;
}

/**
 * Each key route touches one kind of key, as the API's do: an organization's
 * own keys (no workspace), personal keys, or one workspace's keys.
 */
const apiKeyLookup: Lookup = async (where) => {
  const keys = schema.apiKeys;
  const read = (db: Database, scope: ReturnType<typeof and>) =>
    db
      .select({
        name: keys.name,
        prefix: keys.prefix,
        lastUsedAt: keys.lastUsedAt,
        expiresAt: keys.expiresAt,
        revokedAt: keys.revokedAt,
        ownerSubjectId: keys.ownerSubjectId,
      })
      .from(keys)
      .where(and(eq(keys.id, where.id), eq(keys.accountId, where.accountId), scope))
      .limit(1)
      .then((rows) => rows[0]);
  let row: Awaited<ReturnType<typeof read>>;
  if (where.segments.includes("personal-api-keys")) {
    ownOrganization(where);
    // Someone's own key is theirs to see, so it's read first; nothing about
    // anyone else's (or a missing one) shows without account:admin.
    canonicalUuid(where.id);
    row = await withAccountRls(where.db, where.accountId, (db) =>
      // A revoked one is gone from the route, as listPersonalApiKeys reads them.
      read(db, and(eq(keys.credentialKind, "personal"), isNull(keys.revokedAt))),
    );
    if (row?.ownerSubjectId !== where.subjectId) await organizationMay(where, "account:admin");
  } else if (where.organization) {
    ownOrganization(where);
    await organizationMay(where, "api_keys:manage", "account:admin");
    canonicalUuid(where.id);
    row = await withAccountRls(where.db, where.accountId, (db) =>
      read(db, and(eq(keys.credentialKind, "organization"), isNull(keys.workspaceId))),
    );
  } else {
    // A workspace's keys are for whoever manages them there.
    await managesWorkspace(where, where.ids.workspaceId, "api_keys:manage");
    const workspaceId = await workspaceAccess(where, where.ids.workspaceId, "api_keys:manage");
    canonicalUuid(where.id);
    row =
      (await asPersonIn(
        where,
        workspaceId,
        async (db, id) => (await read(db, and(eq(keys.workspaceId, id)))) ?? null,
      )) ?? undefined;
  }
  return row
    ? {
        kind: "API key",
        name: row.name,
        facts: facts(
          ["Starts with", row.prefix ? `${row.prefix}…` : undefined],
          ["Status", row.revokedAt ? "Already revoked" : undefined],
          ["Last used", targetDay(row.lastUsedAt) ?? "Never"],
          ["Expires", targetDay(row.expiresAt)],
        ),
      }
    : missing("API key");
};

const ROLE_NAMES: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  viewer: "Viewer",
  operator: "Operator",
};
const roleName = (role: unknown) =>
  typeof role === "string" ? (ROLE_NAMES[role] ?? role) : undefined;

const workspaceMemberLookup: Lookup = async (where) => {
  const row = await inWorkspace(where, "workspace:read", async (db, workspaceId) => {
    const [found] = await db
      .select({
        label: schema.workspaceMemberships.subjectLabel,
        role: schema.workspaceMemberships.role,
        createdAt: schema.workspaceMemberships.createdAt,
      })
      .from(schema.workspaceMemberships)
      .where(
        and(
          eq(schema.workspaceMemberships.workspaceId, workspaceId),
          eq(schema.workspaceMemberships.subjectId, where.id),
          // A Personal workspace lists no members, as listWorkspaceMembers reads it.
          membershipOutsidePersonalWorkspace(),
        ),
      )
      .limit(1);
    return found ?? null;
  });
  if (!row) return missing("member");
  // Named as the members list names them: their profile, then the saved label.
  const [profile] = where.id.startsWith("user:")
    ? await getManagedUserProfilesByIds(where.db, [where.id.slice("user:".length)])
    : [];
  return {
    kind: "member",
    name:
      profile?.name?.trim() ||
      profile?.email?.trim() ||
      row.label?.trim() ||
      "A member without a name",
    facts: facts(["Role", roleName(row.role)], ["Member since", targetDay(row.createdAt)]),
  };
};

/** The chat's own organization, read through its member routines as the person the chat acts for. */
function organizationRoutine<T>(
  kind: string,
  read: (
    db: Database,
    input: { organizationId: string; actorSubjectId: string; id: string },
  ) => Promise<T | undefined>,
  target: (row: T) => AppActionTarget,
): Lookup {
  return async (where) => {
    ownOrganization(where);
    await organizationMay(where, "members:manage", "account:admin");
    canonicalUuid(where.id);
    const row = await read(where.db, {
      organizationId: where.accountId,
      actorSubjectId: where.subjectId,
      id: where.id,
    });
    return row ? target(row) : missing(kind);
  };
}

const organizationMemberLookup = organizationRoutine(
  "member",
  async (db, { organizationId, actorSubjectId, id }) =>
    (await listOrganizationMembers(db, { organizationId, actorSubjectId })).find(
      // Ids are UUIDs, matched as the route's SQL matches them: in any case.
      (member) => member.id.toLowerCase() === id.toLowerCase(),
    ),
  (row) => ({
    kind: "member",
    name: row.email?.trim() || row.name?.trim() || "A member without a name",
    facts: facts(
      ["Name", row.email?.trim() ? row.name?.trim() : undefined],
      ["Role", roleName(row.role)],
      ["Status", row.status === "active" ? undefined : row.status],
    ),
  }),
);
const invitationLookup = organizationRoutine(
  "invitation",
  async (db, { organizationId, actorSubjectId, id }) => {
    try {
      return await getOrganizationInvitationForAdministration(db, {
        organizationId,
        actorSubjectId,
        invitationId: id,
      });
    } catch (error) {
      if (notFound(error)) return undefined;
      throw error;
    }
  },
  (row) => ({
    kind: "invitation",
    name: row.targetEmail.trim() || row.targetName?.trim() || "Someone without an email",
    facts: facts(
      ["Name", row.targetName?.trim()],
      ["Role", roleName(row.role)],
      ["Expires", targetDay(row.expiresAt)],
    ),
  }),
);

/** A vault, read through the vault routines as the person the chat acts for. */
const vaultLookup: Lookup = async (where) => {
  const vault = await asVaultReader(where, (context) =>
    getVault(where.db, context, { vaultId: where.id }),
  );
  return vault
    ? { kind: "vault", name: vault.name, facts: facts(["Belongs to", vault.ownerLabel]) }
    : missing("vault");
};

const vaultItemLookup: Lookup = async (where) => {
  const item = await asVaultReader(where, (context) =>
    getVaultItem(where.db, context, { itemId: where.id }),
  );
  return item && (!where.ids.vaultId || where.ids.vaultId === item.vaultId)
    ? {
        kind: "vault item",
        name: item.name,
        facts: facts(["Vault", item.vaultName], ["Type", item.type.replaceAll("_", " ")]),
      }
    : missing("vault item");
};

async function asVaultReader<T>(
  where: LookupContext,
  read: (context: VaultDbContext) => Promise<T>,
): Promise<T | undefined> {
  const workspaceId = await workspaceAccess(where, where.ids.workspaceId, "secrets:list");
  canonicalUuid(where.id);
  try {
    return await read({
      kind: "subject",
      accountId: where.accountId,
      workspaceId,
      subjectId: where.subjectId,
    });
  } catch (error) {
    if (
      error instanceof VaultError &&
      (error.code === "vault_not_found" || error.code === "vault_item_not_found")
    )
      return undefined;
    throw error;
  }
}

/** A routine's "not found" refusal (SQLSTATE P0002 or a 404 code), as opposed to a failure. */
function notFound(error: unknown): boolean {
  for (
    let cause = error as { code?: unknown; cause?: unknown; message?: unknown } | undefined;
    cause;
    cause = cause.cause as typeof cause
  ) {
    if (cause.code === "P0002") return true;
    if (typeof cause.message === "string" && /not[ _]found/iu.test(cause.message)) return true;
  }
  return false;
}

/** Only the host: an incoming webhook's path is often its secret. */
function webhookHost(url: string): string {
  try {
    return new URL(url).host || "a webhook";
  } catch {
    return "a webhook";
  }
}

const webhookLookup: Lookup = async (where) => {
  let workspaceId: string | undefined;
  if (where.organization) {
    ownOrganization(where);
    await organizationMay(where, "account:admin");
  } else {
    await managesWorkspace(where, where.ids.workspaceId, "workspace:admin");
    workspaceId = await workspaceAccess(where, where.ids.workspaceId, "workspace:admin");
  }
  canonicalUuid(where.id);
  const row = !workspaceId
    ? await withAccountRls(
        where.db,
        where.accountId,
        async (db) =>
          (
            await db
              .select({
                url: schema.organizationWebhooks.url,
                description: schema.organizationWebhooks.description,
                enabled: schema.organizationWebhooks.enabled,
              })
              .from(schema.organizationWebhooks)
              .where(
                and(
                  eq(schema.organizationWebhooks.id, where.id),
                  eq(schema.organizationWebhooks.accountId, where.accountId),
                ),
              )
              .limit(1)
          )[0],
      )
    : ((await asPersonIn(where, workspaceId, async (db) => {
        const [found] = await db
          .select({
            url: schema.workspaceWebhooks.url,
            description: schema.workspaceWebhooks.description,
            enabled: schema.workspaceWebhooks.enabled,
          })
          .from(schema.workspaceWebhooks)
          .where(
            and(
              eq(schema.workspaceWebhooks.id, where.id),
              eq(schema.workspaceWebhooks.workspaceId, workspaceId),
            ),
          )
          .limit(1);
        return found ?? null;
      })) ?? undefined);
  if (!row) return missing("webhook");
  const host = webhookHost(row.url);
  return {
    kind: "webhook",
    name: row.description?.trim() || host,
    facts: facts(
      ["Sends to", row.description?.trim() ? host : undefined],
      ["Status", row.enabled ? undefined : "Off"],
    ),
  };
};

/** A workspace table with a name column, looked up by uuid, for a route needing `permission`. */
function named(
  kind: string,
  permission: string,
  table: typeof schema.channels | typeof schema.documentBases | typeof schema.automationTemplates,
): Lookup {
  return workspaceRow(
    kind,
    permission,
    async (db, workspaceId, id) =>
      (
        await db
          .select({ name: table.name, createdAt: table.createdAt })
          .from(table)
          .where(and(eq(table.id, id), eq(table.workspaceId, workspaceId)))
          .limit(1)
      )[0],
    (row) => ({
      kind,
      name: row.name,
      facts: facts(["Created", targetDay(row.createdAt)]),
      current: { values: { name: row.name } },
    }),
  );
}

/**
 * An agent (bot templates are agents too): an Only me agent is its owner's
 * alone.
 */
const agentLookup = (kind: string): Lookup =>
  workspaceRow(
    kind,
    "sessions:read",
    async (db, workspaceId, id, where) =>
      (
        await rawRows<AgentTargetRow>(
          db,
          where.values
            ? sql`select a.name, a.created_at, a.description, a.avatar, a.visibility,
                a.organization_access, a.edit_access, a.model, a.reasoning_effort,
                a.memory_enabled, a.tool_permissions, a.skills, a.version, r.instructions
              from agents a
              left join agent_revisions r on r.agent_id = a.id and r.revision = a.current_revision
              where a.id = ${id}::uuid and a.workspace_id = ${workspaceId}::uuid
                and (a.visibility = 'workspace' or a.owner_subject_id = ${where.subjectId})
              limit 1`
            : sql`select a.name, a.created_at, a.version
              from agents a
              where a.id = ${id}::uuid and a.workspace_id = ${workspaceId}::uuid
                and (a.visibility = 'workspace' or a.owner_subject_id = ${where.subjectId})
              limit 1`,
        )
      )[0],
    (row) => ({
      kind,
      name: row.name,
      facts: facts(["Created", targetDay(row.created_at)]),
      // As its update request names them, so an approval shows what changes.
      current: {
        values:
          row.visibility === undefined
            ? {}
            : {
                name: row.name,
                description: row.description ?? "",
                avatar: row.avatar ?? null,
                visibility:
                  row.visibility === "private"
                    ? "private"
                    : row.organization_access === true
                      ? "organization"
                      : "workspace",
                editAccess: row.edit_access === "everyone" ? "everyone" : "creator_and_admins",
                model: row.model || null,
                reasoningEffort: row.reasoning_effort || null,
                memoryEnabled: row.memory_enabled === true,
                toolPermissions: Array.isArray(row.tool_permissions) ? row.tool_permissions : [],
                skills: Array.isArray(row.skills) ? row.skills : [],
                ...(typeof row.instructions === "string" ? { instructions: row.instructions } : {}),
              },
        revision: String(row.version),
      },
    }),
  );

/** The rest is absent when only presence and version were read. */
type AgentTargetRow = {
  name: string;
  created_at: Date | string;
  version: number | string;
  description?: string | null;
  avatar?: unknown;
  visibility?: string;
  organization_access?: boolean | null;
  edit_access?: string | null;
  model?: string | null;
  reasoning_effort?: string | null;
  memory_enabled?: boolean | null;
  tool_permissions?: unknown;
  skills?: unknown;
  instructions?: string | null;
};

/** An organization (Console) agent of the chat's own organization, for its admins. */
const organizationAgentLookup: Lookup = async (where) => {
  ownOrganization(where);
  await organizationMay(where, "account:admin");
  canonicalUuid(where.id);
  const agent = await getOrgAgent(
    where.db,
    where.accountId,
    { id: where.id },
    { includeArchived: true },
  );
  return agent
    ? { kind: "organization agent", name: agent.name, facts: facts(["Key", agent.key]) }
    : missing("organization agent");
};

/**
 * A Console test chat, named only to the person who started it (as the
 * test-chats routes serve it): anyone else's reads as not found.
 */
const consoleTestChatLookup: Lookup = async (where) => {
  ownOrganization(where);
  canonicalUuid(where.id);
  const workspaceId = await findOrgAgentTestWorkspace(where.db, where.accountId);
  if (!workspaceId) return missing("test chat");
  const creator = await getSessionCreator(where.db, workspaceId, where.id);
  if (
    creator?.kind !== "service" ||
    creator.subjectId !== `${CONSOLE_TEST_CHAT_SUBJECT_PREFIX}${where.subjectId}`
  ) {
    return missing("test chat");
  }
  const [row] = await withWorkspaceRls(where.db, workspaceId, (db) =>
    rawRows<{ title: string | null; created_at: Date | string }>(
      db,
      sql`select title, created_at from sessions
        where id = ${where.id}::uuid and workspace_id = ${workspaceId}::uuid limit 1`,
    ),
  );
  return {
    kind: "test chat",
    name: row?.title?.trim() || "Untitled test chat",
    facts: facts(["Started", row ? targetDay(row.created_at) : undefined]),
  };
};

/** A rig through the rig routes' own read, which applies its scope and status. */
const rigLookup: Lookup = async (where) => {
  const workspaceId = await workspaceAccess(where, where.ids.workspaceId, "rigs:use");
  canonicalUuid(where.id);
  const rig = await getRig(
    where.db,
    { accountId: where.accountId, workspaceId, subjectId: where.subjectId },
    where.id,
  );
  return rig
    ? { kind: "rig", name: rig.name, facts: facts(["Created", targetDay(rig.createdAt)]) }
    : missing("rig");
};

const documentLookup = workspaceRow(
  "document",
  "documents:search",
  async (db, workspaceId, id, where) =>
    (
      await db
        .select({
          title: schema.documents.title,
          sourceTitle: schema.documents.sourceTitle,
          base: schema.documentBases.name,
          baseId: schema.documents.baseId,
          createdAt: schema.documents.createdAt,
        })
        .from(schema.documents)
        .leftJoin(schema.documentBases, eq(schema.documentBases.id, schema.documents.baseId))
        .where(
          and(
            eq(schema.documents.id, id),
            eq(schema.documents.accountId, where.accountId),
            // As the document routes' access (documentAccessConditions): the
            // organization's, this workspace's, or the person's own, and a
            // Drive file only for someone Drive lets read it.
            or(
              eq(schema.documents.authorityKind, "organization"),
              and(
                eq(schema.documents.authorityKind, "workspace"),
                eq(schema.documents.authorityWorkspaceId, workspaceId),
              ),
              and(
                eq(schema.documents.authorityKind, "personal"),
                eq(schema.documents.authoritySubjectId, where.subjectId),
                or(
                  eq(schema.documents.authorityWorkspaceId, workspaceId),
                  isNull(schema.documents.authorityWorkspaceId),
                ),
              ),
            ),
            sql`google_drive_file_authorized(
              ${schema.documents.accountId},
              ${workspaceId}::uuid,
              ${where.subjectId},
              ${schema.documents.fileId}
            )`,
          ),
        )
        .limit(1)
    )[0],
  (row, where) =>
    where.ids.baseId && where.ids.baseId !== row.baseId
      ? missing("document")
      : {
          kind: "document",
          name: row.title?.trim() || row.sourceTitle?.trim() || "Untitled document",
          facts: facts(["Collection", row.base], ["Added", targetDay(row.createdAt)]),
        },
);

/** A file as the file routes read it: shared with the workspace, or the person's own Only me one. */
const fileLookup: Lookup = async (where) =>
  // Row security shows an Only me file only to the owner the transaction names.
  await withSessionRlsActorContext(
    { subjectId: where.subjectId, privateFileOwnerSubjectId: where.subjectId },
    async () => await fileRow(where),
  );
const fileRow = workspaceRow(
  "file",
  "files:read",
  async (db, workspaceId, id, where) =>
    (
      await db
        .select({
          filename: schema.files.filename,
          privateTo: schema.files.privateOwnerSubjectIds,
          createdAt: schema.files.createdAt,
        })
        .from(schema.files)
        .where(
          and(
            eq(schema.files.id, id),
            eq(schema.files.workspaceId, workspaceId),
            fileReadableById(),
            or(
              isNull(schema.files.privateOwnerSubjectIds),
              // Not `ownerSubjectId`: files from before owners were recorded don't have one.
              sql`${where.subjectId} = any(${schema.files.privateOwnerSubjectIds})`,
            ),
          ),
        )
        .limit(1)
    )[0],
  (row) => ({
    kind: "file",
    name: row.filename,
    facts: facts(
      ["Who can see it", row.privateTo === null ? "Everyone in this workspace" : "Only you"],
      ["Added", targetMoment(row.createdAt)],
    ),
  }),
);

const eventSourceLookup = workspaceRow(
  "event source",
  "scheduled_tasks:run",
  async (db, workspaceId, id, where) =>
    (
      await db
        .select({ name: schema.eventSources.name, status: schema.eventSources.status })
        .from(schema.eventSources)
        .where(
          and(
            eq(schema.eventSources.id, id),
            eq(schema.eventSources.workspaceId, workspaceId),
            // As eventSourceVisibleTo: shared, unowned, or the person's own.
            or(
              eq(schema.eventSources.visibility, "workspace"),
              isNull(schema.eventSources.ownerSubjectId),
              eq(schema.eventSources.ownerSubjectId, where.subjectId),
            ),
          ),
        )
        .limit(1)
    )[0],
  (row) => ({
    kind: "event source",
    name: row.name,
    facts: facts(["Status", row.status === "active" ? undefined : row.status]),
  }),
);

const serviceAccountLookup = organizationRow(
  "service account",
  ["api_keys:manage", "account:admin"],
  async (db, accountId, id) =>
    (
      await db
        .select({
          name: schema.organizationServiceAccounts.name,
          role: schema.organizationServiceAccounts.role,
        })
        .from(schema.organizationServiceAccounts)
        .where(
          and(
            eq(schema.organizationServiceAccounts.id, id),
            eq(schema.organizationServiceAccounts.accountId, accountId),
            isNull(schema.organizationServiceAccounts.deletedAt),
          ),
        )
        .limit(1)
    )[0],
  (row) => ({
    kind: "service account",
    name: row.name,
    facts: facts(["Role", roleName(row.role)]),
  }),
);

const workspaceCustomModelLookup = workspaceRow(
  "custom model",
  "workspace:read",
  async (db, workspaceId, id, where) =>
    (
      await db
        .select({
          label: schema.workspaceGatewayCustomModels.label,
          model: schema.workspaceGatewayCustomModels.upstreamModelId,
        })
        .from(schema.workspaceGatewayCustomModels)
        .where(
          and(
            eq(schema.workspaceGatewayCustomModels.id, id),
            eq(schema.workspaceGatewayCustomModels.workspaceId, workspaceId),
            isNull(schema.workspaceGatewayCustomModels.retiredAt),
            // Only the provider the route manages.
            customModelProvider(where)
              ? eq(schema.workspaceGatewayCustomModels.providerKind, customModelProvider(where)!)
              : undefined,
          ),
        )
        .limit(1)
    )[0],
  (row) => ({
    kind: "custom model",
    name: row.label?.trim() || row.model,
    facts: facts(["Model", row.label?.trim() ? row.model : undefined]),
  }),
);

/** The organization's own custom models are read as the person, whose admin role their row policy checks. */
const organizationCustomModelLookup: Lookup = async (where) => {
  ownOrganization(where);
  await organizationMay(where, "account:admin");
  canonicalUuid(where.id);
  const models = schema.organizationModelProviderCustomModels;
  const provider = customModelProvider(where);
  const row = await withRlsContext(
    where.db,
    { accountId: where.accountId, workspaceId: null },
    async (db) => {
      await setSubjectRlsContext(db, where.subjectId);
      const [found] = await db
        .select({ label: models.label, model: models.upstreamModelId })
        .from(models)
        .where(
          and(
            eq(models.id, where.id),
            eq(models.accountId, where.accountId),
            isNull(models.retiredAt),
            // Only the provider the route manages.
            provider ? sql`${models.providerKind} = ${provider}` : undefined,
          ),
        )
        .limit(1);
      return found;
    },
  );
  return row
    ? {
        kind: "custom model",
        name: row.label?.trim() || row.model,
        facts: facts(["Model", row.label?.trim() ? row.model : undefined]),
      }
    : missing("custom model");
};

const SUBSCRIPTION_NAMES: Record<string, string> = {
  codex: "ChatGPT",
  openai: "ChatGPT",
  claude: "Claude",
  anthropic: "Claude",
  supergrok: "SuperGrok",
  xai: "SuperGrok",
};

/** The stored provider a subscription route manages, from its words ("supergrok/accounts/…"). */
function subscriptionProviders(where: LookupContext): string[] {
  const product = where.segments[where.segments.lastIndexOf("accounts") - 1];
  return product === "supergrok" ? ["xai"] : product ? [product] : [];
}

type CustomModelProvider = typeof schema.workspaceGatewayCustomModels.$inferSelect.providerKind;
/** The provider a custom-model route manages, when its words name one. */
function customModelProvider(where: LookupContext): CustomModelProvider | undefined {
  if (where.segments.includes("gateway-custom-models")) return "vercel_gateway";
  if (where.segments.includes("openrouter-custom-models")) return "openrouter";
  if (where.segments.includes("opper-custom-models")) return "opper";
  return (where.ids.providerKind as CustomModelProvider | undefined) ?? undefined;
}

const subscriptionAccountLookup: Lookup = async (where) => {
  let workspaceId: string | undefined;
  if (where.organization) {
    ownOrganization(where);
    // The organization's accounts are an owner's or admin's to manage.
    await organizationMay(where, "members:manage", "account:admin");
  } else workspaceId = await workspaceAccess(where, where.ids.workspaceId, "workspace:read");
  canonicalUuid(where.id);
  // Subscription accounts are visible only to a person, in a workspace for workspace routes.
  const asPerson = <T>(run: (db: Database) => Promise<T>) =>
    !workspaceId
      ? withRlsContext(where.db, { accountId: where.accountId, workspaceId: null }, async (db) => {
          await setSubjectRlsContext(db, where.subjectId);
          return await run(db);
        })
      : asPersonIn(where, workspaceId, async (db) => (await run(db)) ?? null);
  const row = await asPerson(async (db) => {
    const [core] = await db
      .select({
        provider: schema.subscriptionConnections.provider,
        email: schema.subscriptionConnections.accountEmail,
        label: schema.subscriptionConnections.label,
        plan: schema.subscriptionConnections.planType,
        status: schema.subscriptionConnections.status,
      })
      .from(schema.subscriptionConnections)
      .where(
        and(
          eq(schema.subscriptionConnections.id, where.id),
          eq(schema.subscriptionConnections.accountId, where.accountId),
          // Only the product the route manages ("codex/accounts/…").
          or(
            ...subscriptionProviders(where).map((provider) =>
              eq(schema.subscriptionConnections.provider, provider),
            ),
          ),
        ),
      )
      .limit(1);
    return core;
  });
  // The routes also reach accounts by an older alias id, and the person's
  // own personal ones, through routines plain row security can't see: a
  // miss here may be one of those, so it is never called not found.
  if (!row) unresolved();
  const product = SUBSCRIPTION_NAMES[row.provider] ?? row.provider;
  return {
    kind: "account",
    name: row.label?.trim() || `${product} account`,
    ...(row.email?.trim() ? { account: row.email.trim() } : {}),
    facts: facts(["Plan", row.plan], ["Status", row.status === "active" ? undefined : row.status]),
  };
};

/**
 * The person's own Google Antigravity or Cursor account. Its routes work from
 * any workspace where they manage connections, on accounts kept in their own
 * Personal workspace, so it is read there, by the routes' own list.
 */
const personalSubscriptionLookup =
  (kind: string, read: typeof readAntigravityAccounts | typeof readCursorAccounts): Lookup =>
  async (where) => {
    await workspaceAccess(where, where.ids.workspaceId, "connections:write");
    canonicalUuid(where.id);
    const { personalWorkspaceId } = await where.organizationMembership();
    if (!personalWorkspaceId) unresolved();
    const accounts = await read(where.db, {
      accountId: where.accountId,
      workspaceId: personalWorkspaceId,
      subjectId: where.subjectId,
    });
    const row = accounts.find((account) => account.id === where.id);
    if (!row) return missing(kind);
    const email = row.account_email?.trim();
    return {
      kind,
      name: row.label?.trim() || email || kind,
      ...(email ? { account: email } : {}),
      facts: facts(
        ["Plan", row.plan_type],
        ["Status", row.status === "active" ? undefined : row.status],
      ),
    };
  };

/** One change to the person's own instructions: what undoing or dismissing it does to the text. */
const personalInstructionChangeLookup: Lookup = async (where) => {
  const workspaceId = await workspaceAccess(where, where.ids.workspaceId, "sessions:create");
  canonicalUuid(where.id);
  const person = await readPrivateSubject(where.db, {
    accountId: where.accountId,
    workspaceId,
    subjectId: where.subjectId,
  });
  if (!person) return missing("change");
  let change: Awaited<ReturnType<typeof getPersonalInstructionChange>>;
  try {
    change = await getPersonalInstructionChange(where.db, {
      workspaceId,
      subjectId: person,
      revisionId: where.id,
    });
  } catch (error) {
    if (error instanceof PersonalInstructionNotFoundError) return missing("change");
    throw error;
  }
  const undo = where.segments.at(-1) === "undo";
  const target = { kind: "change", name: "your personal instructions" };
  const noEffect = undo ? cannotUndo(change) : cannotDismiss(change);
  if (noEffect) return { ...target, noEffect };
  const text = personalInstructionChangeText(change.previousContent, change.revision.content);
  return {
    ...target,
    facts: facts(
      [undo ? "Removes" : "Would have added", text.added],
      [undo ? "Puts back" : "Would have removed", text.removed],
    ).map((fact) => ({ ...fact, text: true })),
  };
};

/** Why an agent's undo of this change would be refused, or undefined. */
function cannotUndo({
  revision,
  state,
  acceptedByPerson,
}: Awaited<ReturnType<typeof getPersonalInstructionChange>>): string | undefined {
  if (revision.status !== "applied") return "It can't be undone: it was never applied.";
  if (state === "undone") return "It was already undone.";
  if (state !== "applied") return "It can't be undone: a newer change has replaced it.";
  if (revision.source !== "agent")
    return "An agent can't undo it: only a change an agent made can be undone this way.";
  if (acceptedByPerson !== false)
    return `An agent can't undo it: you ${acceptedByPerson ? "accepted it" : "may have accepted it yourself"}. You can undo it in the app.`;
  return undefined;
}

/** Why dismissing this change would be refused, or undefined. */
function cannotDismiss({ revision }: PersonalInstructionChange): string | undefined {
  if (revision.status === "applied") return "It can't be dismissed: it was already applied.";
  if (revision.status === "dismissed") return "It was already dismissed.";
  return undefined;
}

/** The Teams bot of the workspace the call names. */
const teamsBotLookup: Lookup = async (where) => {
  const workspaceId = await workspaceAccess(where, where.ids.workspaceId, "workspace:admin");
  const installation = await getWorkspaceTeamsInstallation(where.db, workspaceId);
  return {
    kind: "Teams bot",
    ...(installation?.active
      ? {}
      : {
          noEffect: `No Teams bot is connected ${teamsPlace(where, workspaceId)}, so nothing would change.`,
        }),
  };
};

/** Where a Teams question says it looked; another workspace is named in the question itself. */
function teamsPlace(where: { chatWorkspaceId: string }, workspaceId: string): string {
  return workspaceId === where.chatWorkspaceId ? "in this workspace" : "there";
}

/** The person's own Teams link with the bot of the workspace the call names. */
const teamsLinkLookup: Lookup = async (where) => {
  const workspaceId = await workspaceAccess(where, where.ids.workspaceId, "sessions:create");
  const installation = await getWorkspaceTeamsInstallation(where.db, workspaceId);
  const link = installation
    ? await getOwnTeamsLink(where.db, installation, where.subjectId)
    : undefined;
  return {
    kind: "Teams account",
    ...(link
      ? {}
      : {
          noEffect: installation
            ? `Your account isn't linked ${teamsPlace(where, workspaceId)}, so nothing would change.`
            : `No Teams bot is connected ${teamsPlace(where, workspaceId)}, so nothing would change.`,
        }),
  };
};

const githubInstallationLookup: Lookup = async (where) => {
  const workspaceId = await workspaceAccess(where, where.ids.workspaceId, "github:use");
  // As the route reads it: digits, as a number ("0042" is installation 42).
  const installationId = /^[0-9]+$/.test(where.id) ? Number(where.id) : Number.NaN;
  // An id the route refuses names nothing.
  if (!Number.isSafeInteger(installationId) || installationId <= 0) unresolved();
  const row = await asPersonIn(where, workspaceId, async (db) => {
    const [found] = await db
      .select({
        login: schema.githubInstallations.accountLogin,
        type: schema.githubInstallations.accountType,
      })
      .from(schema.githubInstallations)
      .where(
        and(
          sql`${schema.githubInstallations.installationId} = ${installationId}`,
          eq(schema.githubInstallations.workspaceId, workspaceId),
        ),
      )
      .limit(1);
    return found ?? null;
  });
  return row
    ? {
        kind: "GitHub installation",
        // The id was found in this workspace, so it names the right one.
        name: row.login?.trim() || `Installation ${installationId}`,
        facts: facts(["Type", row.type]),
      }
    : missing("GitHub installation");
};

/**
 * An integration by its catalog id, as the workspace sees it. Integrations
 * can also be defined in code or a plugin's manifest ("api:fiken"), so one
 * missing from the catalog stays unresolved, never "not found".
 */
function capabilityLookup(kind: string): Lookup {
  return async (where) => {
    const row = await inWorkspace(where, "workspace:read", async (db, workspaceId) => {
      const rows = await db
        .select({
          name: schema.capabilityCatalogItems.name,
          accountId: schema.capabilityCatalogItems.accountId,
          workspaceId: schema.capabilityCatalogItems.workspaceId,
        })
        .from(schema.capabilityCatalogItems)
        .where(
          and(
            eq(schema.capabilityCatalogItems.id, where.id),
            or(
              isNull(schema.capabilityCatalogItems.accountId),
              and(
                eq(schema.capabilityCatalogItems.accountId, where.accountId),
                or(
                  isNull(schema.capabilityCatalogItems.workspaceId),
                  eq(schema.capabilityCatalogItems.workspaceId, workspaceId),
                ),
              ),
            ),
          ),
        )
        .limit(3);
      // The workspace's own entry, then the organization's, then the shared one.
      return (
        rows.find((item) => item.workspaceId === workspaceId) ??
        rows.find((item) => item.accountId !== null) ??
        rows[0] ??
        null
      );
    });
    if (!row) unresolved();
    return { kind, name: row.name };
  };
}

const pluginLookup: Lookup = async (where) => {
  const row = await inWorkspace(where, "workspace:read", async (db, workspaceId) => {
    const rows = await db
      .select({
        name: schema.capabilityPlugins.name,
        workspaceId: schema.capabilityPlugins.workspaceId,
      })
      .from(schema.capabilityPlugins)
      .where(
        and(
          eq(schema.capabilityPlugins.pluginKey, where.id),
          or(
            isNull(schema.capabilityPlugins.accountId),
            and(
              eq(schema.capabilityPlugins.accountId, where.accountId),
              or(
                isNull(schema.capabilityPlugins.workspaceId),
                eq(schema.capabilityPlugins.workspaceId, workspaceId),
              ),
            ),
          ),
        ),
      )
      .limit(3);
    return rows.find((item) => item.workspaceId === workspaceId) ?? rows[0] ?? null;
  });
  return row ? { kind: "plugin", name: row.name } : missing("plugin");
};

/**
 * Lookups by the route words before an id ("connections/:connectionId"), so
 * an id is read only from the table its route names; the route's root comes
 * first where those words mean different tables ("workspaces/members" and
 * "organizations/members"). Ids named the same in every route (workspace,
 * chat, organization) resolve by their parameter. Browser and computer
 * sessions, admins' private-task summaries and Skills have none: their routes
 * read through rules or stores (the source chat's visibility, the
 * organization's privacy setting, Skill facets) a lookup would only
 * approximate, so they stay unresolved.
 */
const LOOKUPS: Record<string, Lookup> = {
  ":workspaceId": workspaceLookup,
  ":sessionId": sessionLookup,
  ":organizationId": organizationLookup,
  "connections/:connectionId": connectionLookup,
  "connections/google-drive/:connectionId": connectionLookup,
  "connections/atlassian/:connectionId": connectionLookup,
  "vault-providers/connections/:connectionId": connectionLookup,
  "social/connections/:connectionId": socialConnectionLookup,
  "organizations/mcp-connections/:connectionId": organizationMcpConnectionLookup,
  "published-artifacts/:artifactId": siteLookup,
  "published-artifacts/:siteId": siteLookup,
  "scheduled-tasks/:taskId": scheduledTaskLookup,
  "api-keys/:apiKeyId": apiKeyLookup,
  "personal-api-keys/:apiKeyId": apiKeyLookup,
  "workspaces/members/:subjectId": workspaceMemberLookup,
  "organizations/members/:membershipId": organizationMemberLookup,
  "organizations/invitations/:invitationId": invitationLookup,
  "webhooks/:webhookId": webhookLookup,
  "rigs/:rigId": rigLookup,
  "vaults/:vaultId": vaultLookup,
  "items/:itemId": vaultItemLookup,
  "channels/:channelId": named("channel", "sessions:read", schema.channels),
  "document-bases/:baseId": named("document collection", "documents:search", schema.documentBases),
  "documents/:documentId": documentLookup,
  "files/:fileId": fileLookup,
  "event-sources/:sourceId": eventSourceLookup,
  "bot-templates/:templateId": agentLookup("bot template"),
  "agents/:agentId": agentLookup("agent"),
  "organizations/agents/:agentId": organizationAgentLookup,
  "test-chats/:sessionId": consoleTestChatLookup,
  "automation-templates/:templateId": named(
    "automation template",
    "scheduled_tasks:run",
    schema.automationTemplates,
  ),
  "service-accounts/:serviceAccountId": serviceAccountLookup,
  "workspaces/custom-models/:customModelId": workspaceCustomModelLookup,
  "gateway-custom-models/:customModelId": workspaceCustomModelLookup,
  "openrouter-custom-models/:customModelId": workspaceCustomModelLookup,
  "opper-custom-models/:customModelId": workspaceCustomModelLookup,
  "organizations/custom-models/:customModelId": organizationCustomModelLookup,
  "codex/accounts/:accountId": subscriptionAccountLookup,
  "claude/accounts/:accountId": subscriptionAccountLookup,
  "supergrok/accounts/:accountId": subscriptionAccountLookup,
  "antigravity/accounts/:accountId": personalSubscriptionLookup(
    "Google Antigravity account",
    readAntigravityAccounts,
  ),
  "cursor/accounts/:accountId": personalSubscriptionLookup("Cursor account", readCursorAccounts),
  "personal-instructions/changes/:revisionId": personalInstructionChangeLookup,
  "github/installations/:installationId": githubInstallationLookup,
  "integrations/:capabilityId": capabilityLookup("integration"),
  "capabilities/:capabilityId": capabilityLookup("integration"),
  "plugins/:pluginKey": pluginLookup,
};

/** Lookups for what a workspace route without an id of its own changes. */
const ROUTE_LOOKUPS: Record<string, Lookup> = {
  "integrations/teams/bot": teamsBotLookup,
  "integrations/teams/link": teamsLinkLookup,
};

/** What follows the workspace in a route ("integrations/teams/bot"). */
function routeWords(segments: readonly string[]): string {
  return segments.slice(4).join("/");
}

const KNOWN_PARENTS = new Set([
  ":workspaceId",
  ":organizationId",
  ":vaultId",
  ":baseId",
  ":providerKind",
]);

/** The lookup for one path id, or undefined when its route has none. */
export function appActionTargetLookupKey(path: string, parameter: string): string | undefined {
  const segments = path.split("/");
  // A Console test chat is a chat of the organization's test workspace, not
  // of a workspace in the path.
  if (parameter === "sessionId" && segments[segments.indexOf(`:${parameter}`) - 1] === "test-chats")
    return "test-chats/:sessionId";
  if (LOOKUPS[`:${parameter}`]) return `:${parameter}`;
  const index = segments.indexOf(`:${parameter}`);
  if (index < 0) return undefined;
  const words: string[] = [];
  let at = index - 1;
  for (; at >= 0 && !segments[at]!.startsWith(":"); at -= 1) words.unshift(segments[at]!);
  // Under another resource's id the same words can mean another table (a
  // realtime call's "connections"); only parents whose children are known.
  if (at >= 0 && !KNOWN_PARENTS.has(segments[at]!)) return undefined;
  const key = `${words.join("/")}/:${parameter}`;
  const rooted = `${segments[2]}/${key}`;
  return LOOKUPS[rooted] ? rooted : LOOKUPS[key] ? key : undefined;
}

function lookupFor(segments: string[], parameter: string): Lookup | undefined {
  const key = appActionTargetLookupKey(segments.join("/"), parameter);
  return key ? LOOKUPS[key] : undefined;
}

/**
 * The wording an app action's approval was first saved with, so a resumed
 * attempt asks it the same way instead of reading its targets again (the
 * saved review keeps its first context).
 */
export async function savedAppActionApprovalCard(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    approvalId: string;
    /** The tool that asked: an app action, or a session tool on another workspace. */
    toolName: string;
  },
): Promise<
  | {
      title: string;
      targetFacts: Array<{ label: string; value: string }>;
      before?: NonNullable<ToolReviewContext["before"]>;
      after?: NonNullable<ToolReviewContext["after"]>;
      detailsOnly?: string[];
    }
  | undefined
> {
  const scope = { accountId: input.accountId, workspaceId: input.workspaceId };
  const row = await withRlsContext(db, scope, async (scoped) => {
    const [found] = await scoped
      .select({ reviewContext: schema.connectorActionRequests.reviewContext })
      .from(schema.connectorActionRequests)
      .where(
        and(
          eq(schema.connectorActionRequests.accountId, input.accountId),
          eq(schema.connectorActionRequests.workspaceId, input.workspaceId),
          eq(schema.connectorActionRequests.sessionId, input.sessionId),
          eq(schema.connectorActionRequests.turnId, input.turnId),
          eq(schema.connectorActionRequests.approvalId, input.approvalId),
          // Only that call's own card.
          eq(schema.connectorActionRequests.serverId, "opengeni"),
          eq(schema.connectorActionRequests.toolName, input.toolName),
        ),
      )
      .limit(1);
    return found;
  });
  const context = row?.reviewContext;
  const title = typeof context?.title === "string" ? context.title.trim() : "";
  if (!title) return undefined;
  return {
    title,
    targetFacts: context?.targetFacts ?? [],
    ...(context?.before ? { before: context.before } : {}),
    ...(context?.before && context.after ? { after: context.after } : {}),
    ...(context?.detailsOnly ? { detailsOnly: context.detailsOnly } : {}),
  };
}
