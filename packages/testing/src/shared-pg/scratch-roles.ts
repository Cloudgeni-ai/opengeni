import postgres from "postgres";
import {
  type ProcessIdentity,
  currentProcessIdentity,
  databaseOwnerComment,
  isPerTestDatabaseName,
  ownerStatus,
  parseDatabaseOwnerComment,
  quoteIdent,
  quoteLiteral,
} from "./ownership";
import { type ObservationState, type ReapOptions, type ReapResult, short } from "./reap-options";
import { ADMIN_URL, NATIVE_PG_URL } from "./server";
import { reaperNote } from "./state-files";
import { escapeRegExp } from "@opengeni/contracts/values";

/**
 * Scratch login roles tests create on the shared cluster:
 * `opengeni_bypass_<32 hex>` and `migration_<4 digits>_<32 hex>`. A PostgreSQL
 * regular expression (also valid in JavaScript).
 */
export const SCRATCH_ROLE_PATTERN = "^(opengeni_bypass_|migration_[0-9]{4}_)[0-9a-f]{32}$";

/** The scratch-role pattern, or `<rolePrefix><32 hex>` for a scoped prefix. */
export function scratchRolePattern(rolePrefix?: string): string {
  return rolePrefix ? `^${escapeRegExp(rolePrefix)}[0-9a-f]{32}$` : SCRATCH_ROLE_PATTERN;
}

export function isScratchTestRoleName(name: string, rolePrefix?: string): boolean {
  return new RegExp(scratchRolePattern(rolePrefix), "u").test(name);
}

/**
 * In the database `sql` is connected to, revoke every privilege held by
 * scratch roles matching `pattern` (or only `onlyRole`), with DROP OWNED BY.
 * Some migrations copy grants to every existing role that already has certain
 * privileges, so a template built while a test's scratch role exists would
 * otherwise carry grants to it into every clone, and the role could then
 * never be dropped. A role that owns objects here is left alone, since DROP
 * OWNED BY would drop them. Returns the roles scrubbed.
 */
export async function scrubScratchRoleGrants(
  sql: postgres.Sql,
  options: { pattern?: string; onlyRole?: string } = {},
): Promise<string[]> {
  const roles = await sql<{ rolname: string }[]>`
    SELECT r.rolname
      FROM pg_roles r
     WHERE r.rolname ~ ${options.pattern ?? SCRATCH_ROLE_PATTERN}
       AND (${options.onlyRole ?? null}::text IS NULL OR r.rolname = ${options.onlyRole ?? null})
       AND EXISTS (
             SELECT 1 FROM pg_shdepend s
              WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = r.oid
                AND s.deptype IN ('a', 'r')
                AND s.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database())))
       AND NOT EXISTS (
             SELECT 1 FROM pg_shdepend s
              WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = r.oid
                AND s.deptype = 'o'
                AND s.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database())))
     ORDER BY r.rolname`;
  const scrubbed: string[] = [];
  for (const { rolname } of roles) {
    await sql.unsafe(`DROP OWNED BY ${quoteIdent(rolname)}`);
    scrubbed.push(rolname);
  }
  return scrubbed;
}

/**
 * Remove every role membership (both directions) of scratch test roles whose
 * owner provably died and that have no connection. A run killed mid-test can
 * leave its scratch role a member of `opengeni_app`, which makes every other
 * run's role provisioning refuse to normalize `opengeni_app` until the role
 * is gone. This is quick (catalog only) and runs on acquisition; the
 * background reaper drops the role and its grants later. Roles without an
 * owner record, or with an owner this process cannot verify, are left alone.
 * Best effort: never throws. Returns the roles it detached.
 */
