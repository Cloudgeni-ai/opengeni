import type { AccessGrant, AccessPrincipalKind } from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, dbBindingFor, rawRows, withWorkspaceRls } from "../database";
import {
  joinedWorkspaceIsNotPersonal,
  membershipOutsidePersonalWorkspace,
} from "../personal-workspace-membership";
import { normalizeWorkspaceMembershipPermissions } from "../workspace-membership-permissions";

export async function getWorkspaceGrant(
  db: Database,
  subjectId: string,
  workspaceId: string,
  provenance?: { principalKind?: AccessPrincipalKind },
): Promise<AccessGrant | null> {
  // A bare membership grant, never a Personal workspace's own row: whoever
  // names the owner's subject would otherwise reach it. See
  // membershipOutsidePersonalWorkspace.
  const [row] = await db
    .select({
      membership: schema.workspaceMemberships,
      workspace: schema.workspaces,
    })
    .from(schema.workspaceMemberships)
    .innerJoin(schema.workspaces, eq(schema.workspaceMemberships.workspaceId, schema.workspaces.id))
    .where(
      and(
        eq(schema.workspaceMemberships.subjectId, subjectId),
        eq(schema.workspaceMemberships.workspaceId, workspaceId),
        joinedWorkspaceIsNotPersonal(),
      ),
    )
    .limit(1);
  return row
    ? {
        workspaceId: row.workspace.id,
        accountId: row.workspace.accountId,
        subjectId: row.membership.subjectId,
        ...(row.membership.subjectLabel ? { subjectLabel: row.membership.subjectLabel } : {}),
        permissions: normalizeWorkspaceMembershipPermissions(row.membership.permissions),
        ...(provenance?.principalKind ? { principalKind: provenance.principalKind } : {}),
      }
    : null;
}

// removeWorkspaceMember moved to ./organization-membership-lifecycle: removal is
// now the fenced SECURITY DEFINER teardown from migration 0278.

/**
 * Resolve a managed user email to its user id.
 *
 * STANDALONE (default, unchanged): the `auth_users` table is owned by Better
 * Auth and is NOT in the Drizzle schema, so this runs the raw parameterized
 * select below — matching emails case-insensitively, returning the id or null.
 *
 * EMBEDDED (Step I `userLookup` port): when the handle was built via
 * `createDb({ userLookup })` (or registered with `registerDbBinding`), this
 * delegates to the host's resolver instead — so a host whose identity lives in
 * a different IdP/table/driver never forces Opengeni to touch `auth_users`. The
 * raw query also assumes the postgres-js array-shaped `db.execute` result; the
 * port is the cross-driver escape hatch for that too.
 *
 * Used to add an already-registered user to a workspace; email invites for
 * unknown users are deferred.
 */
export async function getManagedUserByEmail(db: Database, email: string): Promise<string | null> {
  const binding = dbBindingFor(db);
  if (binding?.userLookup) {
    return await binding.userLookup(db, email);
  }
  const rows = await db.execute(sql<{ id: string }>`
    select id from auth_users where lower(email) = lower(${email}) limit 1
  `);
  return (rows as unknown as Array<{ id?: string }>)[0]?.id ?? null;
}

/** True once any managed account exists (the first-account setup code). */
export async function managedAccountsExist(db: Database): Promise<boolean> {
  const rows = await db.execute(sql<{ present: boolean }>`
    select exists (select 1 from auth_users) as present
  `);
  return (rows as unknown as Array<{ present?: boolean }>)[0]?.present === true;
}

/**
 * Resolve the safe profile fields organization administrators need to manage
 * their own roster. Embedded deployments can provide the same projection
 * through `userProfileLookup` without exposing their identity store schema.
 */
export async function getManagedUserProfilesByIds(
  db: Database,
  userIds: readonly string[],
): Promise<Array<{ id: string; name: string | null; email: string }>> {
  const uniqueUserIds = [...new Set(userIds.filter(Boolean))];
  if (uniqueUserIds.length === 0) return [];
  const binding = dbBindingFor(db);
  if (binding?.userProfileLookup) {
    return await binding.userProfileLookup(db, uniqueUserIds);
  }
  return await rawRows<{ id: string; name: string | null; email: string }>(
    db,
    sql`select id, name, email from auth_users where id in (${sql.join(
      uniqueUserIds.map((userId) => sql`${userId}`),
      sql`, `,
    )})`,
  );
}

/** The longest person name {@link readWorkspacePeople} returns. */
export const WORKSPACE_PERSON_NAME_MAX = 200;

/** A person as tools show them: a stable public id and, when known, a name. */
export type WorkspacePerson = { personId: string; name: string | null };

/**
 * The stable public id of a person: an account's user id (`user:<id>`), or an
 * embedding product's end user (`external_user:`) by the id the product knows
 * them by, its `externalId`, written `<source>/<externalId>` when its source
 * is not `"default"`. An end user whose product id is not on record keeps the
 * id of their subject. Never a raw subject string.
 */
export function workspacePersonId(
  subjectId: string,
  product?: { source: string; externalId: string } | null,
): string {
  if (subjectId.startsWith("external_user:")) {
    if (product)
      return product.source === "default"
        ? product.externalId
        : `${product.source}/${product.externalId}`;
    return subjectId.slice("external_user:".length);
  }
  return subjectId.startsWith("user:") ? subjectId.slice("user:".length) : subjectId;
}

/**
 * Each person (`user:` and `external_user:` subjects) as the members of a
 * workspace see them: their {@link workspacePersonId} and their name. The name
 * is the one on their account or the display name their product sent, else
 * their member name in the workspace, else that account's or profile's email.
 * A member name is usually the email the account signed up with, so a real
 * name comes first. Display only: a failed profile lookup leaves that name
 * (or product id) out rather than failing the caller.
 */
