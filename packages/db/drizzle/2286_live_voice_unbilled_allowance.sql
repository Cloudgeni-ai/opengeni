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
-- every other branch.
ALTER TABLE session_realtime_connections
  ADD COLUMN IF NOT EXISTS unbilled_cost_usd_micros bigint;
COMMENT ON COLUMN session_realtime_connections.unbilled_cost_usd_micros IS
  'List price of the minutes used without a credit charge so far; it only grows. Null when none was counted.';

-- Same signature; only the session_realtime_connections branch is new.
DO $install$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION count_unbilled_model_allowance_debit() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
DECLARE human text; unbilled bigint; opened integer;
BEGIN
  IF TG_TABLE_NAME='recording_transcript_versions' THEN
    IF NEW.credit_cost_micros IS NOT NULL THEN RETURN NULL; END IF;
    -- A dictation from the previous release recorded its credit charge as its cost.
    PERFORM 1 FROM recordings r WHERE r.id=NEW.recording_id AND r.workspace_id=NEW.workspace_id
      AND (r.purpose<>'dictation' OR NEW.model<>'voice-input');
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM count_unbilled_allowance_usage(NEW.account_id,NEW.workspace_id,
      NEW.requested_by_subject_id,NEW.cost_usd_micros,TG_TABLE_SCHEMA);
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME='recording_tracks' THEN
    -- Audio charged in credits is paid already; only the rest is unbilled.
    unbilled := (coalesce(NEW.live_cost_usd_micros,0)-coalesce(NEW.live_charged_cost_usd_micros,0))
      -(coalesce(OLD.live_cost_usd_micros,0)-coalesce(OLD.live_charged_cost_usd_micros,0));
    IF unbilled <= 0 THEN RETURN NULL; END IF;
    SELECT r.owner_subject_id INTO human FROM recordings r
      WHERE r.id=NEW.recording_id AND r.workspace_id=NEW.workspace_id AND r.purpose<>'dictation';
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM count_unbilled_allowance_usage(NEW.account_id,NEW.workspace_id,human,
      unbilled,TG_TABLE_SCHEMA);
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME='session_realtime_connections' THEN
    SELECT mode.owner_subject_id INTO human FROM session_realtime_modes mode
      WHERE mode.id=NEW.realtime_id AND mode.workspace_id=NEW.workspace_id;
    PERFORM count_unbilled_allowance_usage(NEW.account_id,NEW.workspace_id,human,
      NEW.unbilled_cost_usd_micros-coalesce(OLD.unbilled_cost_usd_micros,0),TG_TABLE_SCHEMA);
    RETURN NULL;
  END IF;
  IF NEW.workspace_id IS NULL OR NEW.priced_cost_micros <> 0
    OR coalesce(NEW.estimated_provider_cost_micros,0) <= 0 THEN RETURN NULL; END IF;
  -- A late cost fill-in counts once; an unchanged or already-priced row never recounts.
  IF TG_OP='UPDATE' AND OLD.estimated_provider_cost_micros IS NOT NULL THEN RETURN NULL; END IF;
  -- 2142: who the call was made for is readable only under this access; without
  -- it the call counted for the workspace but not for the person. It stays open
  -- through the count, which opens the same one.
  INSERT INTO opengeni_private.usage_allowance_capabilities VALUES
    (pg_backend_pid(),pg_current_xact_id(),TG_TABLE_SCHEMA,NEW.account_id,NEW.workspace_id)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS opened=ROW_COUNT;
  SELECT receipt.attribution->>'initiatingHumanSubjectId' INTO human
  FROM opengeni_private.usage_allowance_attribution_receipts receipt
    WHERE receipt.source_kind='turn' AND receipt.source_id=NEW.turn_id::text
      AND receipt.workspace_id=NEW.workspace_id AND receipt.account_id=NEW.account_id;
  PERFORM count_unbilled_allowance_usage(NEW.account_id,NEW.workspace_id,human,
    NEW.estimated_provider_cost_micros,TG_TABLE_SCHEMA);
  IF opened=1 THEN
    DELETE FROM opengeni_private.usage_allowance_capabilities
      WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned()
        AND data_schema=TG_TABLE_SCHEMA AND workspace_id=NEW.workspace_id;
  END IF;
  RETURN NULL;
END $body$
$create$, data_schema);
END $install$;
REVOKE ALL ON FUNCTION count_unbilled_model_allowance_debit() FROM PUBLIC;

DROP TRIGGER IF EXISTS session_realtime_unbilled_allowance_usage ON session_realtime_connections;
CREATE TRIGGER session_realtime_unbilled_allowance_usage
  AFTER UPDATE OF unbilled_cost_usd_micros ON session_realtime_connections
  FOR EACH ROW
  WHEN (coalesce(NEW.unbilled_cost_usd_micros, 0) > coalesce(OLD.unbilled_cost_usd_micros, 0))
  EXECUTE FUNCTION count_unbilled_model_allowance_debit();
