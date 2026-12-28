-- deployment-mode: rolling
-- Every attempt a worker claims asks whether someone allowed this turn on a
-- personal machine. PostgreSQL asked the check for sub-chats about every stored
-- consent of every workspace before it compared the machine. Each connection
-- planned that check's seven-table query afresh for its first five consents, so
-- a claim got slower with every consent stored, also for chats without any.
--
-- Now only a sub-chat asks it, and only about consents for the machine it is
-- on. The answer is the same: the check refuses a chat without a parent, and it
-- refuses the chat the consent belongs to.
--
-- Only this text changes. The function's owner, grants, search path and
-- signature stay as they are.
SET LOCAL lock_timeout = '5s';

DO $patch$
DECLARE
  definition text := pg_catalog.pg_get_functiondef(
    'bind_session_attempt_machine_consent(uuid, uuid, uuid)'::regprocedure);
  old_text constant text := $old$
  WHERE (consent.session_id = p_session_id AND consent.turn_id = p_turn_id)
    OR personal_machine_turn_consent_covers_descendant(consent.id, p_session_id, p_turn_id)
$old$;
  new_text constant text := $new$
  -- The CASE reads both tables, so it can't run before they are joined.
  WHERE CASE
    WHEN consent.session_id = p_session_id THEN consent.turn_id = p_turn_id
    WHEN session.parent_session_id IS NULL THEN false
    ELSE personal_machine_turn_consent_covers_descendant(consent.id, p_session_id, p_turn_id)
  END
$new$;
BEGIN
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, old_text), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION 'bind_session_attempt_machine_consent does not read as 2224 expects';
  END IF;
  EXECUTE pg_catalog.replace(definition, old_text, new_text);
END
$patch$;
