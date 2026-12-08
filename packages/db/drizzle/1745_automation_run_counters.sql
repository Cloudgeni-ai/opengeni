-- deployment-mode: rolling
-- Content-free metrics only. Count the first terminal transition in the same
-- transaction as the run, including terminal receipts created at admission.
-- No history scan or backfill. Writers append independent rows; a control
-- worker folds them into totals off the run settlement path.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

CREATE TABLE automation_run_counters (
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('clock', 'event', 'once', 'initial', 'manual', 'retry', 'repair', 'other')),
  outcome text NOT NULL CHECK (outcome IN ('ok', 'failed', 'skipped')),
  runs bigint NOT NULL CHECK (runs > 0),
  PRIMARY KEY (trigger_kind, outcome)
);
CREATE TABLE automation_run_outcome_events (
  LIKE automation_run_counters INCLUDING CONSTRAINTS
);
ALTER TABLE automation_run_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_run_counters FORCE ROW LEVEL SECURITY;
ALTER TABLE automation_run_outcome_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_run_outcome_events FORCE ROW LEVEL SECURITY;
-- Only authorized database roles have DML; all rows contain global, bounded
-- aggregates, without any account, workspace, run or task identifiers.
CREATE POLICY automation_run_counters_read ON automation_run_counters FOR SELECT USING (true);
CREATE POLICY automation_run_counters_insert ON automation_run_counters FOR INSERT WITH CHECK (true);
CREATE POLICY automation_run_counters_update ON automation_run_counters FOR UPDATE USING (true) WITH CHECK (true);
CREATE POLICY automation_run_outcome_events_access ON automation_run_outcome_events USING (true) WITH CHECK (true);

DO $install$
DECLARE data_schema text := current_schema();
BEGIN
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.count_automation_run_outcome() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO pg_catalog, %1$I, pg_temp
    AS $counter$
    DECLARE kind text;
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.status IN ('succeeded', 'failed', 'skipped') THEN
        RETURN NULL;
      END IF;
      -- trigger_type has no CHECK; an unlisted value counts as other so the
      -- counter can never abort the run's own settlement.
      kind := CASE
        WHEN NEW.trigger_type IN ('event', 'provider_event') THEN 'event'
        WHEN NEW.trigger_type = 'scheduled' THEN CASE WHEN coalesce(NEW.accepted_execution_snapshot #>> '{task,schedule,type}',
          (SELECT t.schedule->>'type' FROM %1$I.scheduled_tasks t
            WHERE t.workspace_id=NEW.workspace_id AND t.id=NEW.task_id)) = 'once'
          THEN 'once' ELSE 'clock' END
        WHEN NEW.trigger_type IN ('initial', 'manual', 'retry', 'repair') THEN NEW.trigger_type
        ELSE 'other' END;
      INSERT INTO %1$I.automation_run_outcome_events(trigger_kind, outcome, runs)
        VALUES(kind, CASE NEW.status WHEN 'succeeded' THEN 'ok' ELSE NEW.status END, 1);
      RETURN NULL;
    END
    $counter$
  $definition$, data_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.count_automation_run_outcome() FROM PUBLIC', data_schema);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app') THEN
    REVOKE ALL ON TABLE automation_run_counters FROM opengeni_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE automation_run_counters TO opengeni_app;
    REVOKE ALL ON TABLE automation_run_outcome_events FROM opengeni_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE automation_run_outcome_events TO opengeni_app;
    EXECUTE format('REVOKE ALL ON FUNCTION %I.count_automation_run_outcome() FROM opengeni_app', data_schema);
  END IF;
END
$install$;

CREATE TRIGGER automation_run_outcome
AFTER INSERT OR UPDATE OF status ON scheduled_task_runs
FOR EACH ROW WHEN (NEW.status IN ('succeeded', 'failed', 'skipped'))
EXECUTE FUNCTION count_automation_run_outcome();
