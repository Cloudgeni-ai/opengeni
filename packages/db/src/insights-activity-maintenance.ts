import { sql } from "drizzle-orm";
import { withDatabaseStatementTimeout, type Database } from "./database";
import { nestedPostgresSqlState } from "./persistence-errors";

const routines = {
  model: "opengeni_private.activity_model_hours_v1(uuid,timestamptz,timestamptz,boolean)",
  usage: "opengeni_private.activity_usage_hours_v1(uuid,timestamptz,timestamptz,text[])",
  maintenance: "opengeni_private.maintain_activity_hours_v1()",
};

// Previous provisioners revoke these grants together. Retry in a fresh RLS
// transaction only if the projection itself is unavailable. Never translate
// a refusal inside an executable routine into a different read path.
export async function withActivityProjection<T>(
  db: Database,
  kind: keyof typeof routines,
  run: (available: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await run(true);
  } catch (error) {
    if (!["42501", "42883"].includes(nestedPostgresSqlState(error) ?? "")) throw error;
    const [grant] = await db.execute<{ allowed: boolean | null }>(
      sql`select has_function_privilege(to_regprocedure(${routines[kind]})::oid, 'EXECUTE') as allowed`,
    );
    if (!grant || grant.allowed) throw error;
    return await run(false);
  }
}

/** Each call commits a single replacement independently. Queries read the
 * original facts until that commit, including after a timeout or shutdown. */
export async function maintainActivityHours(db: Database, budgetMs = 3_000): Promise<number> {
  const deadline = performance.now() + budgetMs;
  let steps = 0;
  do {
    const worked = await withActivityProjection(db, "maintenance", async (available) => {
      if (!available) return false;
      const [result] = await withDatabaseStatementTimeout(db, 30_000, (bounded) =>
        bounded.execute<{ worked: boolean | null }>(
          sql`select opengeni_private.maintain_activity_hours_v1() as worked`,
        ),
      );
      return result?.worked;
    });
    if (worked === null) throw new Error("Activity replacement failed; workspace retry deferred");
    if (!worked) break;
    steps++;
  } while (performance.now() < deadline);
  return steps;
}
