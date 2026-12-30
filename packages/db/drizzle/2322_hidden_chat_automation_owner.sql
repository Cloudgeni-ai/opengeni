-- deployment-mode: rolling
-- The owner of an automation can stop it when its chat is hidden from them.
--
-- An automation that continues a chat is hidden from everyone who can't see
-- that chat, also from the automation's own owner. When somebody else owns the
-- chat and makes it Only me, the owner can no longer find, pause or delete
-- their own automation, while it stays on.
--
-- hidden_chat_scheduled_tasks_v1 lists these automations for their owner: name,
-- schedule, status, creation date and last run. stop_hidden_chat_scheduled_task_v1
-- pauses or deletes one. Neither returns anything about the chat or the runs,
-- and the row policy of scheduled_tasks is unchanged, so everything else about
-- the automation stays hidden.
--
-- Both answer only for the person the transaction is for (opengeni.subject_id),
-- and only about automations that person owns. An agent, also one working for
-- the owner, gets nothing. An automation whose chat its owner can see is left to
-- the ordinary queries, as is one without a chat. One locked to the app or key
-- that made it stays hidden: its owner can't pause or delete it either way.
--
-- They run as their owner, because the row policy hides the automation. Where
-- that owner doesn't bypass row security, they open the maintenance claim that
-- makes private chats readable to it (2142) and close it again.
--
-- The previous release rejects a runtime grant on a definer it doesn't know, so
-- EXECUTE is withheld (DEFERRED_RUNTIME_PRIVATE_ROUTINES) until a later
-- migration grants it. Until then the list is empty, as before.
DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_private.hidden_chat_scheduled_tasks_v1(
  p_account_id uuid, p_workspace_id uuid, p_limit integer)
RETURNS TABLE(id uuid, name text, status text, schedule jsonb,
  created_at timestamptz, last_run_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  person text := nullif(current_setting('opengeni.subject_id', true), '');
  human text := nullif(current_setting('opengeni.initiating_human_subject_id', true), '');
  own_keys text[];
  every_session_claim uuid;
BEGIN
  IF p_account_id IS NULL OR p_workspace_id IS NULL
    OR p_account_id::text IS DISTINCT FROM lower(current_setting('opengeni.account_id', true))
    OR p_workspace_id::text IS DISTINCT FROM lower(current_setting('opengeni.workspace_id', true))
  THEN
    RAISE EXCEPTION 'hidden chat automation scope is invalid' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'hidden chat automation limit is invalid' USING ERRCODE = '22023';
  END IF;
  IF person IS NULL OR coalesce(human, person) <> person
    OR nullif(current_setting('opengeni.agent_root_session_id', true), '') IS NOT NULL
  THEN
    RETURN;
  END IF;
  own_keys := session_private_actor_visible_keys();
  every_session_claim := opengeni_private.maintenance_claim_open('workspace_sessions');
  BEGIN
    RETURN QUERY
      SELECT task.id, task.name, task.status, task.schedule, task.created_at,
        (SELECT run.fired_at FROM scheduled_task_runs run
          WHERE run.workspace_id = task.workspace_id AND run.task_id = task.id
          ORDER BY run.created_at DESC, run.id DESC LIMIT 1)
      FROM scheduled_tasks task
      JOIN sessions chat
        ON chat.id = task.reusable_session_id AND chat.workspace_id = task.workspace_id
      WHERE task.account_id = p_account_id AND task.workspace_id = p_workspace_id
        AND task.deleted_at IS NULL AND task.owner_subject_id = person
        AND (NOT task.creator_locked OR task.created_by_subject_id = person)
        AND ((chat.visibility = 'user_private'
            AND (chat.owner_organization_membership_id::text || ':' || chat.owner_subject_id
              = ANY(own_keys)) IS NOT TRUE)
          OR (chat.site_access_root_id IS NOT NULL
            AND session_site_actor_visible(chat.site_id, chat.site_access_root_id,
              chat.root_session_id, chat.site_viewer_principal, chat.site_owner_subject_id)
              IS NOT TRUE))
      ORDER BY task.created_at DESC, task.id DESC
      LIMIT p_limit;
  EXCEPTION WHEN OTHERS THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = every_session_claim;
    RAISE;
  END;
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
END $function$;
  $create$, pg_catalog.current_schema());
END $routines$;
REVOKE ALL ON FUNCTION
  opengeni_private.hidden_chat_scheduled_tasks_v1(uuid, uuid, integer) FROM PUBLIC;

