-- deployment-mode: rolling
-- 2032 fills stored notification events as the migration owner. Their
-- restrictive session_visibility_isolation policy admits an event only when
-- its session row is visible, which FORCE RLS hides from the owner. This
-- owner-only read arm opens sessions to exactly the table owner with the
-- transaction-local setting migrate.ts gives 2032; the application role never
-- passes it. It only adds a policy; dropped by 2033.
CREATE POLICY sessions_notification_origin_backfill_read ON sessions
  AS PERMISSIVE FOR SELECT
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'sessions'::regclass)
    AND pg_catalog.current_setting('opengeni.session_notification_origin_backfill', true) = '1'
  );
