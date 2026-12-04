import { sql } from "drizzle-orm";
import { rawRows, withWorkspaceSubjectRls, type Database } from "./database";

/** The most a badge counts; more shows as 99+. */
export const APP_BADGE_COUNT_CAP = 100;
/** Badge collections read per sidebar load; a workspace has far fewer. */
const APP_BADGE_COLLECTIONS_READ = 500;

export type AppBadgeState = { appId: string; count: number; dot: boolean; muted: boolean };

type BadgeRow = {
  site_id: string;
  matches: number | string;
  dot: boolean;
  muted: boolean;
};

/**
 * One person's badges for every active app they can see that has a badge rule,
 * in one statement. Counts read the matches kept on write, at most
 * {@link APP_BADGE_COUNT_CAP} per collection, and only records the person
 * reads in the app: every record of a shared or shared_read collection, and
 * otherwise their own (as the app's page reads them, whatever their role).
 * The dot reads the change stamp kept on write for the records the person
 * reads, and shows when someone other than the person changed them after they
 * last opened the app. Every lookup is an index lookup.
 */
export async function listAppBadges(
  db: Database,
  input: { workspaceId: string; subjectId: string },
): Promise<AppBadgeState[]> {
  const principal = `user:${input.subjectId}`;
  const opened = sql`coalesce(o.opened_at, '-infinity'::timestamptz)`;
  const rows = await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, (scoped) =>
    rawRows<BadgeRow>(
      scoped,
      sql`select c.site_id,
          case when c.badge -> 'count' is null then 0
          when c.access_mode in ('shared', 'shared_read') then (
            select count(*) from (
              select 1 from site_data_badge_matches m
              where m.workspace_id = c.workspace_id and m.collection_id = c.id
              limit ${APP_BADGE_COUNT_CAP}
            ) capped
          ) else (
            select count(*) from (
              select 1 from site_data_badge_matches m
              where m.workspace_id = c.workspace_id and m.collection_id = c.id
                and m.owner_principal = ${principal}
              limit ${APP_BADGE_COUNT_CAP}
            ) capped
          ) end as matches,
          c.badge @> '{"dot": true}'::jsonb and coalesce(
            (ch.changed_by <> ${principal} and ch.changed_at > ${opened})
            or (ch.changed_by = ${principal} and ch.others_changed_at > ${opened}),
            false) as dot,
          s.badge_muted_at is not null as muted
        from site_data_collections c
        join workspace_artifacts a on a.workspace_id = c.workspace_id and a.id = c.site_id
        left join site_data_badge_changes ch on ch.workspace_id = c.workspace_id
          and ch.collection_id = c.id
          and ch.owner_principal = case when c.access_mode in ('shared', 'shared_read')
            then '*' else ${principal} end
        left join site_opens o on o.workspace_id = c.workspace_id
          and o.subject_id = ${input.subjectId} and o.site_id = c.site_id
        left join site_sidebar_states s on s.workspace_id = c.workspace_id
          and s.subject_id = ${input.subjectId} and s.site_id = c.site_id
        where c.workspace_id = ${input.workspaceId} and c.badge is not null
          and a.status = 'active'
          and (a.visibility = 'workspace_shared' or a.owner_subject_id = ${input.subjectId})
        order by c.site_id, c.id
        limit ${APP_BADGE_COLLECTIONS_READ}`,
    ),
  );
  const apps = new Map<string, AppBadgeState>();
  for (const row of rows) {
    const app = apps.get(row.site_id) ?? {
      appId: row.site_id,
      count: 0,
      dot: false,
      muted: row.muted,
    };
    app.count = Math.min(APP_BADGE_COUNT_CAP, app.count + Number(row.matches));
    app.dot ||= row.dot;
    apps.set(row.site_id, app);
  }
  return [...apps.values()];
}

/**
 * Whether this person sees at least one of these apps, so a badge hint about
 * them is worth a re-read (a removed rule or archived app included). Never
 * says which.
 */
export async function anyVisibleBadgeApp(
  db: Database,
  input: { workspaceId: string; subjectId: string; siteIds: readonly string[] },
): Promise<boolean> {
  const ids = input.siteIds.filter((id) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id),
  );
  if (ids.length === 0) return false;
  const rows = await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, (scoped) =>
    rawRows<{ visible: boolean }>(
      scoped,
      sql`select exists (
          select 1 from workspace_artifacts a
          where a.workspace_id = ${input.workspaceId} and a.id = any(${`{${ids.join(",")}}`}::uuid[])
            and (a.visibility = 'workspace_shared' or a.owner_subject_id = ${input.subjectId})
        ) as visible`,
    ),
  );
  return rows[0]?.visible === true;
}