-- Makes the writes of an ordinary pause or delete (packages/db/src/scheduled-tasks),
-- including the outbox rows from which the control worker stops the schedule.
-- Returns whether there was such an automation; pausing a paused one is fine.
DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_private.stop_hidden_chat_scheduled_task_v1(
  p_account_id uuid, p_workspace_id uuid, p_task_id uuid, p_action text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  person text := nullif(current_setting('opengeni.subject_id', true), '');
  human text := nullif(current_setting('opengeni.initiating_human_subject_id', true), '');
  own_keys text[];
  every_session_claim uuid;
  target scheduled_tasks%%ROWTYPE;
  stopped boolean := false;
BEGIN
  IF p_account_id IS NULL OR p_workspace_id IS NULL OR p_task_id IS NULL
    OR p_account_id::text IS DISTINCT FROM lower(current_setting('opengeni.account_id', true))
    OR p_workspace_id::text IS DISTINCT FROM lower(current_setting('opengeni.workspace_id', true))
  THEN
    RAISE EXCEPTION 'hidden chat automation scope is invalid' USING ERRCODE = '42501';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('pause', 'delete') THEN
    RAISE EXCEPTION 'hidden chat automation action is invalid' USING ERRCODE = '22023';
  END IF;
  IF person IS NULL OR coalesce(human, person) <> person
    OR nullif(current_setting('opengeni.agent_root_session_id', true), '') IS NOT NULL
  THEN
    RETURN false;
  END IF;
  -- The fence every writer of automations takes before their rows. A change of a
  -- chat's audience waits for it, so the chat stays hidden until the commit.
  PERFORM acquire_session_tenancy_fence(p_workspace_id);
  own_keys := session_private_actor_visible_keys();
  every_session_claim := opengeni_private.maintenance_claim_open('workspace_sessions');
  BEGIN
    SELECT task.* INTO target
    FROM scheduled_tasks task
    JOIN sessions chat
      ON chat.id = task.reusable_session_id AND chat.workspace_id = task.workspace_id
    WHERE task.account_id = p_account_id AND task.workspace_id = p_workspace_id
      AND task.id = p_task_id AND task.deleted_at IS NULL AND task.owner_subject_id = person
      AND (NOT task.creator_locked OR task.created_by_subject_id = person)
      AND ((chat.visibility = 'user_private'
          AND (chat.owner_organization_membership_id::text || ':' || chat.owner_subject_id
            = ANY(own_keys)) IS NOT TRUE)
        OR (chat.site_access_root_id IS NOT NULL
          AND session_site_actor_visible(chat.site_id, chat.site_access_root_id,
            chat.root_session_id, chat.site_viewer_principal, chat.site_owner_subject_id)
            IS NOT TRUE))
    FOR UPDATE OF task;
    stopped := FOUND;
    IF stopped AND p_action = 'pause' AND target.status <> 'paused' THEN
      UPDATE scheduled_tasks task SET status = 'paused', updated_at = now()
      WHERE task.id = target.id AND task.workspace_id = target.workspace_id;
      INSERT INTO scheduled_task_schedule_outbox AS entry
        (account_id, workspace_id, temporal_schedule_id, task_id)
      VALUES (target.account_id, target.workspace_id, target.temporal_schedule_id, target.id)
      ON CONFLICT (task_id) DO UPDATE
        SET id = gen_random_uuid(), created_at = now(), next_attempt_at = now();
    ELSIF stopped AND p_action = 'delete' THEN
      UPDATE scheduled_tasks task
      SET status = 'paused', deleted_at = now(), reusable_session_id = NULL, updated_at = now()
      WHERE task.id = target.id AND task.workspace_id = target.workspace_id;
      UPDATE scheduled_task_schedule_outbox entry
      SET id = gen_random_uuid(), created_at = now(), next_attempt_at = now()
      WHERE entry.workspace_id = target.workspace_id AND entry.task_id = target.id;
      INSERT INTO temporal_schedule_cleanup_outbox (account_id, workspace_id, temporal_schedule_id)
      VALUES (target.account_id, target.workspace_id, target.temporal_schedule_id)
      ON CONFLICT (temporal_schedule_id) DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = every_session_claim;
    RAISE;
  END;
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
  RETURN stopped;
END $function$;
  $create$, pg_catalog.current_schema());
END $routines$;
REVOKE ALL ON FUNCTION
  opengeni_private.stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text) FROM PUBLIC;
