import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";
import { nestedPostgresSqlState } from "./persistence-errors";
import * as schema from "./schema";

/**
 * Session Skill sets: the Skill folders a session carries itself, stored once
 * per workspace (migration 1860, docs/session-storage-lifecycle.md, "Session
 * Skill sets").
 *
 * A set is keyed by the SHA-256 of the folders' jsonb text, so every session,
 * child and repeated chat carrying the same folders names one row through
 * `sessions.skill_set_digest`. The stored value is the jsonb the session
 * would otherwise hold inline, so readers return exactly the same folders in
 * the same order. PostgreSQL computes the digest; a CHECK constraint proves it
 * on every insert.
 *
 * A set leaves when no session names it any more: deleting a chat and
 * replacing a session's folders collect the sets they stopped naming. Writers
 * hold the set's advisory lock shared from storing it until their transaction
 * commits the session that names it; the collector deletes only when it gets
 * that lock exclusively, so it never removes a set a writer is about to name.
 * The foreign key from `sessions` is the backstop for sessions the collector's
 * row security hides: deleting a set some session still names fails and the
 * set stays.
 */

/** The set lock writers hold shared and the collector takes exclusively. */
function skillSetLockKey(workspaceId: string, digest: ReturnType<typeof sql>) {
  return sql`hashtextextended('session-skill-set:' || ${workspaceId}::text || ':' || ${digest}, 0)`;
}

/**
 * The folders of the `sessions` row in scope: its set's folders, or the
 * inline value of a row with no set. A set the row names but the reader cannot
 * find reads as NULL, which `requireSessionSkills` turns into an error.
 */
export const sessionSkillsColumn = sql<unknown[] | null>`(case
  when ${schema.sessionSkillColumns.skillSetDigest} is null then ${schema.sessionSkillColumns.skills}
  else (select skill_set.skills from session_skill_sets skill_set
    where skill_set.workspace_id = ${schema.sessionSkillColumns.workspaceId}
      and skill_set.digest = ${schema.sessionSkillColumns.skillSetDigest})
  end)`;

export class SessionSkillSetMissingError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} names a Skill set that is missing`);
    this.name = "SessionSkillSetMissingError";
  }
}

export function requireSessionSkills(sessionId: string, skills: unknown[] | null): unknown[] {
  if (skills === null) throw new SessionSkillSetMissingError(sessionId);
  return skills;
}

/**
 * Store a session's folders as its workspace's set and return the set's
 * digest, or null for no folders. Call it in the transaction that writes
 * `skill_set_digest`: the set's lock is held shared until that commit.
 */
export async function storeSessionSkillSet(
  db: Database,
  input: { accountId: string; workspaceId: string; skills: readonly unknown[] },
): Promise<string | null> {
  if (input.skills.length === 0) return null;
  const [row] = await rawRows<{ digest: string }>(
    db,
    sql`with value as materialized (
      select stored.skills,
        encode(sha256(convert_to(stored.skills::text, 'UTF8')), 'hex') as digest
      from (select ${JSON.stringify(input.skills)}::jsonb as skills) stored
    ), fenced as materialized (
      select value.skills, value.digest,
        pg_advisory_xact_lock_shared(${skillSetLockKey(input.workspaceId, sql`value.digest`)})
      from value
    ), inserted as (
      insert into session_skill_sets (account_id, workspace_id, digest, skills)
      select ${input.accountId}::uuid, ${input.workspaceId}::uuid, fenced.digest, fenced.skills
      from fenced
      on conflict (workspace_id, digest) do nothing
    )
    select digest from fenced`,
  );
  if (!row) throw new Error("storing a session Skill set returned no digest");
  return row.digest;
}

/**
 * Write a session's folders: store its set and name it. The row keeps no
 * inline copy (migration 2029): every running binary reads the set, and the
 * copy cost a whole rewrite of the folders on every write. A legacy inline
 * copy is cleared by the same statement.
 * Returns the digest the session named before, for `collectSessionSkillSets`.
 */
export async function storeSessionSkills(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    skills: readonly unknown[];
  },
): Promise<{ previousDigest: string | null; digest: string | null }> {
  const digest = await storeSessionSkillSet(db, input);
  const [row] = await rawRows<{ previous_digest: string | null }>(
    db,
    sql`update sessions updated
      set skills = '[]'::jsonb, skill_set_digest = ${digest}
      from (select previous.id, previous.skill_set_digest from sessions previous
        where previous.workspace_id = ${input.workspaceId}::uuid and previous.id = ${input.sessionId}::uuid
        for update) previous
      where updated.workspace_id = ${input.workspaceId}::uuid and updated.id = previous.id
      returning previous.skill_set_digest as previous_digest`,
  );
  if (!row) throw new Error(`Session not found: ${input.sessionId}`);
  return { previousDigest: row.previous_digest, digest };
}

/**
 * Delete the given sets of a workspace that no session names any more. A set
 * some writer is storing right now, or that a session this transaction cannot
 * see still names, stays. Each deletion runs in its own savepoint, so the
 * foreign key refusing one leaves the caller's transaction intact.
 */
export async function collectSessionSkillSets(
  db: Database,
  workspaceId: string,
  digests: readonly (string | null)[],
): Promise<number> {
  let deleted = 0;
  for (const digest of new Set(digests)) {
    if (digest === null) continue;
    try {
      deleted += await db.transaction(async (savepoint) => {
        const rows = await rawRows<{ digest: string }>(
          savepoint as unknown as Database,
          sql`delete from session_skill_sets skill_set
            where skill_set.workspace_id = ${workspaceId}::uuid and skill_set.digest = ${digest}
              and not exists (select 1 from sessions named
                where named.workspace_id = skill_set.workspace_id
                  and named.skill_set_digest = skill_set.digest)
              and pg_try_advisory_xact_lock(${skillSetLockKey(workspaceId, sql`${digest}`)})
            returning skill_set.digest`,
        );
        return rows.length;
      });
    } catch (error) {
      // 23503: a session this transaction's row security hides still names it.
      // The driver error arrives wrapped by the query builder, so the SQLSTATE
      // is read through its causes.
      if (nestedPostgresSqlState(error) !== "23503") throw error;
    }
  }
  return deleted;
}