export async function readWorkspacePeople(
  db: Database,
  workspaceId: string,
  subjectIds: readonly string[],
): Promise<Map<string, WorkspacePerson>> {
  const subjects = [
    ...new Set(
      subjectIds.filter((id) => id.startsWith("user:") || id.startsWith("external_user:")),
    ),
  ];
  if (subjects.length === 0) return new Map();
  const externalSubjects = subjects.filter((id) => id.startsWith("external_user:"));
  const userIds = subjects
    .filter((id) => id.startsWith("user:"))
    .map((id) => id.slice("user:".length));
  const inExternal = sql.join(
    externalSubjects.map((subjectId) => sql`${subjectId}`),
    sql`, `,
  );
  const [members, externalProfiles, productIds, userProfiles] = await Promise.all([
    withWorkspaceRls(db, workspaceId, (scoped) =>
      scoped
        .select({
          subjectId: schema.workspaceMemberships.subjectId,
          subjectLabel: schema.workspaceMemberships.subjectLabel,
        })
        .from(schema.workspaceMemberships)
        .where(
          and(
            eq(schema.workspaceMemberships.workspaceId, workspaceId),
            inArray(schema.workspaceMemberships.subjectId, subjects),
            membershipOutsidePersonalWorkspace(),
          ),
        ),
    ),
    externalSubjects.length === 0
      ? []
      : withWorkspaceRls(db, workspaceId, (scoped) =>
          rawRows<{ subject_id: string; display_name: string | null; email: string | null }>(
            scoped,
            sql`select profile.subject_id, profile.display_name, profile.email
              from organization_end_user_profiles profile
              join workspaces workspace on workspace.account_id = profile.account_id
              where workspace.id = ${workspaceId}::uuid
                and profile.subject_id in (${inExternal})`,
          ),
        ).catch(() => []),
    externalSubjects.length === 0
      ? []
      : withWorkspaceRls(db, workspaceId, (scoped) =>
          rawRows<{ subject_id: string; source: string; external_id: string }>(
            scoped,
            sql`select label.subject_id, label.source, label.external_id
              from organization_end_user_labels label
              join workspaces workspace on workspace.account_id = label.account_id
              where workspace.id = ${workspaceId}::uuid
                and label.subject_id in (${inExternal})`,
          ),
        ).catch(() => []),
    getManagedUserProfilesByIds(db, userIds).catch(() => []),
  ]);
  const profiles = new Map<string, { name: string | null; email: string | null }>();
  for (const profile of externalProfiles)
    profiles.set(profile.subject_id, { name: profile.display_name, email: profile.email });
  for (const profile of userProfiles)
    profiles.set(`user:${profile.id}`, { name: profile.name, email: profile.email });
  const products = new Map(
    productIds.map((row) => [row.subject_id, { source: row.source, externalId: row.external_id }]),
  );
  const labels = new Map(members.map((member) => [member.subjectId, member.subjectLabel]));
  const people = new Map<string, WorkspacePerson>();
  for (const subjectId of subjects) {
    const profile = profiles.get(subjectId);
    const name = [profile?.name, labels.get(subjectId), profile?.email]
      .map((candidate) => candidate?.trim())
      .find(Boolean);
    people.set(subjectId, {
      personId: workspacePersonId(subjectId, products.get(subjectId)),
      name: name ? name.slice(0, WORKSPACE_PERSON_NAME_MAX) : null,
    });
  }
  return people;
}

/**
 * A person's verified email address in lowercase, or null when the subject is
 * not a managed user (`user:<id>`), has no email, or has not verified it.
 * Embedded hosts answer through their `userProfileLookup`; their address
 * counts only when the profile says `emailVerified: true`.
 */
export async function getVerifiedSubjectEmail(
  db: Database,
  subjectId: string,
): Promise<string | null> {
  if (!subjectId.startsWith("user:")) return null;
  const userId = subjectId.slice("user:".length);
  if (!userId) return null;
  const binding = dbBindingFor(db);
  if (binding?.userProfileLookup) {
    const [profile] = await binding.userProfileLookup(db, [userId]);
    if (profile?.emailVerified !== true) return null;
    return profile.email?.trim().toLowerCase() || null;
  }
  const [row] = await rawRows<{ email: string | null }>(
    db,
    sql`select email from auth_users where id = ${userId} and email_verified is true limit 1`,
  );
  return row?.email?.trim().toLowerCase() || null;
}

/**
 * A workspace member's name as the workspace's people list shows it: their
 * profile name, else the label their membership was given, else their email.
 * Null when none is known.
 */
export async function workspaceMemberDisplayName(
  db: Database,
  input: { workspaceId: string; subjectId: string },
): Promise<string | null> {
  // A deployment without managed profiles still has membership labels.
  const [profile] = input.subjectId.startsWith("user:")
    ? await getManagedUserProfilesByIds(db, [input.subjectId.slice("user:".length)]).catch(() => [])
    : [];
  const name = profile?.name?.trim();
  if (name) return name;
  const [membership] = await withWorkspaceRls(db, input.workspaceId, async (scopedDb) =>
    scopedDb
      .select({ subjectLabel: schema.workspaceMemberships.subjectLabel })
      .from(schema.workspaceMemberships)
      .where(
        and(
          eq(schema.workspaceMemberships.workspaceId, input.workspaceId),
          eq(schema.workspaceMemberships.subjectId, input.subjectId),
        ),
      )
      .limit(1),
  );
  return membership?.subjectLabel?.trim() || profile?.email?.trim() || null;
}
