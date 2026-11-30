import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

/**
 * An organization's Microsoft Entra ID single sign-on (docs/entra-sso.md).
 * Authentication-tier tables without workspace RLS: every function here is
 * scoped by an organization id the caller already authorized, or by the
 * signed-in person's own user id and email.
 */
export type EntraSsoConnectionRow = {
  accountId: string;
  tenantId: string;
  tenantName: string | null;
  verifiedDomains: string[];
  domains: string[];
  enabled: boolean;
  requireSso: boolean;
  emergencyOwnerSubjectId: string | null;
  connectedBySubjectId: string;
  connectedByLabel: string | null;
  connectedAt: string;
  revision: number;
  userCount: number;
};

export class EntraSsoConflictError extends Error {
  constructor(
    readonly code:
      | "tenant_in_use"
      | "domain_in_use"
      | "domain_not_verified"
      | "revision_conflict"
      | "not_connected"
      | "emergency_owner_required",
    readonly detail?: string,
  ) {
    super(`entra_sso_${code}`);
  }
}

type ConnectionDbRow = {
  account_id: string;
  tenant_id: string;
  tenant_name: string | null;
  verified_domains: string[] | null;
  domains: string[] | null;
  enabled: boolean;
  require_sso: boolean;
  emergency_owner_subject_id: string | null;
  connected_by_subject_id: string;
  connected_by_label: string | null;
  connected_at: string | Date;
  revision: number;
  user_count: number | string;
};

function connection(row: ConnectionDbRow): EntraSsoConnectionRow {
  return {
    accountId: row.account_id,
    tenantId: row.tenant_id,
    tenantName: row.tenant_name,
    verifiedDomains: row.verified_domains ?? [],
    domains: [...(row.domains ?? [])].sort(),
    enabled: row.enabled,
    requireSso: row.require_sso,
    emergencyOwnerSubjectId: row.emergency_owner_subject_id,
    connectedBySubjectId: row.connected_by_subject_id,
    connectedByLabel: row.connected_by_label,
    connectedAt: new Date(row.connected_at).toISOString(),
    revision: Number(row.revision),
    userCount: Number(row.user_count),
  };
}

export function normalizeEmailDomain(email: string | null | undefined): string | null {
  if (typeof email !== "string") return null;
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  return domain.length >= 3 && domain.includes(".") ? domain : null;
}

export async function getEntraSsoConnection(
  db: Database,
  accountId: string,
): Promise<EntraSsoConnectionRow | null> {
  const [row] = await rawRows<ConnectionDbRow>(
    db,
    sql`select c.*,
          array(select d.domain from entra_sso_domains d where d.account_id = c.account_id) as domains,
          (select count(*) from entra_sso_users u where u.account_id = c.account_id) as user_count
        from entra_sso_connections c where c.account_id = ${accountId}::uuid`,
  );
  return row ? connection(row) : null;
}

/**
 * Records a tenant an organization admin proved with a Microsoft sign-in.
 * Reconnecting the same tenant refreshes its verified domains and keeps the
 * settings; connecting a different tenant starts over (SSO off).
 */
