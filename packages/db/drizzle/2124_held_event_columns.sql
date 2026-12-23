-- deployment-mode: rolling
-- Room for an automation's event whose run ended without working on it.
-- Nothing writes any of this yet: the next migration (2125) and its release
-- give such events back to the automation's inbox as `held` and try them again.
--
-- Inbox (scheduled_task_event_inbox)
--   status 'held'        the event came back; occurrence_id is the attempt
--                        that gave it back last.
--   retry_at             when it is tried again by itself. Null: only a
--                        person starts it (its 24 hours are over).
--   attempts             how many attempts gave it back.
--   held_reason          the last attempt's error, a code, never provider text.
--   held_occurrence_ids  every attempt that left the event in a chat. Each of
--                        those chats is checked before another attempt.
-- Occurrence (scheduled_task_event_occurrences), one per attempt
--   returned_at     the attempt gave its events back.
--   session_id      the chat it left the events in, and
--   after_sequence  where in that chat's events its turn began: agent output
--                   from there on means somebody worked on the events.
--   undecided_at    nobody can tell whether the events were worked on,
--                   because that chat can't be seen. They count as
--                   used up, and the automation's owner is told.
--
-- list_due_event_trigger_tasks_v2 also names automations with a held event
-- that is due. The runtime may not call it yet: the release before this one
-- doesn't know it, so 2125 grants it one release later. v1 stays as it is.
--
-- Locks, bounded by lock_timeout: ADD COLUMN and ADD CONSTRAINT ... NOT VALID
-- change no row; validating and indexing read each table once.
SET LOCAL lock_timeout = '5s';

ALTER TABLE scheduled_task_event_inbox
  ADD COLUMN IF NOT EXISTS retry_at timestamptz,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS held_reason text,
  ADD COLUMN IF NOT EXISTS held_occurrence_ids uuid[];
ALTER TABLE scheduled_task_event_inbox
  DROP CONSTRAINT IF EXISTS scheduled_task_event_inbox_status_check;
ALTER TABLE scheduled_task_event_inbox
  ADD CONSTRAINT scheduled_task_event_inbox_status_check
  CHECK (status IN ('pending', 'batched', 'skipped', 'held')) NOT VALID;
ALTER TABLE scheduled_task_event_inbox
  VALIDATE CONSTRAINT scheduled_task_event_inbox_status_check;
ALTER TABLE scheduled_task_event_inbox
  DROP CONSTRAINT IF EXISTS scheduled_task_event_inbox_held_check;
ALTER TABLE scheduled_task_event_inbox
  ADD CONSTRAINT scheduled_task_event_inbox_held_check
  CHECK (retry_at IS NULL OR status = 'held') NOT VALID;
ALTER TABLE scheduled_task_event_inbox
  VALIDATE CONSTRAINT scheduled_task_event_inbox_held_check;

ALTER TABLE scheduled_task_event_occurrences
  ADD COLUMN IF NOT EXISTS returned_at timestamptz,
  ADD COLUMN IF NOT EXISTS session_id uuid,
  ADD COLUMN IF NOT EXISTS after_sequence integer,
  ADD COLUMN IF NOT EXISTS undecided_at timestamptz;
ALTER TABLE scheduled_task_event_occurrences
  DROP CONSTRAINT IF EXISTS scheduled_task_event_occurrences_returned_check;
ALTER TABLE scheduled_task_event_occurrences
  ADD CONSTRAINT scheduled_task_event_occurrences_returned_check
  CHECK (after_sequence IS NULL OR (returned_at IS NOT NULL AND session_id IS NOT NULL)) NOT VALID;
ALTER TABLE scheduled_task_event_occurrences
  VALIDATE CONSTRAINT scheduled_task_event_occurrences_returned_check;

CREATE INDEX IF NOT EXISTS scheduled_task_event_inbox_returned_idx
  ON scheduled_task_event_inbox (task_id, created_at) WHERE attempts > 0;
CREATE INDEX IF NOT EXISTS scheduled_task_event_inbox_retry_idx
  ON scheduled_task_event_inbox (retry_at) WHERE retry_at IS NOT NULL;

-- The due list and the earliest due time run as the tables' owner, who may
-- not bypass row security; the settings table has the same policy for them.
DROP POLICY IF EXISTS event_trigger_maintenance_owner ON scheduled_task_event_inbox;
CREATE POLICY event_trigger_maintenance_owner ON scheduled_task_event_inbox FOR SELECT
  USING (CURRENT_USER = (SELECT pg_get_userbyid(relation.relowner)
    FROM pg_class relation WHERE relation.oid = 'scheduled_task_event_inbox'::regclass));

CREATE OR REPLACE FUNCTION opengeni_private.list_due_event_trigger_tasks_v2(p_limit integer) RETURNS TABLE(task_id uuid, workspace_id uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
  SELECT due.task_id, due.workspace_id FROM (
    SELECT settings.task_id, settings.workspace_id, settings.dispatch_due_at AS at
    FROM scheduled_task_event_settings settings
    WHERE settings.dispatch_due_at IS NOT NULL
      AND settings.dispatch_due_at <= pg_catalog.now()
    UNION ALL
    SELECT inbox.task_id, inbox.workspace_id, inbox.retry_at
    FROM scheduled_task_event_inbox inbox
    WHERE inbox.retry_at IS NOT NULL AND inbox.retry_at <= pg_catalog.now()
  ) due
  GROUP BY due.task_id, due.workspace_id
  ORDER BY min(due.at), due.task_id
  LIMIT greatest(1, least(coalesce(p_limit, 32), 200));
$$;
DO $definer_search_path$
BEGIN
  EXECUTE format('ALTER FUNCTION opengeni_private.list_due_event_trigger_tasks_v2(integer) SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$definer_search_path$;
REVOKE ALL ON FUNCTION opengeni_private.list_due_event_trigger_tasks_v2(integer) FROM PUBLIC;
