import { sql } from "drizzle-orm";
import { setSubjectRlsContext, type Database } from "./database";

export interface StoredAppearancePreferences {
  /** Stored JSON; callers parse it leniently so older or newer shapes still load. */
  settings: unknown;
  updatedAt: string;
}

/** Scope must come from the authenticated human, never an HTTP parameter or delegated grant. */
export async function selfAppearancePreferences(
  db: Database,
  authUserId: string,
  settings?: Record<string, unknown>,
): Promise<StoredAppearancePreferences | null> {
  return await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, `user:${authUserId}`);
    const rows = settings
      ? await tx.execute<{ settings: unknown; updatedAt: string | Date }>(sql`
          insert into user_appearance_preferences (auth_user_id, settings)
          values (${authUserId}, ${JSON.stringify(settings)}::jsonb)
          on conflict (auth_user_id) do update
            set settings = excluded.settings, updated_at = clock_timestamp()
          returning settings, updated_at as "updatedAt"
        `)
      : await tx.execute<{ settings: unknown; updatedAt: string | Date }>(sql`
          select settings, updated_at as "updatedAt"
          from user_appearance_preferences where auth_user_id = ${authUserId}
        `);
    const [row] = rows;
    return row
      ? { settings: row.settings, updatedAt: new Date(row.updatedAt).toISOString() }
      : null;
  });
}
