import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import type { SiteLimitProfileKindValue } from "./errors";
import { type SitePublishingScope, jsonValue, storedSiteLimitKind } from "./rows";

export type StoredSiteLimitProfile = {
  kind: SiteLimitProfileKindValue;
  overrides: Record<string, unknown> | null;
};

export async function getWorkspaceSiteLimitProfile(
  db: Database,
  scope: SitePublishingScope,
): Promise<StoredSiteLimitProfile | null> {
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{ kind: SiteLimitProfileKindValue; overrides: unknown }>(
      tx,
      sql`select kind, overrides from site_limit_profiles where workspace_id = ${scope.workspaceId}`,
    );
    return row
      ? {
          kind: row.kind,
          overrides:
            row.overrides === null ? null : jsonValue<Record<string, unknown>>(row.overrides),
        }
      : null;
  });
}

export async function putWorkspaceSiteLimitProfile(
  db: Database,
  scope: SitePublishingScope,
  profile: StoredSiteLimitProfile,
  actor: string,
): Promise<StoredSiteLimitProfile> {
  await withRlsContext(db, scope, async (tx) => {
    const overrides =
      profile.overrides === null
        ? null
        : JSON.stringify({ ...profile.overrides, __siteLimitsVersion: 2 });
    await tx.execute(
      sql`insert into site_limit_profiles (workspace_id, account_id, kind, overrides, updated_by)
        values (${scope.workspaceId}, ${scope.accountId}, ${storedSiteLimitKind(profile.kind)}, ${overrides}::jsonb, ${actor})
        on conflict (workspace_id) do update set kind = excluded.kind,
          overrides = excluded.overrides, updated_by = excluded.updated_by, updated_at = now()`,
    );
  });
  return profile;
}
