import { sql } from "drizzle-orm";
import { nestedPostgresSqlState } from "../persistence-errors";
import { sent } from "../sent-together";
import type { Database } from "./client";

const INVALID_TEXT_REPRESENTATION = "22P02";

class TenantNotAppliedError extends Error {}

/**
 * Sends a statement that PostgreSQL refuses unless the transaction still runs
 * under this tenant. The refusal aborts the transaction, so a COMMIT sent right
 * behind it rolls back instead: the caller may end the transaction without
 * waiting for the answer, as long as it reads the answer before reporting
 * success.
 */
export function proveTenant(
  tx: Database,
  context: { accountId: string; workspaceId: string | null },
): Promise<void> {
  const account = sql`coalesce(current_setting('opengeni.account_id', true), '')`;
  const workspace = sql`coalesce(current_setting('opengeni.workspace_id', true), '')`;
  const workspaceId = context.workspaceId ?? "";
  // Casting the explanation to a number is what fails; it also carries the
  // settings found, which nothing can read once the transaction is aborted.
  const proof = tx.execute(sql`select case
    when ${account} = ${context.accountId}::text and ${workspace} = ${workspaceId}::text then 1
    else format('expected account %s and workspace "%s", got account "%s" and workspace "%s"',
      ${context.accountId}::text, ${workspaceId}::text, ${account}, ${workspace})::integer
  end as proven`);
  return sent(
    sent(proof).then(
      () => undefined,
      (error: unknown) => {
        if (nestedPostgresSqlState(error) !== INVALID_TEXT_REPRESENTATION) throw error;
        throw new TenantNotAppliedError("RLS context not applied on the active backend", {
          cause: error,
        });
      },
    ),
  );
}

/**
 * For a transaction that failed: throws this proof's refusal if there was one,
 * which says more than the database error the transaction ended with.
 */
export async function throwTenantRefusal(proof: Promise<void> | undefined): Promise<void> {
  await proof?.catch((error: unknown) => {
    if (error instanceof TenantNotAppliedError) throw error;
  });
}
