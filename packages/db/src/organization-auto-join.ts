import { sql } from "drizzle-orm";
import { rawRows, withAccountRls, type Database } from "./database";

/**
 * Reads behind automatic organization joining at sign-in (Entra SSO and a
 * deployment's default organization, apps/api/src/auth/organization-auto-join.ts).
 * Each is scoped by a person's own user id or by an organization id the
 * deployment or the organization's own settings named.
 */

/** The person's email, whether it is verified, and their name. */
export async function findAuthUserSignInProfile(
  db: Database,
  authUserId: string,
): Promise<{ email: string; emailVerified: boolean; name: string | null } | null> {
  const [row] = await rawRows<{ email: string; email_verified: boolean; name: string | null }>(
    db,
    sql`select email, email_verified, name from auth_users where id = ${authUserId}`,
  );
  return row ? { email: row.email, emailVerified: row.email_verified, name: row.name } : null;
}

/** The current emails of these accounts (deleted accounts have none). */
export async function listAuthUserEmails(db: Database, authUserIds: string[]): Promise<string[]> {
  if (authUserIds.length === 0) return [];
  const rows = await rawRows<{ email: string }>(
    db,
    sql`select email from auth_users
        where id in (select jsonb_array_elements_text(${JSON.stringify(authUserIds)}::jsonb))`,
  );
  return rows.map((row) => row.email);
}

/**
 * Everyone in the organization's workspaces (every member has their personal
 * workspace there), workspace owners and admins first, then longest-standing:
 * where automatic joining looks for a current organization admin to add
 * people. The order is deterministic, so every API
 * replica picks the same admin (and so the same idempotent join command). The
 * caller confirms each is an active organization owner or admin and stops at
 * the first.
 */
export async function listOrganizationJoinActorCandidates(
  db: Database,
  accountId: string,
): Promise<string[]> {
  const rows = await withAccountRls(db, accountId, (scoped) =>
    rawRows<{ subject_id: string }>(
      scoped,
      sql`select subject_id from workspace_memberships
          where account_id = ${accountId}::uuid and subject_id like 'user:%'
          group by subject_id
          order by bool_or(role in ('owner', 'admin')) desc, min(created_at), subject_id`,
    ),
  );
  return rows.map((row) => row.subject_id);
}

/** Whether an organization with this id exists. */
export async function managedOrganizationExists(
  db: Database,
  organizationId: string,
): Promise<boolean> {
  const [row] = await withAccountRls(db, organizationId, (scoped) =>
    rawRows<{ exists: boolean }>(
      scoped,
      sql`select exists(
        select 1 from managed_accounts where id = ${organizationId}::uuid
      ) as exists`,
    ),
  );
  return row?.exists === true;
}
