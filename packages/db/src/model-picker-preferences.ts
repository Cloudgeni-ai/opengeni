import { sql } from "drizzle-orm";
import { setSubjectRlsContext, type Database } from "./database";

/**
 * A person's own model picker choice (migration 1998): show only the newest
 * version of each model, or not, or null to follow their organization's
 * default. Scope must come from the authenticated human, never an HTTP
 * parameter or delegated grant. `update` saves; omitted only reads.
 */
export async function selfModelPickerPreferences(
  db: Database,
  authUserId: string,
  update?: { newestModelVersionsOnly: boolean | null },
): Promise<{ newestModelVersionsOnly: boolean | null }> {
  return await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, `user:${authUserId}`);
    const rows = update
      ? await tx.execute<{ value: boolean | null }>(sql`
          insert into user_model_picker_preferences (auth_user_id, newest_model_versions_only)
          values (${authUserId}, ${update.newestModelVersionsOnly})
          on conflict (auth_user_id) do update
            set newest_model_versions_only = excluded.newest_model_versions_only,
                updated_at = clock_timestamp()
          returning newest_model_versions_only as value
        `)
      : await tx.execute<{ value: boolean | null }>(sql`
          select newest_model_versions_only as value
          from user_model_picker_preferences where auth_user_id = ${authUserId}
        `);
    const [row] = rows;
    return { newestModelVersionsOnly: typeof row?.value === "boolean" ? row.value : null };
  });
}
