import { sql, type SQL } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";

declare const privateSubject: unique symbol;

/**
 * The person whose private things (personal Skills, personal instructions,
 * Only me Knowledge and files) may be read right now. Every reader of private
 * things takes this type, and there are only two ways to get one: resolve it
 * for the person an agent works for ({@link privateSubjectSql}), or be that
 * person ({@link ownPrivateSubject}). The raw id of the person a turn works
 * for stays what it was: identity, billing and history, never a read.
 */
export type PrivateSubjectId = string & { readonly [privateSubject]: true };

/**
 * The authenticated person themselves is asking for their own private things.
 * Never pass the person an agent turn works for: they may have left.
 */
export function ownPrivateSubject(authenticatedSubjectId: string): PrivateSubjectId {
  return authenticatedSubjectId as PrivateSubjectId;
}

/** Types the column a {@link privateSubjectSql} expression was selected as. */
export function privateSubjectFromRow(value: string | null | undefined): PrivateSubjectId | null {
  return (value ?? null) as PrivateSubjectId | null;
}

/**
 * The one rule for whose private things a turn may use, as an SQL expression
 * for a statement that already runs: `subjectId` itself, or null once that
 * person provably left the workspace. The rule is the database function
 * `opengeni_private.private_subject` (migration 2126), which the check on
 * Only me documents calls too.
 *
 * It names a subject and so answers for ANY subject; it is not an
 * authorization. Use it only for the person a live turn is already bound to.
 * The transaction must be scoped to `accountId`.
 */
export function privateSubjectSql(input: {
  accountId: string | SQL;
  workspaceId: string;
  subjectId: SQL;
}): SQL {
  const { accountId, workspaceId, subjectId } = input;
  return sql`opengeni_private.private_subject(${accountId}::uuid, ${workspaceId}::uuid, ${subjectId})`;
}

/** {@link privateSubjectSql} on its own, where no statement can carry it. */
export async function readPrivateSubject(
  db: Database,
  input: { accountId: string; workspaceId: string; subjectId: string },
): Promise<PrivateSubjectId | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: null },
    async (scopedDb) => {
      const [row] = await rawRows<{ person: string | null }>(
        scopedDb,
        sql`select ${privateSubjectSql({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: sql`${input.subjectId}::text`,
        })} as person`,
      );
      return privateSubjectFromRow(row?.person);
    },
  );
}