export async function saveEntraSsoConnection(
  db: Database,
  input: {
    accountId: string;
    tenantId: string;
    tenantName: string | null;
    verifiedDomains: string[];
    connectedBySubjectId: string;
    connectedByLabel: string | null;
  },
): Promise<EntraSsoConnectionRow> {
  const tenantId = input.tenantId.toLowerCase();
  const verified = [...new Set(input.verifiedDomains.map((domain) => domain.toLowerCase()))];
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const [owner] = await rawRows<{ account_id: string }>(
      txDb,
      sql`select account_id from entra_sso_connections where tenant_id = ${tenantId} for update`,
    );
    if (owner && owner.account_id !== input.accountId) {
      throw new EntraSsoConflictError("tenant_in_use");
    }
    const [existing] = await rawRows<{ tenant_id: string }>(
      txDb,
      sql`select tenant_id from entra_sso_connections where account_id = ${input.accountId}::uuid for update`,
    );
    if (existing && existing.tenant_id !== tenantId) {
      await txDb.execute(
        sql`delete from entra_sso_connections where account_id = ${input.accountId}::uuid`,
      );
    }
    await txDb.execute(sql`
      insert into entra_sso_connections (
        account_id, tenant_id, tenant_name, verified_domains,
        connected_by_subject_id, connected_by_label
      ) values (
        ${input.accountId}::uuid, ${tenantId}, ${input.tenantName}, ${sql.param(verified)}::text[],
        ${input.connectedBySubjectId}, ${input.connectedByLabel}
      )
      on conflict (account_id) do update set
        tenant_name = excluded.tenant_name,
        verified_domains = excluded.verified_domains,
        connected_by_subject_id = excluded.connected_by_subject_id,
        connected_by_label = excluded.connected_by_label,
        connected_at = clock_timestamp(),
        updated_at = clock_timestamp(),
        revision = entra_sso_connections.revision + 1
    `);
    // A domain Entra no longer lists as verified stops being covered.
    await txDb.execute(sql`
      delete from entra_sso_domains
      where account_id = ${input.accountId}::uuid and not (domain = any(${sql.param(verified)}::text[]))
    `);
  });
  return (await getEntraSsoConnection(db, input.accountId))!;
}

export type EntraSsoSettingsChange = {
  expectedRevision: number;
  domains?: string[];
  enabled?: boolean;
  requireSso?: boolean;
  /** Required when Require SSO turns on: the owner who keeps password and passkey sign-in. */
  emergencyOwnerSubjectId?: string | null;
};

/**
 * Applies an admin's settings change. Turning Require SSO on (or adding
 * domains while it is on) ends the sessions of that domain's people that did
 * not come from the organization's tenant, except the emergency owner's.
 * Returns the number of sessions ended.
 */
export async function updateEntraSsoConnection(
  db: Database,
  accountId: string,
  change: EntraSsoSettingsChange,
): Promise<{ connection: EntraSsoConnectionRow; endedSessions: number }> {
  const endedSessions = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const [current] = await rawRows<ConnectionDbRow>(
      txDb,
      sql`select *, null::text[] as domains, 0 as user_count from entra_sso_connections
          where account_id = ${accountId}::uuid for update`,
    );
    if (!current) throw new EntraSsoConflictError("not_connected");
    if (Number(current.revision) !== change.expectedRevision) {
      throw new EntraSsoConflictError("revision_conflict");
    }
    if (change.domains) {
      const verified = new Set(current.verified_domains ?? []);
      const domains = [...new Set(change.domains.map((domain) => domain.trim().toLowerCase()))];
      const unverified = domains.find((domain) => !verified.has(domain));
      if (unverified) throw new EntraSsoConflictError("domain_not_verified", unverified);
      const [taken] = await rawRows<{ domain: string }>(
        txDb,
        sql`select domain from entra_sso_domains
            where domain = any(${sql.param(domains)}::text[]) and account_id <> ${accountId}::uuid limit 1`,
      );
      if (taken) throw new EntraSsoConflictError("domain_in_use", taken.domain);
      await txDb.execute(sql`
        delete from entra_sso_domains
        where account_id = ${accountId}::uuid and not (domain = any(${sql.param(domains)}::text[]))
      `);
      if (domains.length) {
        await txDb.execute(sql`
          insert into entra_sso_domains (domain, account_id)
          select domain, ${accountId}::uuid from unnest(${sql.param(domains)}::text[]) as domain
          on conflict (domain) do nothing
        `);
      }
    }
    const enabled = change.enabled ?? current.enabled;
    const requireSso = enabled && (change.requireSso ?? current.require_sso);
    const emergencyOwner =
      change.emergencyOwnerSubjectId !== undefined
        ? change.emergencyOwnerSubjectId
        : current.emergency_owner_subject_id;
    if (requireSso && !emergencyOwner) {
      throw new EntraSsoConflictError("emergency_owner_required");
    }
    await txDb.execute(sql`
      update entra_sso_connections set
        enabled = ${enabled},
        require_sso = ${requireSso},
        emergency_owner_subject_id = ${requireSso ? emergencyOwner : null},
        updated_at = clock_timestamp(),
        revision = revision + 1
      where account_id = ${accountId}::uuid
    `);
    if (!requireSso) return 0;
    const ended = await rawRows<{ id: string }>(
      txDb,
      sql`delete from auth_sessions s
          using auth_users u
          where s.user_id = u.id
            and lower(split_part(u.email, '@', 2)) in (
              select d.domain from entra_sso_domains d where d.account_id = ${accountId}::uuid
            )
            and ('user:' || u.id) is distinct from ${emergencyOwner}
            and s.microsoft_tenant_id is distinct from ${current.tenant_id}
          returning s.id`,
    );
    return ended.length;
  });
  return { connection: (await getEntraSsoConnection(db, accountId))!, endedSessions };
}

