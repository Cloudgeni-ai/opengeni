-- deployment-mode: rolling
-- A scheduled occurrence that continues a chat runs on that chat's model
-- settings as they are when its turn is created, not as they were when the
-- occurrence was admitted.
--
-- An occurrence can wait a long time between admission and its turn: a chat
-- that is busy holds it until the current work finishes. Its turn kept the
-- model, reasoning effort and latency mode frozen in the accepted execution
-- (targetSessionExecution), so a model switch made meanwhile, for example away
-- from a route that had run out of credit, did not apply to it and the turn ran
-- on the old route. The claim now gives such a turn the chat's effective model
-- settings, like every other turn in the chat, and leaves its tools, sandbox
-- and authority exactly as accepted. The accepted snapshot itself is unchanged:
-- admission still checks it against the chat's settings at that moment.
--
-- The capture trigger compared those three columns with the snapshot and
-- refused the turn. Only that comparison is removed from the targeted branch
-- of its body; a turn in a generated chat still matches its accepted
-- execution, and the update fence keeps a scheduled turn's settings immutable
-- once created. Signature, owner, privileges, search_path and triggers stay.
--
-- Rolling: the previous release always writes the accepted settings, which
-- still pass. Rerunning changes nothing.
DO $migration$
DECLARE
  definition text;
  anchor constant text := $old$    IF execution_policy ->> 'sessionId' IS DISTINCT FROM NEW.session_id::text
      OR NEW.model IS DISTINCT FROM execution_policy ->> 'model'
      OR NEW.reasoning_effort IS DISTINCT FROM execution_policy ->> 'reasoningEffort'
      OR NEW.latency_mode IS DISTINCT FROM execution_policy ->> 'latencyMode'
      OR NEW.tools IS DISTINCT FROM execution_policy -> 'tools'
$old$;
BEGIN
  definition := pg_catalog.pg_get_functiondef(
    'opengeni_private.capture_scheduled_turn_connection_authorities()'::pg_catalog.regprocedure);
  IF pg_catalog.strpos(definition, '-- 2046: a targeted turn runs on its chat') > 0 THEN
    RETURN;
  END IF;
  IF (pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
    <> pg_catalog.length(anchor)
  THEN
    RAISE EXCEPTION 'scheduled turn model settings migration: capture trigger definition drift'
      USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.replace(definition, anchor, $new$    -- 2046: a targeted turn runs on its chat's model settings at creation.
    IF execution_policy ->> 'sessionId' IS DISTINCT FROM NEW.session_id::text
      OR NEW.tools IS DISTINCT FROM execution_policy -> 'tools'
$new$);
  EXECUTE definition;
END
$migration$;
