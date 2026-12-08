-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=200 lock-timeout=5s statement-timeout=120s
-- opengeni:post-release
-- online-safety-exception: unbatched-data: each transaction copies at most 200 canonical rows in primary-key order and returns one cursor row when the batch is nonempty.
-- Previous writers already mirror every edit. If a concurrent writer has
-- mirrored a row, its copy wins over the backfill snapshot. KEY SHARE prevents
-- a selected source row being removed or having its key changed before copy.
-- Batch admission uses the same owner marker the runner sets before its
-- statement. Keep the reference in the statement for the static RLS guard.
WITH capability AS MATERIALIZED (
  SELECT set_config('opengeni.session_opening_search_maintenance', '1', true)
), resume AS MATERIALIZED (
  SELECT substring(value, 33)::uuid AS id FROM (
    SELECT current_setting('opengeni.session_opening_search_resume', true) AS value
  ) setting WHERE left(value, 32) = md5(current_schema())
), batch AS MATERIALIZED (
  SELECT sessions.id, account_id, workspace_id, title, initial_message
  FROM sessions CROSS JOIN capability
  WHERE sessions.id >= coalesce((SELECT id FROM resume), '00000000-0000-0000-0000-000000000000'::uuid)
    AND sessions.id IS DISTINCT FROM (SELECT id FROM resume)
  ORDER BY sessions.id LIMIT 200 FOR KEY SHARE OF sessions
), copied AS (
  INSERT INTO session_opening_search (account_id, workspace_id, session_id, document)
  SELECT account_id, workspace_id, id, session_opening_search_document(title, initial_message) FROM batch
  ON CONFLICT DO NOTHING RETURNING 1
)
SELECT set_config('opengeni.session_opening_search_resume', md5(current_schema()) || id::text, false)
FROM batch ORDER BY id DESC LIMIT 1;