export async function deleteEntraSsoConnection(db: Database, accountId: string): Promise<void> {
  await db.execute(sql`delete from entra_sso_connections where account_id = ${accountId}::uuid`);
}

/** The SSO that covers an email address, if its organization turned SSO on. */
export type EntraSsoPolicy = {
  accountId: string;
  tenantId: string;
  requireSso: boolean;
  emergencyOwnerSubjectId: string | null;
};

export async function findEntraSsoPolicyForEmail(
  db: Database,
  email: string | null | undefined,
): Promise<EntraSsoPolicy | null> {
  const domain = normalizeEmailDomain(email);
  if (!domain) return null;
  const [row] = await rawRows<{
    account_id: string;
    tenant_id: string;
    require_sso: boolean;
    emergency_owner_subject_id: string | null;
  }>(
    db,
    sql`select c.account_id, c.tenant_id, c.require_sso, c.emergency_owner_subject_id
        from entra_sso_domains d
        join entra_sso_connections c on c.account_id = d.account_id
        where d.domain = ${domain} and c.enabled`,
  );
  return row
    ? {
        accountId: row.account_id,
        tenantId: row.tenant_id,
        requireSso: row.require_sso,
        emergencyOwnerSubjectId: row.emergency_owner_subject_id,
      }
    : null;
}

/** Whether a tenant's turned-on SSO covers this email domain (Entra verified it). */
export async function entraSsoCoversDomain(
  db: Database,
  tenantId: string,
  email: string | null | undefined,
): Promise<boolean> {
  const policy = await findEntraSsoPolicyForEmail(db, email);
  return policy !== null && policy.tenantId === tenantId.toLowerCase();
}

export async function findAuthUserEmail(db: Database, authUserId: string): Promise<string | null> {
  const [row] = await rawRows<{ email: string }>(
    db,
    sql`select email from auth_users where id = ${authUserId}`,
  );
  return row?.email ?? null;
}

/** The Microsoft identity (`tid:oid`) linked to a person, if any. */
export async function findMicrosoftIdentity(
  db: Database,
  authUserId: string,
): Promise<{ tenantId: string; objectId: string } | null> {
  const [row] = await rawRows<{ account_id: string }>(
    db,
    sql`select account_id from auth_identities
        where user_id = ${authUserId} and provider_id = 'microsoft'
        order by updated_at desc limit 1`,
  );
  const [tenantId, objectId] = row?.account_id.split(":") ?? [];
  return tenantId && objectId ? { tenantId, objectId } : null;
}

