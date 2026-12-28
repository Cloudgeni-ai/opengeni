-- deployment-mode: rolling
-- What an owner allows a private chat ("Allow for this chat") reaches the
-- sub-chats its agent starts. Since 2168 it also survives sharing the chat, but
-- it did not reach the shared chat's shared sub-chats: they waited until the
-- owner allowed the main chat again. It now counts for a shared sub-chat too,
-- while the chat that holds the permission is itself shared. Making that chat
-- private again ends it for its shared sub-chats, as it does for a permission
-- given while shared.
--
-- Rolling: two routine bodies change; signatures, owners and grants do not.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- Small changes in two routines. Each text must be exactly what this migration
-- expects, exactly once; the rest of each routine stays as it is.
CREATE FUNCTION pg_temp.patch_machine_routine_2202(p_routine regprocedure, p_old text, p_new text)
RETURNS void LANGUAGE plpgsql AS $patch$
DECLARE
  definition text := pg_catalog.pg_get_functiondef(p_routine);
BEGIN
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, p_old), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION '% does not read as 2202 expects', p_routine;
  END IF;
  EXECUTE pg_catalog.replace(definition, p_old, p_new);
END
$patch$;

SELECT pg_temp.patch_machine_routine_2202(
  'personal_machine_grant_covers_descendant(uuid, uuid, uuid, uuid)'::regprocedure,
  $old$    AND session.visibility = grant_row.context
$old$,
  $new$    AND (session.visibility = grant_row.context OR (
      grant_row.context = 'user_private' AND grant_row.mode = 'session'
      AND session.visibility = 'workspace_shared'
      AND EXISTS (SELECT 1 FROM sessions holder
        WHERE holder.id = grant_row.session_id AND holder.account_id = grant_row.account_id
          AND holder.workspace_id = grant_row.workspace_id
          AND holder.visibility = 'workspace_shared')))
$new$
);

SELECT pg_temp.patch_machine_routine_2202(
  'assert_session_attempt_personal_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid, boolean)'::regprocedure,
  $old$          AND grant_value.mode = 'session' AND grant_value.session_id = p_session_id))
$old$,
  $new$          AND grant_value.mode = 'session' AND (grant_value.session_id = p_session_id
            OR personal_machine_grant_covers_descendant(
              grant_value.id, p_session_id, p_turn_id, p_enrollment_id))))
$new$
);
