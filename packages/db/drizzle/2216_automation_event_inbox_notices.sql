-- deployment-mode: rolling
-- Tell an automation's owner alone, in their inbox, about its event triggers
-- when its chat may not name it (docs/design/privacy-audiences-2026-10-11.md).
--
-- An automation says in its chat that a trigger stopped receiving events, that
-- it holds events back, or that it skipped some. An Only me automation can run
-- in, or last have run in, a chat others read, and the notice then showed them
-- its name.
--
-- * `opengeni_private.sync_automation_event_inbox_notice_v1(task, kind, title,
--   body)` opens the notice as a chat-less inbox item (1503) for the
--   automation's owner, linking to the automation; the same kind again updates
--   it in place, under the rule for repeated notices (2144). Without a title it
--   settles that notice, and without a kind either, all of the automation's; a
--   dismissed one settles too, so the next outage is told again. The automation
--   is locked against being deleted while its notice is written.
--   The recipient, the automation's name and the link come from the automation
--   as stored, and only in the workspace the calling transaction is scoped to,
--   so a caller reaches only the owners of that workspace's automations.
-- * The runtime role's EXECUTE is withheld for one release
--   (DEFERRED_RUNTIME_PRIVATE_ROUTINES), because the previous release refuses a
--   runtime grant on a definer it doesn't know. Until 2222 grants it, the notice
--   goes to the chat, as before.
--
-- Rolling: a new definer nobody can call yet.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

DO $automation_event_inbox_notices$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.sync_automation_event_inbox_notice_v1(
      p_task_id uuid, p_kind text, p_title text, p_body text
    )
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_task record;
      v_key text;
      v_link jsonb;
      v_prior opengeni_private.inbox_items%%ROWTYPE;
      v_opens boolean;
    BEGIN
      IF p_kind IS NOT NULL AND p_kind NOT IN ('trigger', 'throttle', 'chain-limit', 'owner-only')
        OR p_kind IS NULL AND p_title IS NOT NULL
      THEN
        RAISE EXCEPTION 'Unknown automation notice' USING ERRCODE = '22023';
      END IF;
      SELECT task.account_id, task.workspace_id, task.name, task.owner_subject_id, task.deleted_at
        INTO v_task
      FROM scheduled_tasks task
      WHERE task.id = p_task_id
        AND task.workspace_id
          = nullif(current_setting('opengeni.workspace_id', true), '')::uuid
      FOR SHARE;
      IF NOT FOUND THEN
        RETURN 0;
      END IF;
      v_key := 'automation-' || p_kind || '-' || p_task_id::text;
      IF p_title IS NULL OR v_task.deleted_at IS NOT NULL THEN
        UPDATE opengeni_private.inbox_items item
        SET status = 'resolved', resolved_at = now(), updated_at = now()
        WHERE item.account_id = v_task.account_id
          AND item.session_id IS NULL AND item.kind = 'notification'
          AND item.status IN ('open', 'dismissed')
          AND item.source_key = ANY (CASE WHEN v_key IS NOT NULL THEN ARRAY[v_key] ELSE ARRAY[
            'automation-trigger-' || p_task_id::text,
            'automation-throttle-' || p_task_id::text,
            'automation-chain-limit-' || p_task_id::text,
            'automation-owner-only-' || p_task_id::text] END);
        RETURN 0;
      END IF;
      IF v_task.owner_subject_id IS NULL THEN
        RETURN 0;
      END IF;
      v_link := jsonb_build_object(
        'url', '/workspaces/' || v_task.workspace_id::text || '/automations?taskId='
          || p_task_id::text,
        'label', 'Open automation');
      SELECT item.* INTO v_prior FROM opengeni_private.inbox_items item
      WHERE item.account_id = v_task.account_id
        AND item.recipient_subject_id = v_task.owner_subject_id
        AND item.kind = 'notification' AND item.source_key = v_key
        AND item.session_id IS NULL
      FOR UPDATE;
      v_opens := NOT FOUND OR opengeni_private.inbox_item_reopens_v1(
        v_prior.status, v_prior.urgency, 'normal',
        jsonb_build_object('title', v_prior.title, 'body', v_prior.body),
        jsonb_build_object('title', left(p_title, 200), 'body', left(p_body, 2000)));
      INSERT INTO opengeni_private.inbox_items AS item (
        account_id, workspace_id, session_id, recipient_subject_id, kind, source_key,
        title, subtitle, body, link, urgency
      ) VALUES (
        v_task.account_id, v_task.workspace_id, NULL, v_task.owner_subject_id,
        'notification', v_key, left(p_title, 200),
        left(coalesce(nullif(btrim(v_task.name), ''), 'Automation'), 120),
        left(coalesce(p_body, ''), 2000), v_link, 'normal'
      )
      ON CONFLICT (account_id, recipient_subject_id, kind, source_key)
        WHERE session_id IS NULL DO UPDATE SET
        title = excluded.title,
        subtitle = excluded.subtitle,
        body = excluded.body,
        link = excluded.link,
        status = CASE WHEN v_opens THEN 'open' ELSE item.status END,
        resolved_at = CASE WHEN v_opens THEN NULL ELSE item.resolved_at END,
        snoozed_until = CASE WHEN v_opens THEN NULL ELSE item.snoozed_until END,
        content_version = item.content_version + 1,
        updated_at = now();
      RETURN 1;
    END
    $body$
  $definition$, data_schema);
END
$automation_event_inbox_notices$;

REVOKE ALL ON FUNCTION
  opengeni_private.sync_automation_event_inbox_notice_v1(uuid, text, text, text) FROM PUBLIC;
