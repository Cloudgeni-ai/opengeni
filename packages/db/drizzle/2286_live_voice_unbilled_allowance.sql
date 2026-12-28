-- deployment-mode: rolling
-- Live-voice minutes nobody is charged credits for count toward usage
-- allowances that count unbilled usage, like model calls and transcripts.
--
-- unbilled_cost_usd_micros: the list price of the minutes of a connection
-- used so far without a credit charge. Settlement only ever raises it, and
-- the trigger counts each rise for the workspace and the call's owner through
-- the allowance queue (2020), whose fold decides whether the workspace's
-- policy counts it. So a minute counts once however settlements overlap or
-- repeat.
--
-- Rolling: a nullable column without default or check is catalog-only, and
-- the previous release never reads or writes it, so the trigger never fires
-- for it. A call already running is counted from its start by its first
-- settlement on this release. The trigger function keeps its signature and
-- everything else in it.
ALTER TABLE session_realtime_connections
  ADD COLUMN IF NOT EXISTS unbilled_cost_usd_micros bigint;
COMMENT ON COLUMN session_realtime_connections.unbilled_cost_usd_micros IS
  'List price of the minutes used without a credit charge so far; it only grows. Null when none was counted.';

-- One new branch in the live function, which keeps the rest of it, its owner
-- trigger guard (1968) and its grants.
DO $branch$
DECLARE
  routine regprocedure;
  definition text;
BEGIN
  -- In this deployment's own data schema: a dedicated-schema run also carries
  -- `public` on its search path.
  routine := pg_catalog.to_regprocedure(pg_catalog.quote_ident(pg_catalog.current_schema())
    || '.count_unbilled_model_allowance_debit()');
  IF routine IS NULL THEN
    RAISE EXCEPTION 'count_unbilled_model_allowance_debit() is missing' USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.pg_get_functiondef(routine);
  -- Already changed: running this file again changes nothing.
  IF pg_catalog.strpos(definition, 'session_realtime_connections') > 0 THEN RETURN; END IF;
  definition := pg_catalog.replace(definition,
$old$  IF NEW.workspace_id IS NULL OR NEW.priced_cost_micros <> 0
$old$,
$new$  IF TG_TABLE_NAME='session_realtime_connections' THEN
    SELECT mode.owner_subject_id INTO human FROM session_realtime_modes mode
      WHERE mode.id=NEW.realtime_id AND mode.workspace_id=NEW.workspace_id;
    PERFORM count_unbilled_allowance_usage(NEW.account_id,NEW.workspace_id,human,
      NEW.unbilled_cost_usd_micros-coalesce(OLD.unbilled_cost_usd_micros,0),TG_TABLE_SCHEMA);
    RETURN NULL;
  END IF;
  IF NEW.workspace_id IS NULL OR NEW.priced_cost_micros <> 0
$new$);
  IF pg_catalog.strpos(definition, 'session_realtime_connections') = 0 THEN
    RAISE EXCEPTION 'count_unbilled_model_allowance_debit() is not the expected definition'
      USING ERRCODE = '55000';
  END IF;
  EXECUTE definition;
END
$branch$;

DROP TRIGGER IF EXISTS session_realtime_unbilled_allowance_usage ON session_realtime_connections;
CREATE TRIGGER session_realtime_unbilled_allowance_usage
  AFTER UPDATE OF unbilled_cost_usd_micros ON session_realtime_connections
  FOR EACH ROW
  WHEN (coalesce(NEW.unbilled_cost_usd_micros, 0) > coalesce(OLD.unbilled_cost_usd_micros, 0))
  EXECUTE FUNCTION count_unbilled_model_allowance_debit();
