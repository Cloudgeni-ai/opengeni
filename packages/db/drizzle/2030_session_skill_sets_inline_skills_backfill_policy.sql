-- deployment-mode: rolling
-- The owner-only policy arm 2031's batches need on session_skill_sets, which
-- they insert the sets of rows written before 1860 into (see 2029, which
-- creates the matching arm on sessions; one table's policies per
-- transaction). It is open only to the table owner under the
-- transaction-local setting migrate.ts sets for 2031; 2033 drops it.
SET LOCAL lock_timeout = '5s';

CREATE POLICY session_skill_sets_inline_skills_backfill ON session_skill_sets
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'session_skill_sets'::regclass)
    AND pg_catalog.current_setting('opengeni.sessions_inline_skills_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'session_skill_sets'::regclass)
    AND pg_catalog.current_setting('opengeni.sessions_inline_skills_backfill', true) = '1'
  );
