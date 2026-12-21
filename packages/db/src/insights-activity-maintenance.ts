import { sql } from "drizzle-orm";
import { withDatabaseStatementTimeout, type Database } from "./database";

/** Each call commits a single replacement independently. Queries read the
 * original facts until that commit, including after a timeout or shutdown. */
export async function maintainActivityHours(db: Database, budgetMs = 3_000): Promise<number> {
  const deadline = performance.now() + budgetMs;
  let steps = 0;
  do {
    const [result] = await withDatabaseStatementTimeout(db, 30_000, (bounded) =>
      bounded.execute<{ worked: boolean }>(
        sql`select opengeni_private.maintain_activity_hours_v1() as worked`,
      ),
    );
    if (!result?.worked) break;
    steps++;
  } while (performance.now() < deadline);
  return steps;
}