export async function detachDeadScratchRoles(
  sql: postgres.Sql,
  options: {
    rolePrefix?: string;
    here?: ProcessIdentity;
    probe?: ReapOptions["probe"];
    sameMachineServer?: boolean;
  } = {},
): Promise<string[]> {
  const detached: string[] = [];
  try {
    const roles = await sql<{ rolname: string; comment: string | null; connections: number }[]>`
      SELECT r.rolname, shobj_description(r.oid, 'pg_authid') AS comment,
             (SELECT count(*)::int FROM pg_stat_activity a WHERE a.usesysid = r.oid) AS connections
        FROM pg_roles r
       WHERE r.rolname ~ ${scratchRolePattern(options.rolePrefix)}
         AND EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid)`;
    const here = options.here ?? currentProcessIdentity();
    for (const role of roles) {
      if (!isScratchTestRoleName(role.rolname, options.rolePrefix) || role.connections > 0)
        continue;
      const owner = parseDatabaseOwnerComment(role.comment);
      if (
        !owner ||
        ownerStatus(owner, here, options.probe, {
          sameMachine: options.sameMachineServer === true,
        }) !== "dead"
      ) {
        continue;
      }
      try {
        const memberships = await sql<{ granted: string; member: string; grantor: string }[]>`
          SELECT g.rolname AS granted, r.rolname AS member, gr.rolname AS grantor
            FROM pg_auth_members m
            JOIN pg_roles g ON g.oid = m.roleid
            JOIN pg_roles r ON r.oid = m.member
            JOIN pg_roles gr ON gr.oid = m.grantor
           WHERE g.rolname = ${role.rolname} OR r.rolname = ${role.rolname}`;
        for (const { granted, member, grantor } of memberships) {
          const revoke = `REVOKE ${quoteIdent(granted)} FROM ${quoteIdent(member)}`;
          // GRANTED BY another role needs PostgreSQL 16; older servers only
          // know grants by the current user.
          await sql
            .unsafe(`${revoke} GRANTED BY ${quoteIdent(grantor)}`)
            .catch(() => sql.unsafe(revoke));
        }
        // A plain REVOKE of someone else's grant only warns: report what is
        // actually gone.
        const [left] = await sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_auth_members m
            JOIN pg_roles r ON r.rolname = ${role.rolname}
           WHERE m.member = r.oid OR m.roleid = r.oid`;
        if ((left?.n ?? 0) > 0) {
          void reaperNote(`could not detach ${role.rolname}: ${left?.n} membership(s) remain`);
          continue;
        }
        detached.push(role.rolname);
      } catch (error) {
        void reaperNote(`could not detach ${role.rolname}: ${String(error)}`);
      }
    }
  } catch (error) {
    void reaperNote(`could not check scratch roles: ${String(error)}`);
  }
  if (detached.length > 0) {
    void reaperNote(`detached dead scratch role(s) from their memberships: ${detached.join(" ")}`);
  }
  return detached;
}

let scratchRolesDetached = false;

/** detachDeadScratchRoles once per process on this harness's cluster. */
export async function detachDeadScratchRolesOnce(): Promise<void> {
  if (scratchRolesDetached || process.env.OPENGENI_TEST_PG_REAP?.trim() === "0") return;
  scratchRolesDetached = true;
  const scope = process.env.OPENGENI_TEST_PG_REAP_SCOPE?.trim();
  const scoped = scope && /^og_[a-z0-9_]+$/u.test(scope) ? scope : undefined;
  let sql: postgres.Sql | null = null;
  try {
    sql = postgres(ADMIN_URL, {
      max: 1,
      connect_timeout: 10,
      onnotice: () => undefined,
      connection: { lock_timeout: 2000, statement_timeout: 30_000, application_name: "og-reaper" },
    });
    await detachDeadScratchRoles(sql, {
      ...(scoped ? { rolePrefix: `${scoped}bypass_` } : {}),
      sameMachineServer: !NATIVE_PG_URL,
    });
  } catch (error) {
    void reaperNote(`could not check scratch roles: ${String(error)}`);
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => undefined);
  }
}

/**
 * Record this process as the owner of a scratch role a test just created on
 * the shared cluster (named to match SCRATCH_ROLE_PATTERN), so the reaper can
 * drop it, with its memberships, if the test dies before dropping it. Best
 * effort: without the record the reaper falls back to its idle-window rule.
 */
export async function recordTestRoleOwner(sql: postgres.Sql, roleName: string): Promise<void> {
  await sql
    .unsafe(`COMMENT ON ROLE ${quoteIdent(roleName)} IS ${quoteLiteral(databaseOwnerComment())}`)
    .catch(
      (error: unknown) =>
        void reaperNote(`could not record owner of ${roleName}: ${String(error)}`),
    );
}

export function isTemplateDatabaseName(
  name: string,
  templatePrefix = "og_test_template_",
): boolean {
  return new RegExp(`^${escapeRegExp(templatePrefix)}[0-9a-f]{12}(_w[0-9a-f]{8})?$`, "u").test(
    name,
  );
}

/**
 * Drop scratch login roles (see SCRATCH_ROLE_PATTERN) that tests left behind,
 * with the same rules as databases: a provably dead owner, or, without a
 * checkable owner, no connection at any pass across the idle window. A role
 * with a live owner, a current connection or any other comment is kept.
 * Privileges it still holds in any database (for example grants a template
 * build copied to it) are revoked there first, a template only under the
 * container lock; a role that owns objects anywhere is kept and noted. DROP
 * ROLE also removes the role's memberships in both directions.
 */
export async function reapScratchRoles(
  sql: postgres.Sql,
  context: {
    rolePrefix: string | undefined;
    scopePrefix: string;
    templatePrefix: string;
    adminUrl: string;
    withTemplateLock: <T>(fn: () => Promise<T>) => Promise<T>;
    observations: ObservationState;
    nextObservations: ObservationState;
    idleWindowMs: number;
    foreignIdleWindowMs: number;
    unownedRoleIdleWindowMs: number;
    maxDrops: number;
    halted: () => boolean;
    dryRun: boolean;
    here: ProcessIdentity;
    sameMachine: boolean;
    probe: ReapOptions["probe"];
    now: () => number;
    result: ReapResult;
  },
): Promise<void> {
  const { result, now } = context;
  const pattern = scratchRolePattern(context.rolePrefix);
  let roles: { oid: string; rolname: string; comment: string | null; connections: number }[];
  try {
    roles = (await sql`
      SELECT r.oid::text AS oid, r.rolname,
             shobj_description(r.oid, 'pg_authid') AS comment,
             (SELECT count(*)::int FROM pg_stat_activity a WHERE a.usesysid = r.oid) AS connections
        FROM pg_roles r
       WHERE r.rolname ~ ${pattern}
    `) as unknown as typeof roles;
  } catch (error) {
    result.errors.push(`roles: ${short(error)}`);
    return;
  }
  for (const role of roles) {
    if (!isScratchTestRoleName(role.rolname, context.rolePrefix)) continue;
    if (role.connections > 0) {
      result.kept += 1;
      continue;
    }
    const owner = parseDatabaseOwnerComment(role.comment);
    if (!owner && role.comment) {
      result.kept += 1; // annotated by someone: leave it
      continue;
    }
    const status = owner
      ? ownerStatus(owner, context.here, context.probe, { sameMachine: context.sameMachine })
      : "unknown";
    if (status === "alive") {
      result.kept += 1;
      continue;
    }
    if (status !== "dead") {
      // Roles have no session counter, so passes only see connections at
      // that moment: an unowned role (from a checkout that predates owner
      // records) waits well past any test's lifetime.
      const window = owner
        ? context.foreignIdleWindowMs
        : Math.max(context.idleWindowMs, context.unownedRoleIdleWindowMs);
      const previous = context.observations.roles[role.rolname];
      const since = previous && previous.oid === role.oid ? previous.since : now();
      context.nextObservations.roles[role.rolname] = { oid: role.oid, sessions: "0", since };
      if (now() - since < window) {
        result.kept += 1;
        continue;
      }
    }
    if (result.rolesDropped.length >= context.maxDrops || context.halted()) {
      result.kept += 1;
      result.complete = false;
      continue;
    }
    if (context.dryRun) {
      result.rolesDropped.push(role.rolname);
      continue;
    }
    try {
      // Re-check right before dropping: DROP ROLE does not wait for sessions.
      const [busy] = await sql`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE usesysid = ${role.oid}::oid`;
      if ((busy?.n as number) > 0) {
        result.kept += 1;
        continue;
      }
      if (!(await revokeScratchRoleEverywhere(sql, role, context))) {
        result.kept += 1;
        continue;
      }
      await sql.unsafe(`DROP ROLE ${quoteIdent(role.rolname)}`);
      result.rolesDropped.push(role.rolname);
      delete context.nextObservations.roles[role.rolname];
    } catch (error) {
      // Already gone: its test or another reaper dropped it.
      if ((error as { code?: unknown })?.code === "42704") {
        delete context.nextObservations.roles[role.rolname];
        continue;
      }
      result.kept += 1;
      result.errors.push(`${role.rolname}: ${short(error)}`);
    }
  }
}

/**
 * Revoke a dead scratch role's privileges in every database that records any
 * (pg_shdepend), so DROP ROLE can succeed. Returns false (with a note) when
 * it cannot: the role owns objects, a database refuses connections, or a
 * revoke fails. A template is changed only under the container lock, so no
 * build or prune runs meanwhile; a concurrent clone retries until this short
 * connection ends.
 */
async function revokeScratchRoleEverywhere(
  sql: postgres.Sql,
  role: { oid: string; rolname: string },
  context: {
    rolePrefix: string | undefined;
    scopePrefix: string;
    templatePrefix: string;
    adminUrl: string;
    withTemplateLock: <T>(fn: () => Promise<T>) => Promise<T>;
    halted: () => boolean;
    now: () => number;
    result: ReapResult;
  },
): Promise<boolean> {
  const databases = await sql<
    {
      datname: string | null;
      datistemplate: boolean | null;
      datallowconn: boolean | null;
      owns: boolean;
    }[]
  >`
    SELECT d.datname, d.datistemplate, d.datallowconn, bool_or(s.deptype = 'o') AS owns
      FROM pg_shdepend s
      LEFT JOIN pg_database d ON d.oid = s.dbid
     WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = ${role.oid}::oid
     GROUP BY d.datname, d.datistemplate, d.datallowconn
     ORDER BY d.datname`;
  // A null name is a dependency on a shared object (a database, tablespace
  // or the role catalog itself), which is outside the test databases too.
  const owned = databases
    .filter((database) => database.owns)
    .map((database) => database.datname ?? "shared objects");
  if (owned.length > 0) {
    context.result.errors.push(`${role.rolname}: owns objects in ${owned.slice(0, 3).join(", ")}`);
    return false;
  }
  // Only ever connect to the harness's own databases: never `postgres`,
  // `template1` or anything else on a shared or developer cluster.
  const foreign = databases
    .map((database) => database.datname ?? "shared objects")
    .filter(
      (name) =>
        !isPerTestDatabaseName(name, context.scopePrefix, context.templatePrefix) &&
        !isTemplateDatabaseName(name, context.templatePrefix),
    );
  if (foreign.length > 0) {
    context.result.errors.push(
      `${role.rolname}: has privileges outside test databases (${foreign.slice(0, 3).join(", ")})`,
    );
    return false;
  }
  for (const database of databases) {
    if (context.halted()) {
      context.result.complete = false;
      return false;
    }
    if (!database.datallowconn) {
      context.result.errors.push(`${role.rolname}: ${database.datname} refuses connections`);
      return false;
    }
    const revoke = async () => {
      const url = new URL(context.adminUrl);
      url.pathname = `/${database.datname}`;
      const target = postgres(url.toString(), {
        max: 1,
        connect_timeout: 10,
        onnotice: () => undefined,
        connection: {
          lock_timeout: 2000,
          statement_timeout: 60_000,
          application_name: "og-reaper",
        },
      });
      try {
        await scrubScratchRoleGrants(target, {
          pattern: scratchRolePattern(context.rolePrefix),
          onlyRole: role.rolname,
        });
      } finally {
        await target.end({ timeout: 5 }).catch(() => undefined);
      }
    };
    try {
      if (database.datistemplate) await context.withTemplateLock(revoke);
      else await revoke();
    } catch (error) {
      // Dropped meanwhile: nothing left to revoke there.
      if ((error as { code?: unknown })?.code === "3D000") continue;
      context.result.errors.push(`${role.rolname} in ${database.datname}: ${short(error)}`);
      return false;
    }
  }
  return true;
}
