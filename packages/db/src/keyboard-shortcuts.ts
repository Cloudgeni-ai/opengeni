import { sql } from "drizzle-orm";
import { setSubjectRlsContext, type Database } from "./database";

export interface StoredKeyboardShortcuts {
  /** Stored JSON; callers parse it leniently so older or newer shapes still load. */
  shortcuts: unknown;
  updatedAt: string;
}

/**
 * Reads a person's shortcuts, or replaces one platform's and leaves the other
 * platform's as they are. Scope must come from the authenticated human, never
 * an HTTP parameter or delegated grant.
 */
export async function selfKeyboardShortcuts(
  db: Database,
  authUserId: string,
  update?: { platform: "mac" | "other"; shortcuts: Record<string, unknown> },
): Promise<StoredKeyboardShortcuts | null> {
  return await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, `user:${authUserId}`);
    const change = update ? JSON.stringify({ [update.platform]: update.shortcuts }) : null;
    const rows = change
      ? await tx.execute<{ shortcuts: unknown; updatedAt: string | Date }>(sql`
          insert into user_keyboard_shortcuts as stored (auth_user_id, shortcuts)
          values (${authUserId}, ${change}::jsonb)
          on conflict (auth_user_id) do update
            set shortcuts = stored.shortcuts || excluded.shortcuts, updated_at = clock_timestamp()
          returning shortcuts, updated_at as "updatedAt"
        `)
      : await tx.execute<{ shortcuts: unknown; updatedAt: string | Date }>(sql`
          select shortcuts, updated_at as "updatedAt"
          from user_keyboard_shortcuts where auth_user_id = ${authUserId}
        `);
    const [row] = rows;
    return row
      ? { shortcuts: row.shortcuts, updatedAt: new Date(row.updatedAt).toISOString() }
      : null;
  });
}
