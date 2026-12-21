-- deployment-mode: rolling
-- Keep the clock out of scheduled_tasks' whole-row execution digest. Existing
-- timers (and tasks without fire state) start at zero. The previous reader
-- ignores the extra column; the previous writer can still pause a task.
SET LOCAL lock_timeout = '5s';

ALTER TABLE scheduled_task_fire_state
  ADD COLUMN clock_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN versioned_spec_synced_at timestamptz;

-- A task row lock serializes both edits and admission. Cover SQL pauses as
-- well as ordinary edits, including a change back to the same wall time.
CREATE FUNCTION advance_scheduled_task_clock() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  INSERT INTO scheduled_task_fire_state AS s (task_id, workspace_id, account_id, clock_revision)
  VALUES (NEW.id, NEW.workspace_id, NEW.account_id, 1)
  ON CONFLICT (task_id) DO UPDATE SET
    clock_revision = s.clock_revision + 1,
    last_fire_at = NULL, last_fire_local_time = NULL, caught_up_through = NULL,
    temporal_spec_synced_at = NULL, versioned_spec_synced_at = NULL,
    updated_at = statement_timestamp();
  -- Also cover timing edits made by a previous API during rollout.
  INSERT INTO scheduled_task_schedule_outbox(account_id, workspace_id, temporal_schedule_id, task_id)
  VALUES (NEW.account_id, NEW.workspace_id, NEW.temporal_schedule_id, NEW.id)
  ON CONFLICT (task_id) DO UPDATE SET id = gen_random_uuid(), created_at = now(), next_attempt_at = now();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION advance_scheduled_task_clock() FROM PUBLIC;

-- A previous writer updates only temporal_spec_synced_at, even when its
-- unversioned action replaces a newer one. Rotate the receipt so that the
-- previous pump's acknowledgement cannot consume the required rewrite.
CREATE FUNCTION repair_unversioned_schedule_write() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  INSERT INTO scheduled_task_schedule_outbox(account_id, workspace_id, temporal_schedule_id, task_id)
  SELECT account_id, workspace_id, temporal_schedule_id, id FROM scheduled_tasks WHERE id = NEW.task_id
  ON CONFLICT (task_id) DO UPDATE SET id = gen_random_uuid(), created_at = now(), next_attempt_at = now();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION repair_unversioned_schedule_write() FROM PUBLIC;
DO $pin$
BEGIN
  EXECUTE format('ALTER FUNCTION %I.advance_scheduled_task_clock() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema());
  EXECUTE format('ALTER FUNCTION %I.repair_unversioned_schedule_write() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema());
END
$pin$;

CREATE TRIGGER scheduled_task_clock_changed
  AFTER UPDATE OF schedule, status ON scheduled_tasks
  FOR EACH ROW WHEN (NEW.deleted_at IS NULL AND
    (OLD.schedule IS DISTINCT FROM NEW.schedule OR OLD.status IS DISTINCT FROM NEW.status))
  EXECUTE FUNCTION advance_scheduled_task_clock();

CREATE TRIGGER unversioned_schedule_written
  AFTER UPDATE OF temporal_spec_synced_at ON scheduled_task_fire_state
  FOR EACH ROW WHEN (NEW.clock_revision > 0 AND NEW.temporal_spec_synced_at IS NOT NULL
    AND NEW.temporal_spec_synced_at IS DISTINCT FROM NEW.versioned_spec_synced_at)
  EXECUTE FUNCTION repair_unversioned_schedule_write();
