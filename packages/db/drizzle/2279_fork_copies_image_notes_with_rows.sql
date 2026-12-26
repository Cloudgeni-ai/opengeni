-- deployment-mode: rolling
-- Both fork_session_content overloads copy session_history_items.image_note
-- together with the row it belongs to. Until now the application set it
-- afterwards in an update that joined the two chats, while the fork held the
-- workspace lock. The statistics cannot know the fork's new rows, so PostgreSQL
-- expected one of them and could read the whole source chat again for each.
--
-- The previous release still runs its own update after the copy. It then finds
-- no missing note and changes nothing. Signatures, owner and grants stay.
SET LOCAL statement_timeout = '1min';

DO $fork_copies_image_notes$
DECLARE
  target regprocedure;
  definition text;
  edit record;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)'::regprocedure,
    'fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)'::regprocedure
  ] LOOP
    definition := pg_catalog.pg_get_functiondef(target);
    CONTINUE WHEN pg_catalog.strpos(definition, 'image_note') > 0;
    FOR edit IN
      SELECT * FROM (VALUES
        -- The spool's own column.
        ($old$    created_at timestamptz NOT NULL
  ) ON COMMIT DROP;$old$,
         $new$    created_at timestamptz NOT NULL,
    image_note text
  ) ON COMMIT DROP;$new$),
        -- Reading the source into the spool.
        ($old$    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT source_item.position,$old$,
         $new$    provider_artifact_invalidated_by_attempt_id, created_at, image_note
  ) SELECT source_item.position,$new$),
        ($old$
      source_item.created_at
$old$,
         $new$
      source_item.created_at, source_item.image_note
$new$),
        -- Writing the fork from the spool.
        ($old$    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT p_account_id,$old$,
         $new$    provider_artifact_invalidated_by_attempt_id, created_at, image_note
  ) SELECT p_account_id,$new$),
        ($old$source_item.created_at
    FROM pg_temp.opengeni_session_fork_history_spool source_item$old$,
         $new$source_item.created_at,
      source_item.image_note
    FROM pg_temp.opengeni_session_fork_history_spool source_item$new$)
      ) AS edits(old_text, new_text)
    LOOP
      IF pg_catalog.array_length(pg_catalog.string_to_array(definition, edit.old_text), 1) <> 2 THEN
        RAISE EXCEPTION 'Unexpected fork history copy in %', target;
      END IF;
      definition := pg_catalog.replace(definition, edit.old_text, edit.new_text);
    END LOOP;
    EXECUTE definition;
  END LOOP;
END
$fork_copies_image_notes$;
