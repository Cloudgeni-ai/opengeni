-- deployment-mode: rolling
-- One phone push per approval. A turn that pauses again for approvals it
-- already paused for (a resumed or retried attempt re-raising the same
-- calls, or the pause re-frozen after one of several approvals was
-- decided) no longer pushes them again; the person was alerted once and the
-- inbox item stays open. An MCP server's question about a call still
-- alerts, as each round asks something new, and names the call it asks
-- about. Otherwise a pause that adds an approval names that new one, not
-- one the person was already alerted to.
--
-- The body is the latest definition (1987) plus the 2024 hunk; same
-- signature, so owner and grants stay.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE OR REPLACE FUNCTION opengeni_private.enqueue_native_push_for_session_event_v1() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

DECLARE
  v_rule text;
  v_body text;
  v_approval jsonb;
  v_title text;
  v_source text;
  v_question text;
  v_question_kind text;
  v_answer text;
  v_answer_sequence integer;
BEGIN
  BEGIN
    IF NEW.type = 'session.requiresAction' THEN
      v_question_kind := (SELECT max(opengeni_private.inbox_server_question_v1(approval.value)
          ->> 'kind')
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.payload -> 'approvals') = 'array'
          THEN NEW.payload -> 'approvals' ELSE '[]'::jsonb END) approval);
      -- 2024: the push names the first approval a server asks about; else
      -- the first no earlier pause of this turn named (the first one when
      -- there is none, or no turn).
      v_approval := coalesce((
        SELECT approval.value
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.payload -> 'approvals') = 'array'
          THEN NEW.payload -> 'approvals' ELSE '[]'::jsonb END)
          WITH ORDINALITY approval(value, position)
        WHERE v_question_kind IS NOT NULL
          AND opengeni_private.inbox_server_question_v1(approval.value) ->> 'kind' IS NOT NULL
        ORDER BY approval.position
        LIMIT 1
      ), (
        SELECT approval.value
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.payload -> 'approvals') = 'array'
          THEN NEW.payload -> 'approvals' ELSE '[]'::jsonb END)
          WITH ORDINALITY approval(value, position)
        WHERE NEW.turn_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM session_events earlier
          WHERE earlier.workspace_id = NEW.workspace_id
            AND earlier.turn_id = NEW.turn_id
            AND earlier.type = 'session.requiresAction'
            AND earlier.session_id = NEW.session_id
            AND earlier.sequence < NEW.sequence
            AND jsonb_typeof(earlier.payload -> 'approvals') = 'array'
            AND earlier.payload -> 'approvals' @> jsonb_build_array(
              jsonb_build_object('id', approval.value ->> 'id'))
        )
        ORDER BY approval.position
        LIMIT 1
      ), NEW.payload #> '{approvals,0}', '{}'::jsonb);
      v_title := opengeni_private.inbox_approval_title_v1(v_approval);
      v_source := nullif(opengeni_private.inbox_approval_source_v1(v_approval), '');
      v_question := opengeni_private.inbox_server_question_text_v1(v_approval);
    END IF;
    v_rule := CASE NEW.type
      WHEN 'session.humanInput.requested' THEN 'needs_input'
      WHEN 'session.requiresAction' THEN 'needs_input'
      WHEN 'turn.completed' THEN 'reply_ready'
      WHEN 'turn.failed' THEN 'failed'
    END;
    v_body := CASE NEW.type
      WHEN 'session.humanInput.requested' THEN coalesce(
        NEW.payload #>> '{request,questions,0,prompt}', 'The agent has a question for you.')
      -- A title that already asks ("Invite … to your organization?") stands alone.
      -- An MCP server's question about the call reads as that question.
      WHEN 'session.requiresAction' THEN CASE
        WHEN v_question IS NOT NULL THEN coalesce(
          opengeni_private.inbox_server_question_v1(v_approval) ->> 'server',
          'The server') || ' asks: ' || v_question
        WHEN v_title LIKE '%?'
        THEN v_title || coalesce(' (' || v_source || ')', '')
        ELSE 'Needs your approval: ' || v_title || coalesce(' (' || v_source || ')', '') END
      WHEN 'turn.failed' THEN 'The agent ran into a problem. Open the session to retry.'
    END;
    IF v_rule IN ('reply_ready', 'failed') AND EXISTS (
      SELECT 1 FROM sessions session
      WHERE session.id = NEW.session_id AND session.parent_session_id IS NOT NULL
    ) THEN
      v_rule := NULL;
    END IF;
    -- 2024: approvals every one of which an earlier pause of this turn
    -- already named were pushed then. Per turn: a provider may reuse call ids
    -- across turns, and a pause without a turn always pushes. Reads the
    -- (workspace_id, turn_id, type) index.
    IF NEW.type = 'session.requiresAction' AND v_question_kind IS NULL
      AND NEW.turn_id IS NOT NULL
      AND jsonb_typeof(NEW.payload -> 'approvals') = 'array'
      AND jsonb_array_length(NEW.payload -> 'approvals') > 0
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(NEW.payload -> 'approvals') approval
        WHERE NOT EXISTS (
          SELECT 1 FROM session_events earlier
          WHERE earlier.workspace_id = NEW.workspace_id
            AND earlier.turn_id = NEW.turn_id
            AND earlier.type = 'session.requiresAction'
            AND earlier.session_id = NEW.session_id
            AND earlier.sequence < NEW.sequence
            AND jsonb_typeof(earlier.payload -> 'approvals') = 'array'
            AND earlier.payload -> 'approvals' @> jsonb_build_array(
              jsonb_build_object('id', approval.value ->> 'id'))
        )
      )
    THEN
      v_rule := NULL;
    END IF;
    -- 1553: a sub-agent's question held for the agent that started it alerts
    -- no phone yet; the inbox trigger alerts it if that agent leaves it open.
    IF NEW.type = 'session.humanInput.requested' AND EXISTS (
      SELECT 1 FROM session_human_input_requests request
      WHERE request.workspace_id = NEW.workspace_id
        AND request.session_id = NEW.session_id
        AND request.id::text = NEW.payload #>> '{request,id}'
        AND request.held_for_agent
    ) THEN
      v_rule := NULL;
    END IF;
    -- A person who muted this session hears no replies from it.
    IF v_rule = 'reply_ready' AND opengeni_private.session_replies_muted_v1(NEW.session_id) THEN
      v_rule := NULL;
    END IF;
    IF v_rule = 'reply_ready' AND NEW.turn_id IS NOT NULL
      AND NOT opengeni_private.session_hands_back_v1(NEW.session_id, NEW.turn_id) THEN
      v_rule := NULL;
    END IF;
    -- 1289: a finished turn's push says what the chat shows, its answer. A
    -- turn with no answer, or whose answer is the no-reply token (nothing
    -- for the person), sends none.
    IF v_rule = 'reply_ready' THEN
      IF NEW.turn_id IS NOT NULL THEN
        -- 1987: and opens the chat at that answer.
        SELECT regexp_replace(event.payload ->> 'text', '^\s+|\s+$', '', 'g'), event.sequence
          INTO v_answer, v_answer_sequence
        FROM session_events event
        WHERE event.workspace_id = NEW.workspace_id
          AND event.session_id = NEW.session_id
          AND event.turn_id = NEW.turn_id
          AND event.type = 'agent.message.completed'
          AND event.sequence < NEW.sequence
          AND coalesce(event.payload ->> 'phase', '') <> 'commentary'
          AND nullif(btrim(event.payload ->> 'text'), '') IS NOT NULL
        ORDER BY event.sequence DESC
        LIMIT 1;
      END IF;
      IF nullif(v_answer, '') IS NULL OR opengeni_private.no_reply_text_v1(v_answer) THEN
        v_rule := NULL;
      END IF;
      v_body := v_answer;
    END IF;
    IF v_rule IS NOT NULL AND NEW.session_id IS NOT NULL THEN
      PERFORM opengeni_private.enqueue_native_push_v2(
        NEW.session_id, v_rule, NEW.id::text, NULL,
        left(v_body, CASE WHEN v_rule = 'reply_ready' THEN 1000 ELSE 240 END), NEW.type,
        jsonb_build_object('sequence', coalesce(v_answer_sequence, NEW.sequence))
          -- A server question is answered in the app, where it is shown,
          -- never on the lock screen.
          || CASE WHEN v_question_kind IS NOT NULL
            THEN jsonb_build_object('serverQuestionKind', v_question_kind)
            ELSE '{}'::jsonb END);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'native push enqueue skipped for event %: %', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END;
END
$$;

DO $pin$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.enqueue_native_push_for_session_event_v1() SET search_path = pg_catalog, %I, pg_temp',
    current_schema()
  );
END
$pin$;
