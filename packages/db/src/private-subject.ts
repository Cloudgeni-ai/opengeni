import { sql, type SQL } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";
import { rawMembershipOutsidePersonalWorkspace } from "./personal-workspace-membership";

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
 * person provably left the workspace. Left means their organization has a
 * record of them that gives no access here: suspended, revoked, or removed from
 * the workspace. Someone it has no record of (known only from a host's signed
 * token) has not provably left, and a service or key is not a person who can.
 *
 * It names a subject and so answers for ANY subject; it is not an
 * authorization. Use it only for the person a live turn is already bound to.
 *
 * `list_self_organization_memberships` answers only for the transaction's own
 * subject, so the expression sets that subject, asks, and restores it together
 * with the marker the function leaves behind. Each step is a MATERIALIZED CTE
 * that selects from the previous one, so PostgreSQL runs them in that order
 * and nothing else in the statement runs in between. An error rolls the
 * transaction-local settings back with the transaction. The transaction must
 * be scoped to `accountId`.
 */
export function privateSubjectSql(input: {
  accountId: string;
  workspaceId: string;
  subjectId: SQL;
}): SQL {
  const { subjectId } = input;
  return sql`(case
    when ${subjectId} not like 'user:%' and ${subjectId} not like 'external_user:%' then ${subjectId}
    when ${subjectId} is not null then (
      with prior as materialized (
        select coalesce(current_setting('opengeni.subject_id', true), '') as subject,
          coalesce(current_setting('opengeni.organization_tenancy_lifecycle', true), '') as marker
      ), named as materialized (
        select prior.subject, prior.marker,
          set_config('opengeni.subject_id', ${subjectId}, true) as person
        from prior
      ), known as materialized (
        -- An external_user: exists only through a provisioned identity and
        -- membership; one that is no longer active may not list them.
        select named.subject, named.marker, named.person,
          case when named.person like 'user:%'
            or opengeni_private.active_external_owning_subject(${input.accountId}::uuid, named.person)
            then list_self_organization_memberships(named.person) end as memberships
        from named
      ), restored as materialized (
        select known.person, known.memberships,
          set_config('opengeni.subject_id', known.subject, true) as subject,
          set_config('opengeni.organization_tenancy_lifecycle', known.marker, true) as marker
        from known
      )
      select restored.person from restored
      where restored.memberships is not null and (
        not exists (
          select 1 from jsonb_array_elements(restored.memberships) membership
          where membership->>'organizationId' = ${input.accountId}
        )
        or exists (
          select 1 from jsonb_array_elements(restored.memberships) membership
          where membership->>'organizationId' = ${input.accountId}
            and membership->>'status' = 'active'
            and (
              membership->>'personalWorkspaceId' = ${input.workspaceId}
              or exists (
                select 1 from workspace_memberships
                where workspace_memberships.subject_id = restored.person
                  and workspace_memberships.workspace_id = ${input.workspaceId}::uuid
                  and ${rawMembershipOutsidePersonalWorkspace("workspace_memberships")}
              )
            )
        )
      )
    )
  end)`;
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