/** Records a successful SSO sign-in: the daily check restarts and any pause clears. */
export async function recordEntraSsoSignIn(
  db: Database,
  input: { authUserId: string; accountId: string; tenantId: string; objectId: string },
): Promise<void> {
  await db.execute(sql`
    insert into entra_sso_users (auth_user_id, account_id, tenant_id, object_id, next_check_at, last_checked_at)
    values (${input.authUserId}, ${input.accountId}::uuid, ${input.tenantId}, ${input.objectId},
            clock_timestamp() + interval '1 day', clock_timestamp())
    on conflict (auth_user_id) do update set
      account_id = excluded.account_id,
      tenant_id = excluded.tenant_id,
      object_id = excluded.object_id,
      next_check_at = excluded.next_check_at,
      last_checked_at = excluded.last_checked_at,
      failure_count = 0,
      access_paused_at = null
  `);
}

export async function isEntraSsoAccessPaused(db: Database, authUserId: string): Promise<boolean> {
  const [row] = await rawRows<{ paused: boolean }>(
    db,
    sql`select u.access_paused_at is not null as paused from entra_sso_users u
        join entra_sso_connections c on c.account_id = u.account_id and c.enabled
        where u.auth_user_id = ${authUserId}`,
  );
  return row?.paused === true;
}

export type DueEntraSsoUser = { authUserId: string; accountId: string; tenantId: string };

/**
 * Claims people whose daily check is due. The claim moves their next check
 * an hour out, so a crashed check retries and two API replicas never check
 * the same person at once.
 */
export async function claimDueEntraSsoUsers(
  db: Database,
  limit: number,
): Promise<DueEntraSsoUser[]> {
  const rows = await rawRows<{ auth_user_id: string; account_id: string; tenant_id: string }>(
    db,
    sql`update entra_sso_users u set next_check_at = clock_timestamp() + interval '1 hour'
        where u.auth_user_id in (
          select su.auth_user_id from entra_sso_users su
          join entra_sso_connections c on c.account_id = su.account_id and c.enabled
          where su.access_paused_at is null and su.next_check_at <= clock_timestamp()
          order by su.next_check_at
          limit ${limit}
          for update of su skip locked
        )
        returning u.auth_user_id, u.account_id, u.tenant_id`,
  );
  return rows.map((row) => ({
    authUserId: row.auth_user_id,
    accountId: row.account_id,
    tenantId: row.tenant_id,
  }));
}

export async function settleEntraSsoCheck(
  db: Database,
  authUserId: string,
  outcome: "allowed" | "retry",
): Promise<void> {
  await db.execute(
    outcome === "allowed"
      ? sql`update entra_sso_users set next_check_at = clock_timestamp() + interval '1 day',
              last_checked_at = clock_timestamp(), failure_count = 0
            where auth_user_id = ${authUserId}`
      : sql`update entra_sso_users set failure_count = failure_count + 1
            where auth_user_id = ${authUserId}`,
  );
}

/**
 * Microsoft refused: end every session of the person, revoke the agents they
 * connected over MCP OAuth, and pause their personal API keys.
 */
export async function pauseEntraSsoUser(db: Database, authUserId: string): Promise<number> {
  return await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const subjectId = `user:${authUserId}`;
    await txDb.execute(sql`
      update entra_sso_users set access_paused_at = clock_timestamp(),
        last_checked_at = clock_timestamp()
      where auth_user_id = ${authUserId}
    `);
    await txDb.execute(sql`update mcp_oauth_refresh_tokens
      set revoked_at = coalesce(revoked_at, clock_timestamp())
      where subject_id = ${subjectId} and revoked_at is null`);
    await txDb.execute(sql`update mcp_oauth_access_tokens
      set revoked_at = coalesce(revoked_at, clock_timestamp())
      where subject_id = ${subjectId} and revoked_at is null`);
    const ended = await rawRows<{ id: string }>(
      txDb,
      sql`delete from auth_sessions where user_id = ${authUserId} returning id`,
    );
    return ended.length;
  });
}
